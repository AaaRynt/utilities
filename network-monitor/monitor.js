import { once } from 'node:events'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { DEFAULT_RETENTION_DAYS, LogStore } from './logs.js'
import { exportRows, queryRange, summarize, summaryTable } from './query.js'
import {
  collectSnapshot, hasActivity, measureSample, SAMPLE_PERIOD_MS, TrafficEvents,
} from './sampling.js'
import { renderTerminal } from './terminal.js'

const DEFAULT_LOG_DIR = join(homedir(), 'Library', 'Logs', 'network-monitor')
const USAGE = `Usage:
  node monitor.js [--threshold <MB/s>] [--all] [--retention-days <days>] [--log-dir <path>]
  node monitor.js summary [--last <duration> | --from <time> --to <time>] [--sort <order>] [--log-dir <path>]
  node monitor.js history|events [--last <duration> | --from <time> --to <time>] [--format jsonl|csv] [--log-dir <path>]

--threshold       High-traffic threshold per direction, default 5 MB/s (decimal).
--all             Show idle processes on startup.
--retention-days  Calendar days of CSV logs to keep, including today (default 30).
--last            Relative duration, for example 5m, 1h, or 24h.
--from, --to      Start inclusive, end exclusive. Use local YYYY-MM-DD HH:mm:ss or ISO 8601.
--sort            Summary order: total (default), download, or upload.
--format          History and events export format, default jsonl.
--log-dir         Log directory, default ~/Library/Logs/network-monitor.
-h, --help        Show this help.

Live keys: t total, d download, u upload, a toggle idle, Ctrl+C quit.
`

async function monitor(store, threshold, showAll) {
  if (process.platform !== 'darwin') throw new Error('Live monitoring requires macOS.')
  const { stdin, stdout } = process
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('Live monitoring requires an interactive terminal.')

  const traffic = new TrafficEvents(threshold)
  const stop = new AbortController()
  let previous = null
  let frame = null
  let baselineReason = 'startup'
  let exitReason = 'completed'
  let maintenanceRetryAt = 0
  let sort = 'total'
  let status = 'Collecting the initial baseline…'

  function draw() {
    stdout.write('\x1b[H' + renderTerminal({
      width: stdout.columns || 80,
      height: stdout.rows || 24,
      frame,
      events: traffic.latest(),
      sort,
      showAll,
      status,
    }) + '\x1b[J')
  }

  function interrupt() {
    if (stop.signal.aborted) return
    exitReason = 'SIGINT'
    process.exitCode = 130
    stop.abort()
  }

  function terminate() {
    if (stop.signal.aborted) return
    exitReason = 'SIGTERM'
    process.exitCode = 143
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

  function statusRecord(event, detail, timestamp = new Date().toISOString(), timing = {}) {
    return { timestamp, event, detail, ...timing }
  }

  async function maintain() {
    if (performance.now() < maintenanceRetryAt) return
    try {
      await store.maintain()
    } catch (error) {
      maintenanceRetryAt = performance.now() + 60_000
      await store.append('status', [statusRecord('maintenance_failure', error.message)])
    }
  }

  const wasRaw = stdin.isRaw
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  let screenActive = false
  let started = false
  try {
    await store.append('status', [statusRecord('monitor_start', `pid=${process.pid}`)])
    started = true
    await maintain()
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
        frame = null
        baselineReason = 'sampling_failure'
        await store.append('status', [statusRecord('sample_failure', error.message)])
        await store.append('events', traffic.finish())
        if (++failedSamples >= 3) throw error
        status = 'Could not read a network sample. Retrying…'
      }

      if (snapshot) {
        failedSamples = 0
        frame = measureSample(previous, snapshot)
        previous = snapshot
        status = ''
        if (frame.intervalMs === null) {
          const records = []
          if (frame.gap) {
            baselineReason = 'invalid_interval'
            records.push(statusRecord('interval_anomaly', 'Discarded an invalid sampling interval.',
              frame.timestamp, frame.gap))
          }
          records.push(statusRecord('baseline_reset', baselineReason, frame.timestamp))
          await store.append('status', records)
          status = frame.gap ? 'Sampling gap detected. Establishing a new baseline…' : 'Collecting a baseline…'
        }
        const activity = frame.processes.filter(hasActivity).map(process => ({
          timestamp: frame.timestamp, intervalMs: frame.intervalMs, ...process,
        }))
        await store.append('samples', activity)
        await store.append('events', traffic.update(frame))
      }
      await maintain()
      if (!stop.signal.aborted) draw()

      next += SAMPLE_PERIOD_MS
      const now = performance.now()
      if (next < now) next = now + SAMPLE_PERIOD_MS
    }
  } catch (error) {
    exitReason = `error: ${error.message}`
    throw error
  } finally {
    try {
      if (started) {
        try {
          await store.append('events', traffic.finish())
        } finally {
          await store.append('status', [statusRecord('monitor_exit', exitReason)])
        }
        await maintain()
      }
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
      'retention-days': { type: 'string' },
      last: { type: 'string' },
      sort: { type: 'string' },
      format: { type: 'string' },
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
  if (positionals.length > 1 || (command && !['history', 'events', 'summary'].includes(command))) {
    throw new Error('Unknown command. Use --help for usage.')
  }
  const retention = Number(values['retention-days'] ?? DEFAULT_RETENTION_DAYS)
  if (!Number.isSafeInteger(retention) || retention < 1) {
    throw new Error('--retention-days must be a positive integer.')
  }
  const directory = values['log-dir'] ? resolve(values['log-dir']) : DEFAULT_LOG_DIR
  const store = new LogStore(directory, retention)
  if (command) {
    if (values.threshold !== undefined || values.all || values['retention-days'] !== undefined) {
      throw new Error('--threshold, --all and --retention-days are for live monitoring.')
    }
    const [from, to] = queryRange(values)
    if (command === 'summary') {
      const sort = values.sort ?? 'total'
      if (!['download', 'upload', 'total'].includes(sort)) {
        throw new Error('--sort must be total, download, or upload.')
      }
      if (values.format !== undefined) throw new Error('--format is for history and events.')
      const rows = await summarize(store.query('samples', from, to), from, to, sort)
      process.stdout.write(summaryTable(rows, process.stdout.columns))
      return
    }

    if (values.sort !== undefined) throw new Error('--sort is for summary.')
    const format = values.format ?? 'jsonl'
    if (!['jsonl', 'csv'].includes(format)) throw new Error('--format must be jsonl or csv.')
    const kind = command === 'history' ? 'samples' : 'events'
    for await (const chunk of exportRows(store, kind, from, to, format)) {
      if (!process.stdout.write(chunk)) await once(process.stdout, 'drain')
    }
    return
  }

  if ([values.from, values.to, values.last, values.sort, values.format].some(value => value !== undefined)) {
    throw new Error('Time ranges, --sort and --format require a query command.')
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
