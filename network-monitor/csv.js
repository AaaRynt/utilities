export function csvRow(fields) {
  return fields.map(value => {
    const text = String(value ?? '')
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text
  }).join(',') + '\r\n'
}

export async function* csvRows(stream) {
  let row = []
  let field = ''
  let state = 'field'
  let skipLF = false

  for await (const chunk of stream) {
    for (const char of chunk) {
      if (skipLF) {
        skipLF = false
        if (char === '\n') continue
      }
      if (state === 'quoted') {
        if (char === '"') state = 'closed'
        else field += char
        continue
      }
      if (state === 'closed' && char === '"') {
        field += '"'
        state = 'quoted'
        continue
      }
      if (char === ',' || char === '\n' || char === '\r') {
        row.push(field)
        field = ''
        state = 'field'
        if (char !== ',') {
          yield row
          row = []
          skipLF = char === '\r'
        }
        continue
      }
      if (state === 'closed' || (char === '"' && field !== '')) {
        throw new Error('Invalid CSV quoting.')
      }
      if (char === '"') state = 'quoted'
      else field += char
    }
  }

  // Writers terminate every record. A concurrent append may leave a partial row at EOF.
}
