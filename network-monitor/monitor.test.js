import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'

import { csvRow, csvRows } from './csv.js'
import { columns, LogStore } from './logs.js'
import { exportRows, parseQueryTime, queryRange, summarize, summaryTable } from './query.js'
import { hasActivity, measureSample, parseNettop, parseProcessMetadata, TrafficEvents } from './sampling.js'
import { fitText, formatRate, renderTerminal } from './terminal.js'

test('parses macOS nettop headers, Unicode, dotted and comma-containing names, and exact counters', () => {
  const result = parseNettop([
    ',bytes_in,bytes_out,',
    'curl.420,160,2,',
    '代理.α,工具.31,9007199254740993,3,',
    '"Editor ""beta"", Worker.7",10,4,',
    'bad.2,-1,3,',
    'ambiguous.5,5,5,',
    'another.5,6,5,',
    '',
  ].join('\r\n'))
  assert.deepEqual([...result.values()], [
    { pid: 420, processName: 'curl', download: 160n, upload: 2n },
    { pid: 31, processName: '代理.α,工具', download: 9007199254740993n, upload: 3n },
    { pid: 7, processName: 'Editor "beta", Worker', download: 10n, upload: 4n },
  ])
  assert.deepEqual(parseNettop(',bytes_out,bytes_in,\nfoo.42,10,20,').get(42),
    { pid: 42, processName: 'foo', download: 20n, upload: 10n })
  assert.equal(parseNettop(',bytes_in,bytes_out,\n').size, 0)
  assert.throws(() => parseNettop('unexpected header\n'), /nettop CSV header/)
})

test('reads native ps start times and wide executable paths, with a fallback for bare names', () => {
  const result = parseProcessMetadata([
    '  100 Sun Dec 13 11:59:02 2026     /Applications/下載 工具.app/Contents/MacOS/Download Helper',
    '  101 Mon Dec  7 06:01:02 2026     node',
    'invalid',
  ].join('\n'))
  assert.deepEqual([...result], [
    [100, { startedAt: Date.parse('2026-12-13T11:59:02Z'),
      executablePath: '/Applications/下載 工具.app/Contents/MacOS/Download Helper' }],
    [101, { startedAt: Date.parse('2026-12-07T06:01:02Z'), executablePath: null }],
  ])
})

const origin = Date.parse('2026-12-13T08:00:00Z')
const row = (pid, download, upload, start = origin - 1_000, processName = 'curl') =>
  ({ pid, download: BigInt(download), upload: BigInt(upload), startedAt: start, processName })
const snapshot = (ms, rows, wallMs = ms) => ({
  monotonic: ms,
  wallTime: origin + wallMs,
  processes: new Map(rows.map(row => [row.pid, row])),
})

test('discards the initial baseline and calculates byte rates from actual elapsed time', () => {
  const first = snapshot(0, [row(11, 9_000_000_000, 100), row(12, 200, 100)])
  const next = snapshot(1_250, [row(11, 9_010_000_000, 101), row(12, 200, 100)])
  const baseline = measureSample(null, first)
  assert.equal(baseline.intervalMs, null)
  assert.equal(baseline.processes[0].downloadBytesPerSecond, null)
  const frame = measureSample(first, next)
  assert.equal(frame.intervalMs, 1_250)
  assert.equal(frame.timestamp, '2026-12-13T08:00:01.250Z')
  assert.deepEqual(frame.processes[0], {
    pid: 11, processName: 'curl', downloadBytes: 10_000_000, uploadBytes: 1,
    downloadBytesPerSecond: 8_000_000, uploadBytesPerSecond: 0.8,
  })
  assert.equal(frame.processes[1].downloadBytesPerSecond, 0)
  assert.equal(frame.processes.filter(hasActivity).length, 1)
})

