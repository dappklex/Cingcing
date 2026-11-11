// A deterministic plain-text fallback: no summarization, publication, or model calls.
const MAX_INPUT = 200000;
function emphasis(text) {
  for (let n = 0; n < 4; n++) {
    const next = text
      .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, "$2")
      .replace(
        /(?<![\p{L}\p{N}])([*_])(?=\S)([^*_\n]*?\S)\1(?![\p{L}\p{N}])/gu,
        "$2",
      );
    if (next === text) break;
    text = next;
  }
  return text;
}
function inline(text, depth = 0) {
  if (depth > 8) return text;
  const out = [];
  let plain = "",
    noMoreLinks = false;
  const flush = () => {
    out.push(emphasis(plain));
    plain = "";
  };
  for (let i = 0; i < text.length; ) {
    // Bare URLs are data: emphasis markers may be meaningful path/query bytes.
    if (text.startsWith("https://", i) || text.startsWith("http://", i)) {
      flush();
      const url = /^[^\s<>]+/.exec(text.slice(i))[0];
      out.push(url);
      i += url.length;
      continue;
    }
    if (text[i] === "\\" && /[\\`*_{}\[\]()#+.!|>~-]/.test(text[i + 1] ?? "")) {
      flush();
      out.push(text[i + 1]);
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let end = i;
      while (text[end] === "`") end++;
      const marker = text.slice(i, end),
        close = text.indexOf(marker, end);
      if (close !== -1 && text[close + marker.length] !== "`") {
        flush();
        out.push(text.slice(end, close));
        i = close + marker.length;
        continue;
      }
      plain += marker;
      i = end;
      continue;
    }
    const image = text[i] === "!" && text[i + 1] === "[";
    const start = image ? i + 1 : i;
    if (!noMoreLinks && text[start] === "[") {
      const labelEnd = text.indexOf("](", start + 1);
      // Leave ambiguous nested labels visible instead of eating literal brackets.
      if (labelEnd !== -1 && !text.slice(start + 1, labelEnd).includes("[")) {
        let pos = labelEnd + 2,
          level = 1;
        for (; pos < text.length; pos++) {
          if (text[pos] === "\\") {
            pos++;
            continue;
          }
          if (text[pos] === "(") level++;
          if (text[pos] === ")" && !--level) break;
        }
        if (level === 0) {
          flush();
          const label = inline(text.slice(start + 1, labelEnd), depth + 1);
          const url = text.slice(labelEnd + 2, pos);
          out.push(label === url ? url : `${label} (${url})`);
          i = pos + 1;
          continue;
        }
        noMoreLinks = true;
      } else noMoreLinks = true;
    }
    if (text[i] === "<" && /^https?:\/\//.test(text.slice(i + 1))) {
      const end = text.indexOf(">", i + 1);
      if (end !== -1) {
        flush();
        out.push(text.slice(i + 1, end));
        i = end + 1;
        continue;
      }
    }
    plain += text[i++];
  }
  flush();
  return out.join("");
}
function cells(line) {
  let value = line.trim();
  if (!value.includes("|")) return null;
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
  const result = [];
  let cell = "",
    code = "";
  for (let i = 0; i < value.length; ) {
    if (value[i] === "\\" && i + 1 < value.length) {
      cell += value.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (value[i] === "`") {
      let end = i;
      while (value[end] === "`") end++;
      const marker = value.slice(i, end);
      code = code === marker ? "" : code || marker;
      cell += marker;
      i = end;
      continue;
    }
    if (value[i] === "|" && !code) {
      result.push(cell.trim());
      cell = "";
      i++;
    } else cell += value[i++];
  }
  result.push(cell.trim());
  return result.length >= 2 && result.length <= 20 && !code ? result : null;
}
function tableAt(lines, i) {
  const header = cells(lines[i] ?? ""),
    separator = cells(lines[i + 1] ?? "");
  return header &&
    separator &&
    header.length === separator.length &&
    separator.every((c) => /^:?-{3,}:?$/.test(c))
    ? header
    : null;
}
export function formatChatText(text) {
  if (typeof text !== "string")
    throw new TypeError("Chat text must be a string");
  if (text.length > MAX_INPUT) return text;
  const lines = text.split(/\r?\n/),
    out = [];
  let outputSize = 0;
  const emit = (rows) => {
    for (const row of rows) {
      outputSize += row.length + 1;
      out.push(row);
    }
  };
  for (let i = 0; i < lines.length; i++) {
    if (/^(?: {4}|\t)/.test(lines[i])) {
      emit([lines[i]]);
      continue;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (fence) {
      const endPattern = new RegExp(
        `^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`,
      );
      let end = i + 1;
      while (end < lines.length && !endPattern.test(lines[end])) end++;
      if (end < lines.length) {
        emit(lines.slice(i + 1, end));
        i = end;
        continue;
      }
      emit(lines.slice(i));
      break;
    }
    const header = tableAt(lines, i);
    if (header) {
      let end = i + 2;
      const rows = [];
      while (end < lines.length) {
        const row = cells(lines[end]);
        if (!row || row.length !== header.length) break;
        rows.push(row);
        end++;
      }
      // A bare header/separator is retained if there is no valid data row.
      if (rows.length) {
        const labels = header.map((h) => inline(h));
        const estimate =
          outputSize +
          rows.length * labels.reduce((sum, h) => sum + h.length + 2, 0) +
          rows.reduce(
            (sum, row) => sum + row.reduce((n, c) => n + c.length, 0),
            0,
          );
        if (estimate > MAX_INPUT * 4) return text;
        for (const [index, row] of rows.entries()) {
          if (index) emit([""]);
          emit(row.map((cell, n) => `${labels[n]}：${inline(cell)}`));
        }
        i = end - 1;
        continue;
      }
    }
    const line = lines[i].replace(
      /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/,
      "$1",
    );
    emit([inline(line)]);
    if (outputSize > MAX_INPUT * 4) return text;
  }
  const formatted = out.join("\n");
  return formatted === lines.join("\n") ? text : formatted;
}

// A presentation hint only. It never authorizes creating or publishing a report.
export function isReportMarkdown(text) {
  if (typeof text !== "string" || text.length > MAX_INPUT) return false;
  const lines = text.split(/\r?\n/);
  return (
    lines.some((_, i) => tableAt(lines, i)) ||
    (text.length > 2000 &&
      lines.some((line) => /^ {0,3}#{1,6}[ \t]+\S/.test(line)))
  );
}
