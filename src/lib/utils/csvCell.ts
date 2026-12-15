/**
 * One CSV cell for exports that people open in a spreadsheet.
 *
 * A cell that starts with `=`, `+`, `-`, `@`, TAB or CR would be read as a formula by a
 * spreadsheet, so it gets a single quote in front (OWASP guidance). The cell is then
 * quoted when it holds a separator, quote or line break, or always with `alwaysQuote`.
 */
export function csvCell(value: unknown, options: { alwaysQuote?: boolean } = {}): string {
  let text = value === undefined || value === null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return options.alwaysQuote || /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
