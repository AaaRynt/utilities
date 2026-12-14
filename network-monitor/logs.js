import { createReadStream } from 'node:fs'
import { appendFile, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const LOG_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const RETENTION_DAYS = 30
const DAY_MS = 86_400_000

function logDate(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

async function logFiles(directory) {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isFile() && LOG_FILE.test(entry.name))
      .map(entry => entry.name).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

export class LogStore {
  #lastPrunedDate = null

  constructor(directory) {
    this.directory = directory
  }

  async prune(now = new Date()) {
    const today = logDate(now)
    if (today === this.#lastPrunedDate) return

    const cutoff = new Date(now)
    cutoff.setDate(cutoff.getDate() - (RETENTION_DAYS - 1))
    const oldestFile = logDate(cutoff) + '.jsonl'
    for (const filename of await logFiles(this.directory)) {
      if (filename < oldestFile) await rm(join(this.directory, filename), { force: true })
    }
    this.#lastPrunedDate = today
  }

  async append(records) {
    if (!records.length) return
    const files = new Map()
    for (const record of records) {
      const date = new Date(record.type === 'event' ? record.endTime : record.timestamp)
      const filename = logDate(date) + '.jsonl'
      const line = JSON.stringify(record) + '\n'
      files.set(filename, (files.get(filename) ?? '') + line)
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    for (const [filename, lines] of files) {
      await appendFile(join(this.directory, filename), lines, { mode: 0o600 })
    }
  }

  async *query(type, from, to) {
    // Allow a full day either side of UTC for log files named in another time zone.
    const firstDay = Math.floor(from / DAY_MS) - 1
    const lastDay = type === 'sample' ? Math.floor(to / DAY_MS) + 1 : Infinity
    for (const filename of await logFiles(this.directory)) {
      const day = Date.parse(filename.slice(0, 10)) / DAY_MS
      if (day < firstDay || day > lastDay) continue

      const input = createReadStream(join(this.directory, filename), { encoding: 'utf8' })
      const lines = createInterface({ input, crlfDelay: Infinity })
      try {
        for await (const line of lines) {
          let record
          try {
            record = JSON.parse(line)
          } catch {
            // A process interrupted mid-write may leave an incomplete line.
            continue
          }
          if (record?.type !== type) continue
          const start = Date.parse(type === 'event' ? record.startTime : record.timestamp)
          const end = Date.parse(type === 'event' ? record.endTime : record.timestamp)
          if (end >= from && start <= to) yield record
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      } finally {
        lines.close()
        input.destroy()
      }
    }
  }
}

export function parseQueryTime(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?)?$/.exec(text)
  if (!match) throw new Error(`Invalid date or time "${text}". Use YYYY-MM-DD HH:mm:ss or ISO 8601.`)

  const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '', zone = ''] = match
  const date = `${year}-${month}-${day}`
  const validDay = Date.parse(date + 'T00:00:00Z')
  const time = Date.parse(`${date}T${hour}:${minute}:${second}${fraction}${zone}`)
  if (!Number.isFinite(validDay) || new Date(validDay).toISOString().slice(0, 10) !== date ||
      !Number.isFinite(time) || Number(hour) > 23) {
    throw new Error(`Invalid date or time "${text}".`)
  }
  return time
}
