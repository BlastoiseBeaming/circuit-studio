// CSV writing per RFC 4180: fields with a comma, quote, line break or outer
// space are wrapped in double quotes, quotes inside are doubled, lines end CRLF.

export function csvField(value: string | number): string {
  const s = String(value);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One record, including its line ending. */
export const csvLine = (fields: (string | number)[]): string => fields.map(csvField).join(',') + '\r\n';
