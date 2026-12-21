// The failing tests in a JUnit report (bun test --reporter=junit, node --test --test-reporter=junit), each as its
// "file > suite > name" and why it failed: the failure's message on one line and the test file line it threw at.
// check.mjs lists them under its FAILED summary: the door keeps only an after-land run's last 80 lines. Its Bun stage
// failed four times on 2026-12-21 with no test name left in that tail; once names were kept, the stall perf test's
// failures were taken for a false --stall fire for a day, when every one was `expect(r.io).toBeGreaterThan(3e6)`.
import { readFileSync } from "node:fs";

const unescape = (s) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const attr = (attrs, name) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? unescape(m[1]) : "";
};
const escapeRe = (s) => s.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
/** The longest one-line reason kept per test: enough for an expectation and its received value. */
const WHY_MAX = 240;

/** Every failed testcase in `xml` (a JUnit report's text): { name: "file > suite > name", why: "<message> (at <file>:<line>)" }. */
export function junitFailures(xml) {
  const out = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const [, attrs, body = ""] = m;
    const failure = /<(?:failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/.exec(body);
    if (!failure && !/\bfailure="/.test(attrs)) continue;
    const file = attr(attrs, "file");
    const message = (failure ? attr(failure[1], "message") : "") || attr(attrs, "failure") || (failure ? attr(failure[1], "type") : "");
    const oneLine = message.replace(/\s+/g, " ").trim();
    // Where it threw in the test file itself: bun's stack names it relative ("a.test.ts:57:18"), node's as a file:// URL.
    const base = file.split(/[\\/]/).pop();
    const stack = unescape(failure?.[2] ?? "");
    const at = base ? new RegExp(`(?:^|[\\\\/(\\s])${escapeRe(base)}:(\\d+)`).exec(stack)?.[1] : null;
    const why = [oneLine.length > WHY_MAX ? `${oneLine.slice(0, WHY_MAX - 3)}...` : oneLine, at && `(at ${base}:${at})`].filter(Boolean).join(" ");
    out.push({ name: [file, attr(attrs, "classname"), attr(attrs, "name")].filter(Boolean).join(" > "), why });
  }
  return out;
}

/** junitFailures of a report file; [] when the run wrote none (it crashed before reporting, or passed nothing). */
export function junitFailuresIn(file) {
  try {
    return junitFailures(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}
