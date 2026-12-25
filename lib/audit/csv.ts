// The audit CSV export's cells (NavWebMcp 3.13.1, security P10).

/** 3.13.1 (security P10): every cell quoted, and no formula can start
 *  anywhere a spreadsheet might begin a cell: at the start (after any
 *  whitespace or control characters) or after a comma, semicolon, tab or line
 *  break, whichever separator the file is opened with. */
export function csvCell(v: unknown): string {
  if (v === undefined || v === null) return '""';
  const s = String(v)
    .replace(/^([\s\u0000-\u001f]*)([=+\-@\t\r])/, "$1'$2")
    .replace(/([,;\t\r\n])([\s\u0000-\u001f]*)([=+\-@])/g, "$1$2'$3");
  return `"${s.replace(/"/g, '""')}"`;
}
