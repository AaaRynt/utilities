import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { LogStore, parseQueryTime } from './logs.js'
import { hasActivity, measureSample, parseNettop, parseProcessStarts, SampleRing, TrafficEvents } from './sampling.js'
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

test('reads native ps start times as UTC regardless of the display time zone', () => {
  const result = parseProcessStarts('  100 Sun Dec 13 11:59:02 2026   \ninvalid\n')
  assert.deepEqual([...result], [[100, Date.parse('2026-12-13T11:59:02Z')]])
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

test('holds at most 60 frames, expiring older frames even after a sampling gap', () => {
  const ring = new SampleRing()
  const frame = (tag, offset) => ({ tag, timestamp: new Date(origin + offset).toISOString() })
  for (let i = 0; i < 80; i++) ring.push(frame(i, i * 1_000), i * 1_000)
  assert.equal(ring.length, 60)
  assert.deepEqual(ring.latest, frame(79, 79_000))
  ring.push(frame(80, 150_000), 80_000)
  assert.equal(ring.length, 1)
  assert.deepEqual(ring.latest, frame(80, 150_000))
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

test('logs by local date, prunes 30 days, and queries sample times and overlapping events', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'network-monitor-test-'))
  try {
    const store = new LogStore(directory)
    await writeFile(join(directory, '2026-11-13.jsonl'), '')
    await writeFile(join(directory, '2026-11-14.jsonl'), '')
    await writeFile(join(directory, 'keep.txt'), '')
    await store.prune(new Date(2026, 11, 13, 12))
    assert.deepEqual((await readdir(directory)).sort(), ['2026-11-14.jsonl', 'keep.txt'])
    const end = new Date(2026, 11, 13, 12).toISOString()
    const start = new Date(2026, 11, 12, 23, 59, 59).toISOString()
    const sample = { type: 'sample', timestamp: end, intervalMs: 1_000, processes: [] }
    const event = { type: 'event', startTime: start, endTime: end }
    const longEvent = { ...event, endTime: new Date(2026, 11, 17, 12).toISOString() }
    await store.append([sample, event, longEvent])
    await appendFile(join(directory, '2026-12-13.jsonl'), '{"incomplete":')
    const cutoff = parseQueryTime('2026-12-13 00:00:00')
    assert.deepEqual(await Array.fromAsync(store.query('sample', cutoff, Date.parse(end))), [sample])
    assert.deepEqual(await Array.fromAsync(store.query('event', cutoff, cutoff)), [event, longEvent])
    assert.equal(parseQueryTime('2026-12-13T16:15:00+08:00'), Date.parse('2026-12-13T08:15:00Z'))
    assert.throws(() => parseQueryTime('2026-02-30 00:00:00'), /Invalid/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
