import { hasActivity } from './sampling.js'

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
const numberFormat = new Intl.NumberFormat('en', { maximumFractionDigits: 1, useGrouping: false })
const timeFormat = new Intl.DateTimeFormat('en', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

export function formatBytes(bytes) {
  let unit = 0
  while (bytes >= 1_000 && unit < units.length - 1) {
    bytes /= 1_000
    unit++
  }
  return `${numberFormat.format(bytes)} ${units[unit]}`
}

export function formatRate(rate) {
  return rate == null ? '—' : formatBytes(rate) + '/s'
}

function graphemeWidth(grapheme) {
  if (/^\p{Mark}+$/u.test(grapheme)) return 0
  if (/[\p{Emoji_Presentation}\uFE0F]/u.test(grapheme)) return 2
  const code = grapheme.codePointAt(0)
  const wide = (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd)
  return wide ? 2 : 1
}

export function fitText(text, limit, pad = false) {
  const clean = text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '�')
  let result = ''
  let width = 0
  for (const { segment } of segmenter.segment(clean)) {
    const size = graphemeWidth(segment)
    if (width + size > limit) break
    result += segment
    width += size
  }
  return pad ? result + ' '.repeat(limit - width) : result
}

function activitySort(process, sort) {
  const { downloadBytesPerSecond: down, uploadBytesPerSecond: up } = process
  if (sort === 'download') return down ?? -1
  if (sort === 'upload') return up ?? -1
  return down === null ? -1 : down + up
}

export function renderTerminal({ width, height, frame, events, sort, showAll, status }) {
  const columns = Math.max(1, width - 1)
  const pidWidth = 6
  const rateWidth = columns < 50 ? 10 : 13
  const nameWidth = Math.max(1, columns - pidWidth - 2 * rateWidth - 6)
  const tableRow = (name, pid, down, up) => [
    fitText(name, nameWidth, true), String(pid).padStart(pidWidth),
    down.padStart(rateWidth), up.padStart(rateWidth),
  ].join('  ')
  const processes = (frame?.processes ?? [])
    .filter(process => showAll || hasActivity(process))
    .sort((a, b) => activitySort(b, sort) - activitySort(a, sort) || a.pid - b.pid)

  const lines = ['Network Monitor', '[t] Total  [d] Download  [u] Upload  [a] Toggle idle  [Ctrl+C] Quit']
  const actualPeriod = frame?.intervalMs == null ? '' : ` | ${Math.round(frame.intervalMs)} ms`
  lines.push(`Sort: ${sort} | Idle: ${showAll ? 'shown' : 'hidden'}${actualPeriod}`)
  lines.push(tableRow('Process', 'PID', 'Download', 'Upload'))

  const maxEventLines = Math.max(0, Math.min(5, height - lines.length - 2))
  const footer = []
  if (maxEventLines > 0) {
    footer.push('Recent high-traffic events')
    for (const event of events.slice(0, maxEventLines)) {
      const time = timeFormat.format(Date.parse(event.endTime))
      const state = event.ongoing ? ' (ongoing)' : ''
      const down = formatRate(event.peakDownloadBytesPerSecond)
      const up = formatRate(event.peakUploadBytesPerSecond)
      const description = `${event.processName} (${event.pid})${state}`
      footer.push(`${time}  ${fitText(description, Math.max(1, columns - down.length - up.length - 17))}  ↓ ${down}  ↑ ${up}`)
    }
    if (!events.length) footer.push('None yet.')
  }

  const available = Math.max(0, height - lines.length - footer.length)
  if (available > 0) {
    if (status || !processes.length) lines.push(status || 'No network activity.')
    else {
      for (const process of processes.slice(0, available)) {
        lines.push(tableRow(process.processName, process.pid,
          formatRate(process.downloadBytesPerSecond), formatRate(process.uploadBytesPerSecond)))
      }
    }
  }

  while (lines.length + footer.length < height) lines.push('')
  return [...lines, ...footer].slice(0, height).map(line => fitText(line, columns)).join('\r\n')
}