test('rebaselines counter resets and reused PIDs, uses proven new processes, and omits exits', () => {
  const first = snapshot(0, [row(1, 20, 20), row(2, 30, 30), row(3, 40, 40)])
  const next = snapshot(1_100, [
    row(1, 10, 25), row(2, 999, 999, origin + 1_000),
    row(4, 200, 300, origin + 1_000), row(5, 500, 500), row(6, 600, 600, null),
  ])
  const frame = measureSample(first, next)
  assert.deepEqual(frame.processes.map(p => [p.pid, p.downloadBytes, p.uploadBytes]),
    [[1, null, null], [2, null, null], [4, 200, 300], [5, null, null], [6, null, null]])
  const recovered = measureSample(next, snapshot(2_100, [row(1, 50, 75), row(2, 1_000, 1_010, origin + 1_000)]))
  assert.deepEqual(recovered.processes.map(p => p.downloadBytes), [40, 1])
})

test('does not assign rates across sleep or clock jumps and resumes after a new baseline', () => {
  const first = snapshot(0, [row(1, 1, 1)])
  for (const [monotonic, wall] of [[1_000, 120_000], [120_000, 120_000], [1_000, -1_000], [1_000, 1_700]]) {
    const woke = snapshot(monotonic, [row(1, 12_000_000, 15_000_000)], wall)
    const gap = measureSample(first, woke)
    assert.equal(gap.intervalMs, null)
    assert.equal(gap.processes.some(hasActivity), false)
    const resumed = measureSample(woke, snapshot(monotonic + 1_000, [row(1, 13_000_000, 16_000_000)], wall + 1_000))
    assert.equal(resumed.processes[0].downloadBytesPerSecond, 1_000_000)
  }
})

test('uses an executable basename for display without changing the counter identity', () => {
  const first = snapshot(0, [row(11, 100, 50)])
  const next = snapshot(1_000, [
    { ...row(11, 200, 55), executablePath: '/tmp/A longer name with spaces' },
  ])
  const [measured] = measureSample(first, next).processes
  assert.equal(measured.processName, 'A longer name with spaces')
  assert.equal(measured.downloadBytes, 100)
})

test('merges consecutive high samples, retains completed events, and closes open events on exit', () => {
  const events = new TrafficEvents(5_000_000)
  const initial = snapshot(0, [row(17, 0, 0)])
  const first = snapshot(1_000, [row(17, 8_000_000, 500_000)])
  const second = snapshot(2_000, [row(17, 9_000_000, 7_000_000)])
  assert.deepEqual(events.update(measureSample(initial, first)), [])
  assert.deepEqual(events.update(measureSample(first, second)), [])
  assert.equal(events.latest()[0].ongoing, true)

  const quiet = snapshot(3_000, [row(17, 14_000_000, 7_000_000)])
  const [closed] = events.update(measureSample(second, quiet))
  assert.deepEqual(closed, {
    type: 'event', pid: 17, processName: 'curl',
    startTime: '2026-12-13T08:00:00.000Z', endTime: '2026-12-13T08:00:02.000Z',
    sampleCount: 2, thresholdBytesPerSecond: 5_000_000,
    peakDownloadBytesPerSecond: 8_000_000, peakUploadBytesPerSecond: 6_500_000,
    downloadBytes: 9_000_000, uploadBytes: 7_000_000,
  })
  const high = snapshot(4_000, [row(17, 20_000_000, 7_000_000)])
  events.update(measureSample(quiet, high))
  const exit = snapshot(5_000, [])
  assert.equal(events.update(measureSample(high, exit)).length, 1)
  assert.equal(events.latest().length, 2)

  const open = new TrafficEvents(1)
  open.update(measureSample(initial, first))
  assert.equal(open.finish().length, 1)
  assert.equal(open.finish().length, 0)
})

test('keeps Unicode graphemes intact, strips terminal control characters, and uses SI units', () => {
  assert.equal(fitText('代理,foo', 5), '代理,')
  assert.equal(fitText('e\u0301✨abc', 3), 'e\u0301✨')
  assert.equal(fitText('a\x1b[2J', 8), 'a�[2J')
  assert.equal(formatRate(8_400_000), '8.4 MB/s')
  assert.equal(formatRate(1_000_000_000), '1 GB/s')
  assert.equal(formatRate(null), '—')
  const common = {
    width: 40, height: 8, events: [], sort: 'total', showAll: true, status: '',
    frame: measureSample(snapshot(0, [row(1, 0, 0)]),
      snapshot(1_000, [row(1, 1, 1)])),
  }
  assert.equal(renderTerminal(common).split('\r\n').length, 8)
  assert.match(renderTerminal(common), /Recent high-traffic events/)
})

