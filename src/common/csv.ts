// Spreadsheet software may treat user-entered text as a formula even in
// quoted cells. Apply only to text, preserving signed numbers as numbers.
export function csvText(value: string) {
  return /^(?:[\t\r\n]|\s*[=+@\-＝＋＠－])/u.test(value) ? "'" + value : value;
}
