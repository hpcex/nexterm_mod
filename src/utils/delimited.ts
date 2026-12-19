/** CSV / TSV shared by file previews and clipboard paste. Previews can display a
 * partial result. An edit must reject the entire input on overflow or bad quotes. */
export function parseDelimited(text: string, sep: string, maxRows = Infinity, maxCols = Infinity) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  let malformed = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const c = text[i++];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
      continue;
    }
    if (c === sep || c === "\r" || c === "\n") {
      row.push(field);
      field = "";
      closed = false;
      if (c === sep) {
        if (row.length >= maxCols) return { rows, truncated: true, malformed };
      } else {
        if (c === "\r" && text[i] === "\n") i++;
        rows.push(row);
        row = [];
        if (rows.length >= maxRows) return { rows, truncated: i < text.length, malformed };
      }
    } else if (c === '"' && field === "" && !closed) {
      quoted = true;
    } else {
      if (closed) malformed = true;
      field += c;
    }
  }
  // A trailing record separator ends the last row. A trailing tab or "" is an empty field.
  if (field !== "" || row.length || closed) {
    row.push(field);
    rows.push(row);
  }
  return { rows, truncated: false, malformed: malformed || quoted };
}
