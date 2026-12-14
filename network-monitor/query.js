import { csvRow } from './csv.js'
import { columns, sampleOverlap } from './logs.js'
import { fitText, formatBytes, formatRate } from './terminal.js'

export function parseQueryTime(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(text)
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

export function queryRange(values, now = Date.now()) {
  if (values.last !== undefined) {
    if (values.from !== undefined || values.to !== undefined) {
      throw new Error('--last cannot be combined with --from or --to.')
    }
    const match = /^([1-9]\d*)([smhd])$/.exec(values.last)
    const multipliers = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }
    const duration = match && Number(match[1]) * multipliers[match[2]]
    if (!duration || !Number.isSafeInteger(duration) || !Number.isFinite(new Date(now - duration).getTime())) {
      throw new Error('--last requires a positive duration such as 5m, 1h or 24h.')
    }
    return [now - duration, now]
  }

  const from = values.from === undefined ? -Infinity : parseQueryTime(values.from)
  const to = values.to === undefined ? Infinity : parseQueryTime(values.to)
  if (from > to) throw new Error('--from must be earlier than or equal to --to.')
  return [from, to]
}

export async function* exportRows(store, kind, from, to, format) {
  const fields = columns[kind]
  if (format === 'csv') yield csvRow(fields)

  let sample = null
  for await (const row of store.query(kind, from, to)) {
    if (format === 'csv') {
      yield csvRow(fields.map(field => row[field]))
    } else if (kind === 'events') {
      yield JSON.stringify({ type: 'event', ...row }) + '\n'
    } else {
      const { timestamp, intervalMs, ...process } = row
      if (!sample || sample.timestamp !== timestamp || sample.intervalMs !== intervalMs) {
        if (sample) yield JSON.stringify(sample) + '\n'
        sample = { type: 'sample', timestamp, intervalMs, processes: [] }
      }
      sample.processes.push({
        ...process,
        downloadBytesPerSecond: process.downloadBytes * 1_000 / intervalMs,
        uploadBytesPerSecond: process.uploadBytes * 1_000 / intervalMs,
      })
    }
  }
  if (sample) yield JSON.stringify(sample) + '\n'
}

export async function summarize(rows, from, to, sort) {
  const processes = new Map()
  for await (const row of rows) {
    const fraction = sampleOverlap(row, from, to) / row.intervalMs
    if (!(fraction > 0)) continue
    const { processName, intervalMs, downloadBytes, uploadBytes } = row
    let totals = processes.get(processName)
    if (!totals) {
      totals = { processName, downloaded: 0, uploaded: 0, peakDownload: 0, peakUpload: 0 }
      processes.set(processName, totals)
    }
    totals.downloaded += downloadBytes * fraction
    totals.uploaded += uploadBytes * fraction
    totals.peakDownload = Math.max(totals.peakDownload, downloadBytes * 1_000 / intervalMs)
    totals.peakUpload = Math.max(totals.peakUpload, uploadBytes * 1_000 / intervalMs)
  }

  const score = sort === 'download' ? row => row.downloaded
    : sort === 'upload' ? row => row.uploaded : row => row.downloaded + row.uploaded
  return [...processes.values()].sort((a, b) => score(b) - score(a) ||
    a.processName.localeCompare(b.processName, 'en'))
}

export function summaryTable(rows, width = 90) {
  const headings = ['Downloaded', 'Uploaded', 'Peak download', 'Peak upload']
  const nameWidth = Math.max(7, Math.min(42, width - 60))
  const line = (name, values) => [fitText(name, nameWidth, true),
    ...values.map((value, index) => value.padStart(Math.max(11, headings[index].length))),
  ].join('  ')
  const table = [line('Process', headings)]
  for (const row of rows) {
    table.push(line(row.processName, [
      formatBytes(row.downloaded), formatBytes(row.uploaded),
      formatRate(row.peakDownload), formatRate(row.peakUpload),
    ]))
  }
  if (!rows.length) table.push('No measured traffic in this range.')
  return table.join('\n') + '\n'
}