test('round-trips CSV commas, quotes, line endings and Unicode across UTF-8 chunks', async () => {
  const values = ['2026-12-14T00:00:00.000Z', '工具, "名字"\r\nsecond\nthird\rlast🙂', '', '25']
  const csv = csvRow(values) + csvRow(['trailing', 'row'])
  const bytes = Buffer.from(csv)
  const fragments = Array.from(bytes, (_, index) => bytes.subarray(index, index + 1))
  const source = Readable.from(fragments).setEncoding('utf8')
  assert.deepEqual(await Array.fromAsync(csvRows(source)), [values, ['trailing', 'row']])
  const partial = Readable.from([csv + 'last,"incomplete\n']).setEncoding('utf8')
  assert.deepEqual(await Array.fromAsync(csvRows(partial)), [values, ['trailing', 'row']])
})

const date = (day, hour = 12) => new Date(2026, 11, day, hour)
const sample = (timestamp, processName = '下載, "工具"\nhelper', downloadBytes = 2_000) => ({
  timestamp, intervalMs: 1_000, pid: 16, processName, downloadBytes, uploadBytes: 11,
})
const event = (startTime, endTime) => ({
  startTime, endTime, pid: 16, processName: '下載, "工具"', sampleCount: 3,
  thresholdBytesPerSecond: 8, peakDownloadBytesPerSecond: 30, peakUploadBytesPerSecond: 14,
  downloadBytes: 2_000, uploadBytes: 11,
})

