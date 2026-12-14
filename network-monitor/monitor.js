import { once } from 'node:events'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { LogStore, parseQueryTime } from './logs.js'
import {
  collectSnapshot, hasActivity, measureSample, SAMPLE_PERIOD_MS, SampleRing, TrafficEvents,
} from './sampling.js'
import { renderTerminal } from './terminal.js'

const DEFAULT_LOG_DIR = join(homedir(), 'Library', 'Logs', 'network-monitor')
const USAGE = `Usage:
  node monitor.js [--threshold <MB/s>] [--all] [--log-dir <path>]
  node monitor.js events [--from <time>] [--to <time>] [--log-dir <path>]
  node monitor.js history [--from <time>] [--to <time>] [--log-dir <path>]

--threshold  High-traffic threshold per direction, default 5 MB/s (decimal).
--all        Show idle processes on startup.
--from, --to Inclusive time bounds in local YYYY-MM-DD HH:mm:ss or ISO 8601.
--log-dir    Log directory, default ~/Library/Logs/network-monitor.
-h, --help   Show this help.

Live keys: t total, d download, u upload, a toggle idle, Ctrl+C quit.
`

async function monitor(store, threshold, showAll) {
  if (process.platform !== 'darwin') throw new Error('Live monitoring requires macOS.')
  const { stdin, stdout } = process
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('Live monitoring requires an interactive terminal.')

  const ring = new SampleRing()
  const traffic = new TrafficEvents(threshold)
  const stop = new AbortController()
  let previous = null
  let sort = 'total'
  let status = 'Collecting the initial baseline…'

  function draw() {
    stdout.write('\x1b[H' + renderTerminal({
      width: stdout.columns || 80,
      height: stdout.rows || 24,
      frame: ring.latest,
      events: traffic.latest(),
      sort,
      showAll,
      status,
    }) + '\x1b[J')
  }

  function interrupt() {
    process.exitCode = 130
    stop.abort()
  }

  function terminate() {
    if (!stop.signal.aborted) process.exitCode = 143
    stop.abort()
  }

  const sortKeys = { t: 'total', d: 'download', u: 'upload' }
  function onInput(input) {
    const keys = input.toString('utf8')
    if (keys.includes('\x03')) {
      interrupt()
      return
    }
    if (stop.signal.aborted || keys.startsWith('\x1b')) return
    if (keys === 'a') showAll = !showAll
    else if (Object.hasOwn(sortKeys, keys)) sort = sortKeys[keys]
    else return
    draw()
  }

  const wasRaw = stdin.isRaw
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  let screenActive = false
  try {
    await store.prune()
    if (stop.signal.aborted) return
    stdin.setRawMode(true)
    stdin.on('data', onInput)
    stdout.on('resize', draw)
    screenActive = true
    stdout.write('\x1b[?1049h\x1b[?25l')
    draw()

    let next = performance.now()
    let failedSamples = 0
    while (!stop.signal.aborted) {
      try {
        await delay(Math.max(0, next - performance.now()), undefined, { signal: stop.signal })
      } catch (error) {
        if (error.name === 'AbortError') break
        throw error
      }

      let snapshot
      try {
        snapshot = await collectSnapshot()
      } catch (error) {
        previous = null
        await store.append(traffic.finish())
        await store.prune()
        if (++failedSamples >= 3) throw error
        status = 'Could not read a network sample. Retrying…'
      }

      if (snapshot) {
        failedSamples = 0
        const frame = measureSample(previous, snapshot)
        const activity = frame.processes.filter(hasActivity)
        status = frame.intervalMs === null
          ? previous ? 'Sampling gap detected. Establishing a new baseline…' : 'Collecting a baseline…'
          : ''
        previous = snapshot
        ring.push(frame, snapshot.monotonic)
        const records = traffic.update(frame)
        if (activity.length) {
          records.unshift({
            type: 'sample',
            timestamp: frame.timestamp,
            intervalMs: frame.intervalMs,
            processes: activity,
          })
        }
        await store.append(records)
        await store.prune(new Date(snapshot.wallTime))
      }
      if (!stop.signal.aborted) draw()

      next += SAMPLE_PERIOD_MS
      const now = performance.now()
      if (next < now) next = now + SAMPLE_PERIOD_MS
    }
  } finally {
    try {
      await store.append(traffic.finish())
    } finally {
      if (screenActive) {
        stdout.off('resize', draw)
        stdout.write('\x1b[?25h\x1b[?1049l')
        stdin.off('data', onInput)
        stdin.setRawMode(wasRaw)
        stdin.pause()
      }
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', terminate)
    }
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      threshold: { type: 'string' },
      all: { type: 'boolean' },
      'log-dir': { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    process.stdout.write(USAGE)
    return
  }
  const [command] = positionals
  if (positionals.length > 1 || (command && !['history', 'events'].includes(command))) {
    throw new Error('Unknown command. Use --help for usage.')
  }

  const store = new LogStore(values['log-dir'] ? resolve(values['log-dir']) : DEFAULT_LOG_DIR)
  if (command) {
    if (values.threshold !== undefined || values.all) {
      throw new Error('--threshold and --all are for live monitoring.')
    }
    const from = values.from === undefined ? -Infinity : parseQueryTime(values.from)
    const to = values.to === undefined ? Infinity : parseQueryTime(values.to)
    if (from > to) throw new Error('--from must be earlier than or equal to --to.')
    const type = command === 'history' ? 'sample' : 'event'
    for await (const record of store.query(type, from, to)) {
      if (!process.stdout.write(JSON.stringify(record) + '\n')) await once(process.stdout, 'drain')
    }
    return
  }

  if (values.from !== undefined || values.to !== undefined) {
    throw new Error('--from and --to are for history and events.')
  }
  const threshold = Number(values.threshold ?? 5) * 1_000_000
  if (!Number.isFinite(threshold) || threshold <= 0) {
    throw new Error('--threshold must be a positive number in MB/s.')
  }
  await monitor(store, threshold, values.all ?? false)
}

try {
  await main()
} catch (error) {
  process.stderr.write(`network-monitor: ${error.message}\n`)
  process.exitCode = 1
}
