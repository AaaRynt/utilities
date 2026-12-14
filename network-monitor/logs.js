import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { appendFile, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { compose, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'

import { csvRow, csvRows } from './csv.js'

const LOG_FILE = /^(\d{4}-\d{2}-\d{2})\.csv(?:\.gz)?$/
const DAY_MS = 86_400_000
export const DEFAULT_RETENTION_DAYS = 30
export const columns = {
  samples: ['timestamp', 'intervalMs', 'pid', 'processName', 'downloadBytes', 'uploadBytes'],
  events: ['startTime', 'endTime', 'pid', 'processName', 'sampleCount', 'thresholdBytesPerSecond',
    'peakDownloadBytesPerSecond', 'peakUploadBytesPerSecond', 'downloadBytes', 'uploadBytes'],
  status: ['timestamp', 'event', 'intervalMs', 'wallIntervalMs', 'detail'],
}
const numericFields = new Set([
  'intervalMs', 'wallIntervalMs', 'pid', 'downloadBytes', 'uploadBytes', 'sampleCount',
  'thresholdBytesPerSecond', 'peakDownloadBytesPerSecond', 'peakUploadBytesPerSecond',
])

function logDate(date) {
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

async function logDates(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    return [...new Set(entries.filter(entry => entry.isFile())
      .map(entry => LOG_FILE.exec(entry.name)?.[1]).filter(Boolean))].sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function openIfPresent(path) {
  try {
    return await open(path, 'r')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function transform(source, target, codec, verify) {
  const temporary = target + '.' + randomUUID() + '.tmp'
  try {
    await pipeline(source, codec, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }))
    if (verify) {
      // Read the finished gzip stream back through its CRC and length checks.
      await pipeline(createReadStream(temporary), createGunzip(),
        new Writable({ write(_chunk, _encoding, done) { done() } }))
    }
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
}

export function sampleOverlap(row, from, to) {
  const end = Date.parse(row.timestamp)
  const firstOffset = Math.max(-row.intervalMs, from - end)
  const lastOffset = Math.min(0, to - end)
  return Math.max(0, lastOffset - firstOffset)
}

export class LogStore {
  #maintenanceDate = null
  #ready = new Set()

  constructor(directory, retentionDays = DEFAULT_RETENTION_DAYS) {
    this.directory = directory
    this.retentionDays = retentionDays
  }

  async maintain(now = new Date()) {
    const today = logDate(now)
    if (today === this.#maintenanceDate) return

    const cutoff = new Date(now)
    cutoff.setDate(cutoff.getDate() - (this.retentionDays - 1))
    const oldest = cutoff.getFullYear() > 0 ? logDate(cutoff) : ''
    for (const kind of Object.keys(columns)) {
      const directory = join(this.directory, kind)
      for (const date of await logDates(directory)) {
        const plain = join(directory, date + '.csv')
        const zipped = plain + '.gz'
        if (date < oldest) {
          await rm(plain, { force: true })
          await rm(zipped, { force: true })
          this.#ready.delete(plain)
        } else if (date < today) {
          const file = await openIfPresent(plain)
          if (!file) continue
          await transform(file.createReadStream(), zipped, createGzip(), true)
          await rm(plain)
          this.#ready.delete(plain)
        }
      }
    }
    this.#maintenanceDate = today
  }

  async append(kind, records, now = new Date()) {
    if (!records.length) return
    const directory = join(this.directory, kind)
    const fields = columns[kind]
    const today = logDate(now)
    const files = new Map()
    for (const record of records) {
      const date = logDate(new Date(kind === 'events' ? record.endTime : record.timestamp))
      const line = csvRow(fields.map(field => record[field]))
      files.set(date, (files.get(date) ?? '') + line)
    }
    for (const [date, lines] of files) {
      const path = join(directory, date + '.csv')
      if (!this.#ready.has(path)) {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        // Late events can end on a day already archived. Reopen the complete day atomically.
        const plain = await openIfPresent(path)
        if (plain) {
          await plain.close()
        } else {
          const archive = await openIfPresent(path + '.gz')
          if (archive) await transform(archive.createReadStream(), path, createGunzip(), false)
        }
        const destination = await open(path, 'a', 0o600)
        try {
          if ((await destination.stat()).size === 0) await destination.appendFile(csvRow(fields))
        } finally {
          await destination.close()
        }
        this.#ready.add(path)
      }
      await appendFile(path, lines, { mode: 0o600 })
      if (date < today) this.#maintenanceDate = null
    }
  }

  async *query(kind, from, to) {
    if (from >= to) return
    const directory = join(this.directory, kind)
    const fields = columns[kind]
    // Pad UTC days for local date filenames and samples that cross midnight.
    const firstDay = Math.floor(from / DAY_MS) - 1
    const lastDay = kind === 'events' ? Infinity : Math.floor(to / DAY_MS) + 2
    for (const date of await logDates(directory)) {
      const day = Date.parse(date) / DAY_MS
      if (day < firstDay || day > lastDay) continue

      const path = join(directory, date + '.csv')
      const plain = await openIfPresent(path)
      const file = plain ?? await openIfPresent(path + '.gz')
      if (!file) continue
      // If both exist, plain contains the entire day. This also handles interrupted compression.
      const input = file.createReadStream()
      const text = (plain ? input : compose(input, createGunzip())).setEncoding('utf8')
      let header = true
      try {
        for await (const values of csvRows(text)) {
          if (header) {
            header = false
            if (values.length !== fields.length || fields.some((field, index) => field !== values[index])) {
              throw new Error('Unexpected CSV header.')
            }
            continue
          }
          if (values.length !== fields.length) throw new Error('Unexpected CSV field count.')
          const row = {}
          for (const [index, field] of fields.entries()) {
            const value = values[index]
            if (!numericFields.has(field)) {
              row[field] = value
              continue
            }
            const number = Number(value)
            if (value === '' || !Number.isFinite(number)) throw new Error(`Invalid ${field}.`)
            row[field] = number
          }
          if (kind === 'samples' && sampleOverlap(row, from, to) > 0) yield row
          if (kind === 'events' && Date.parse(row.endTime) > from && Date.parse(row.startTime) < to) yield row
        }
      } catch (error) {
        throw new Error(`${date}.csv in ${directory}: ${error.message}`, { cause: error })
      } finally {
        text.destroy()
      }
    }
  }
}