test('writes all three CSV schemas, archives past files, and preserves legacy JSONL with retention', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'network-monitor-test-'))
  const read = name => readFile(join(directory, name))
  try {
    const store = new LogStore(directory, 2)
    const today = date(14)
    await writeFile(join(directory, '2026-01-01.jsonl'), '{"legacy":true}\n')
    const oldest = sample(date(12).toISOString())
    const yesterday = sample(date(13).toISOString())
    const current = sample(today.toISOString())
    const yesterdayEvent = event(date(13, 11).toISOString(), date(13).toISOString())
    await store.append('samples', [oldest, yesterday, current], today)
    await store.append('events', [yesterdayEvent], today)
    await store.append('status', [{
      timestamp: yesterday.timestamp, event: 'sample_failure', detail: 'detail, with\nnewline',
    }, { timestamp: current.timestamp, event: 'monitor_start', detail: 'pid=24' }], today)
    const original = await read('samples/2026-12-13.csv')
    assert.deepEqual(await Array.fromAsync(store.query('samples', -Infinity, Infinity)),
      [oldest, yesterday, current])

    await store.maintain(today)
    assert.deepEqual(await readdir(join(directory, 'samples')), ['2026-12-13.csv.gz', '2026-12-14.csv'])
    assert.deepEqual(await readdir(join(directory, 'events')), ['2026-12-13.csv.gz'])
    assert.deepEqual(await readdir(join(directory, 'status')), ['2026-12-13.csv.gz', '2026-12-14.csv'])
    assert.deepEqual(gunzipSync(await read('samples/2026-12-13.csv.gz')), original)
    assert.equal((await read('2026-01-01.jsonl')).toString(), '{"legacy":true}\n')

    const statusCsv = gunzipSync(await read('status/2026-12-13.csv.gz')).toString()
    assert.match(statusCsv, /timestamp,event,intervalMs,wallIntervalMs,detail/)
    assert.match(statusCsv, /"detail, with\nnewline"/)
    assert.deepEqual(await Array.fromAsync(store.query('samples', -Infinity, Infinity)), [yesterday, current])
    assert.deepEqual(await Array.fromAsync(store.query('events', -Infinity, Infinity)), [yesterdayEvent])
    assert.equal((await read('samples/2026-12-14.csv')).toString().split('\r\n')[0],
      'timestamp,intervalMs,pid,processName,downloadBytes,uploadBytes')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('does not lose old data after a failed archive and recompresses a day with a late event', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'network-monitor-archive-'))
  try {
    const store = new LogStore(directory)
    const today = date(14)
    const earlier = event(date(13, 10).toISOString(), date(13, 11).toISOString())
    const late = event(date(13, 11).toISOString(), date(13, 23).toISOString())
    await store.append('events', [earlier], today)
    const source = join(directory, 'events', '2026-12-13.csv')
    const target = source + '.gz'
    await mkdir(target)
    await assert.rejects(store.maintain(today))
    assert.match(await readFile(source, 'utf8'), /2026-/)
    assert.deepEqual((await readdir(join(directory, 'events'))).sort(), ['2026-12-13.csv', '2026-12-13.csv.gz'])
    await rm(target, { recursive: true })
    await store.maintain(today)

    await store.append('events', [late], today)
    assert.deepEqual(await Array.fromAsync(store.query('events', -Infinity, Infinity)), [earlier, late])
    await store.maintain(today)
    assert.deepEqual(await readdir(join(directory, 'events')), ['2026-12-13.csv.gz'])
    assert.deepEqual(await Array.fromAsync(store.query('events', -Infinity, Infinity)), [earlier, late])

    // A crash after publishing gzip and before removing CSV leaves both variants.
    await writeFile(source, gunzipSync(await readFile(target)))
    assert.deepEqual(await Array.fromAsync(store.query('events', -Infinity, Infinity)), [earlier, late])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('applies half-open boundaries, prorates summary bytes, and exports full overlapping rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'network-monitor-query-'))
  try {
    const start = date(14, 0).getTime()
    const at = ms => new Date(start + ms).toISOString()
    const rows = [
      sample(at(0), 'before', 9_000),
      sample(at(1_000), 'one', 1_000),
      { ...sample(at(1_000), 'two', 0), pid: 25, uploadBytes: 3_000 },
      { ...sample(at(2_000), 'one', 2_000), pid: 26 },
      sample(at(3_000), 'after', 9_000),
    ]
    const store = new LogStore(directory)
    await store.append('samples', rows, date(14))
    await store.append('events', [event(at(-1_000), at(0)), event(at(-1_000), date(19).toISOString())], date(14))
    const from = start + 500
    const to = start + 1_500
    const results = await summarize(store.query('samples', from, to), from, to, 'download')
    assert.deepEqual(results, [
      { processName: 'one', downloaded: 1_500, uploaded: 11, peakDownload: 2_000, peakUpload: 11 },
      { processName: 'two', downloaded: 0, uploaded: 1_500, peakDownload: 0, peakUpload: 3_000 },
    ])
    const sorted = await summarize(store.query('samples', from, to), from, to, 'upload')
    assert.equal(sorted[0].processName, 'two')
    assert.match(summaryTable(results), /Peak download/)
    assert.deepEqual(await Array.fromAsync(store.query('samples', start + 1_000, start + 2_000)), [rows[3]])
    assert.deepEqual(await Array.fromAsync(store.query('samples', start, start)), [])
    assert.equal((await Array.fromAsync(store.query('events', start, to))).length, 1)

    const csv = await Array.fromAsync(exportRows(store, 'samples', from, to, 'csv'))
    assert.equal(csv[0], csvRow(columns.samples))
    assert.equal(csv.length, 4)
    const json = (await Array.fromAsync(exportRows(store, 'samples', from, to, 'jsonl'))).map(JSON.parse)
    assert.equal(json.length, 2)
    assert.equal(json[0].processes.length, 2)
    assert.equal(json[1].processes[0].downloadBytesPerSecond, 2_000)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('parses explicit and relative query windows', () => {
  assert.equal(parseQueryTime('2026-12-14T16:15:00+08:00'), Date.parse('2026-12-14T08:15:00Z'))
  assert.equal(parseQueryTime('2026-12-14T08:15:00.117000+00:00'), Date.parse('2026-12-14T08:15:00.117Z'))
  assert.throws(() => parseQueryTime('2026-02-30 00:00:00'), /Invalid/)
  assert.deepEqual(queryRange({ last: '5m' }, 600_000), [300_000, 600_000])
  assert.deepEqual(queryRange({ last: '24h' }, 86_400_000), [0, 86_400_000])
  assert.throws(() => queryRange({ last: '1h', to: '2026-12-14' }), /cannot be combined/)
  assert.throws(() => queryRange({ last: '0m' }), /positive duration/)
})
