import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'

export const SAMPLE_PERIOD_MS = 1_000
const MAX_SAMPLE_GAP_MS = 2_500
const MAX_CLOCK_DRIFT_MS = 500
const run = promisify(execFile)
const nativeOptions = {
  env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  maxBuffer: 8 * 1024 * 1024,
  timeout: 4_000,
}

function csvFields(line) {
  const fields = line.split(',')
  if (fields.at(-1) === '') fields.pop()
  return fields
}

export function parseNettop(csv) {
  const [header, ...lines] = csv.trimEnd().split(/\r?\n/)
  const [label, ...columns] = csvFields(header)
  const downloadIndex = columns.indexOf('bytes_in')
  const uploadIndex = columns.indexOf('bytes_out')
  if (label !== '' || columns.length !== 2 || downloadIndex < 0 || uploadIndex < 0) {
    throw new Error('Unexpected nettop CSV header. Expected process byte counters.')
  }

  const processes = new Map()
  const seen = new Set()
  for (const line of lines) {
    // Split the two counters from the right, allowing commas in the process name.
    const fields = csvFields(line)
    const values = fields.splice(-2)
    let nameAndPid = fields.join(',')
    if (nameAndPid.startsWith('"') && nameAndPid.endsWith('"')) {
      nameAndPid = nameAndPid.slice(1, -1).replaceAll('""', '"')
    }
    const nameMatch = /^(.+)\.(\d+)$/u.exec(nameAndPid)
    if (!nameMatch) continue

    const [, processName, pidText] = nameMatch
    const pid = Number(pidText)
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    if (seen.has(pid)) {
      processes.delete(pid)
      continue
    }
    seen.add(pid)

    if (values.length !== 2 || !values.every(value => /^\d+$/.test(value))) continue
    processes.set(pid, {
      pid,
      processName,
      download: BigInt(values[downloadIndex]),
      upload: BigInt(values[uploadIndex]),
    })
  }
  return processes
}

export function parseProcessMetadata(output) {
  const metadata = new Map()
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+([A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})(?: +([^\r\n]*))?$/.exec(line)
    if (!match) continue

    const startedAt = Date.parse(match[2] + ' UTC')
    if (!Number.isFinite(startedAt)) continue
    const executablePath = match[3]?.startsWith('/') ? match[3] : null
    metadata.set(Number(match[1]), { startedAt, executablePath })
  }
  return metadata
}

export async function collectSnapshot() {
  // A single CSV snapshot ends with EOF, avoiding nettop's multi-sample pipe buffering.
  // -n disables name lookups. Leaving out -d explicitly selects cumulative counters.
  const { stdout } = await run('/usr/bin/nettop', [
    '-n', '-P', '-x', '-L', '1', '-J', 'bytes_in,bytes_out',
  ], nativeOptions)
  const monotonic = performance.now()
  const wallTime = Date.now()
  const processes = parseNettop(stdout)
  if (processes.size > 0) {
    // Fetch identity and the optional full executable name in the same ps invocation.
    const selection = processes.size <= 5_000 ? ['-p', [...processes.keys()].join(',')] : ['-ax']
    let metadata
    try {
      const { stdout: psOutput } = await run('/bin/ps', [
        '-ww', ...selection, '-o', 'pid=,lstart=,comm=',
      ], { ...nativeOptions, env: { ...nativeOptions.env, LC_ALL: 'en_US.UTF-8' } })
      metadata = parseProcessMetadata(psOutput)
    } catch (error) {
      if (error.code !== 1 || error.stdout?.trim() || error.stderr?.trim()) throw error
      metadata = new Map() // All selected processes may have exited.
    }

    for (const [pid, row] of processes) {
      const info = metadata.get(pid)
      const valid = info && info.startedAt <= wallTime
      row.startedAt = valid ? info.startedAt : null
      row.executablePath = valid ? info.executablePath : null
    }
  }
  return { monotonic, wallTime, processes }
}

