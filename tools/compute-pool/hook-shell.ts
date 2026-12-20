import type { Quote } from "../command-guards.ts";

type Statement = { start: number; end: number; next: string; pipes: number[]; redirect: number; opaque: boolean };

/** Offsets into the original shell line. Quoted text, substitutions and heredoc data never supply separators. */
export function statements(line: string, dialect: Quote): Statement[] {
  const result: Statement[] = [];
  let start = 0, redirect = -1, quote = "", opaque = false;
  const nest: { close: string; quote: string }[] = [];
  const heredocs: { marker: string; tabs: boolean }[] = [];
  let pipes: number[] = [];
  const emit = (end: number, next: string, resume = end + next.length) => {
    result.push({ start, end, next, pipes, redirect, opaque });
    start = resume;
    pipes = [];
    redirect = -1;
    opaque = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i], next = line[i + 1];
    if (c === "'" && quote === "'") {
      if (dialect === "pwsh" && next === "'") i++;
      else quote = "";
      continue;
    }
    if (quote === "'") continue;
    if (dialect === "pwsh" ? c === "`" : c === "\\" && (!quote || /["$`\\\n]/.test(next ?? ""))) { i++; continue; }
    if (c === "`" || c === "$" && next === "(" || !quote && /[({]/.test(c)) {
      const parent = nest.at(-1);
      if (c === "`" && parent?.close === c && !quote) quote = nest.pop()!.quote;
      else {
        nest.push({ close: c === "`" ? c : c === "{" ? "}" : ")", quote });
        quote = "";
        if (c === "$") i++;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      if (!quote) quote = c;
      else if (c === quote) quote = "";
      continue;
    }
    if (quote) continue;
    if (nest.length) {
      if (c === nest.at(-1)!.close) quote = nest.pop()!.quote;
      continue;
    }
    if (c === "#" && (i === start || /[\s;]/.test(line[i - 1]))) {
      const end = line.indexOf("\n", i);
      if (!heredocs.length) {
        emit(i, "\n", end < 0 ? line.length : end + 1);
        if (end < 0) break;
      }
      i = (end < 0 ? line.length : end) - (heredocs.length ? 1 : 0);
      continue;
    }
    if (dialect === "posix" && c === "<" && next === "<") {
      opaque = true;
      if (line[i + 2] === "<") { i += 2; continue; }
      const delimiter = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/.exec(line.slice(i));
      if (!delimiter) return result;
      heredocs.push({ marker: delimiter[2] ?? delimiter[3] ?? delimiter[4], tabs: delimiter[1] === "-" });
      i += delimiter[0].length - 1;
      continue;
    }
    if (heredocs.length) {
      if (c !== "\n") continue;
      for (const doc of heredocs.splice(0)) {
        let found = false;
        while (i < line.length) {
          const from = i + 1;
          const end = line.indexOf("\n", from);
          i = end < 0 ? line.length : end;
          const text = line.slice(from, i).replace(/\r$/, "");
          if ((doc.tabs ? text.replace(/^\t+/, "") : text) === doc.marker) { found = true; break; }
        }
        if (!found) return result;
      }
      emit(i, "\n");
      continue;
    }
    if ((c === ">" || c === "<") && redirect < 0 && !pipes.length) {
      // Retain an attached file descriptor, but not digits within an adjacent word.
      const fd = /(?:^|\s)(\d+|&)$/.exec(line.slice(start, i))?.[1];
      redirect = i - (fd?.length ?? 0);
    }
    if (c === "&" && (/[<>]/.test(line[i - 1] ?? "") || next === ">")) continue;
    if (c === "|" && next !== "|") { pipes.push(i); if (next === "&") i++; continue; }
    if (c === "\n" && /\|\s*$/.test(line.slice(start, i))) continue;
    if (c === ";" || c === "\n" || (c === "|" || c === "&") && next === c) {
      const op = c === "|" || c === "&" ? c + c : c;
      emit(i, op);
      i += op.length - 1;
    } else if (c === "&" && dialect === "posix" && line.slice(start, i).trim()) {
      emit(i, c);
    }
  }
  if (!quote && !nest.length && !heredocs.length && start < line.length) emit(line.length, "");
  return result;
}