export function measureSample(previous, current) {
  const timestamp = new Date(current.wallTime).toISOString()
  const elapsed = previous ? current.monotonic - previous.monotonic : null
  const wallElapsed = previous ? current.wallTime - previous.wallTime : null
  const hasInterval = elapsed > 0 && elapsed <= MAX_SAMPLE_GAP_MS &&
    wallElapsed > 0 && wallElapsed <= MAX_SAMPLE_GAP_MS &&
    Math.abs(wallElapsed - elapsed) <= MAX_CLOCK_DRIFT_MS
  const intervalMs = hasInterval ? elapsed : null
  const intervalStart = hasInterval ? new Date(previous.wallTime).toISOString() : null
  const processes = []

  for (const row of current.processes.values()) {
    const { pid, processName, startedAt, executablePath } = row
    const process = {
      pid, processName: executablePath ? basename(executablePath) : processName,
      downloadBytes: null, uploadBytes: null,
      downloadBytesPerSecond: null, uploadBytesPerSecond: null,
    }
    processes.push(process)
    if (!hasInterval || !Number.isFinite(startedAt)) continue

    const old = previous.processes.get(pid)
    let download = row.download
    let upload = row.upload
    if (old) {
      if (old.startedAt !== startedAt || old.processName !== processName) continue
      download -= old.download
      upload -= old.upload
    } else if (startedAt <= previous.wallTime) {
      // A pre-existing process may have counters from before this interval.
      continue
    }

    if (download < 0n || upload < 0n ||
        download > Number.MAX_SAFE_INTEGER || upload > Number.MAX_SAFE_INTEGER) continue

    process.downloadBytes = Number(download)
    process.uploadBytes = Number(upload)
    process.downloadBytesPerSecond = process.downloadBytes * 1_000 / intervalMs
    process.uploadBytesPerSecond = process.uploadBytes * 1_000 / intervalMs
  }
  const gap = previous && !hasInterval ? { intervalMs: elapsed, wallIntervalMs: wallElapsed } : null
  return { timestamp, intervalStart, intervalMs, gap, processes }
}

export function hasActivity(process) {
  return process.downloadBytes > 0 || process.uploadBytes > 0
}

export class TrafficEvents {
  #open = new Map()
  #recent = []

  constructor(thresholdBytesPerSecond) {
    this.thresholdBytesPerSecond = thresholdBytesPerSecond
  }

  update(frame) {
    const continuous = new Set()
    for (const process of frame.processes) {
      const { pid, processName, downloadBytes, uploadBytes, downloadBytesPerSecond, uploadBytesPerSecond } = process
      if (!(downloadBytesPerSecond > this.thresholdBytesPerSecond ||
            uploadBytesPerSecond > this.thresholdBytesPerSecond)) continue

      continuous.add(pid)
      const event = this.#open.get(pid) ?? {
        type: 'event',
        pid,
        processName,
        startTime: frame.intervalStart,
        endTime: null,
        sampleCount: 0,
        thresholdBytesPerSecond: this.thresholdBytesPerSecond,
        peakDownloadBytesPerSecond: 0,
        peakUploadBytesPerSecond: 0,
        downloadBytes: 0,
        uploadBytes: 0,
      }
      event.endTime = frame.timestamp
      event.sampleCount++
      event.peakDownloadBytesPerSecond = Math.max(event.peakDownloadBytesPerSecond, downloadBytesPerSecond)
      event.peakUploadBytesPerSecond = Math.max(event.peakUploadBytesPerSecond, uploadBytesPerSecond)
      event.downloadBytes += downloadBytes
      event.uploadBytes += uploadBytes
      this.#open.set(pid, event)
    }

    return this.#closeExcept(continuous)
  }

  finish() {
    return this.#closeExcept(new Set())
  }

  #closeExcept(continuous) {
    const completed = []
    for (const [pid, event] of this.#open) {
      if (continuous.has(pid)) continue
      this.#open.delete(pid)
      completed.push(event)
    }
    this.#recent = [...this.#recent, ...completed]
      .sort((a, b) => b.endTime.localeCompare(a.endTime)).slice(0, 5)
    return completed
  }

  latest() {
    return [
      ...Array.from(this.#open.values(), event => ({ ...event, ongoing: true })),
      ...this.#recent,
    ].sort((a, b) => b.endTime.localeCompare(a.endTime)).slice(0, 5)
  }
}
