// The failing tests in a JUnit report (bun test --reporter=junit, node --test --test-reporter=junit), as
// "file > suite > name" lines. check.mjs lists them under its FAILED summary: the door keeps only an after-land run's
// last 80 lines, and its Bun stage failed four times on 2026-12-21 with no test name left in that tail.
import { readFileSync } from "node:fs";

const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const attr = (attrs, name) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? unescape(m[1]) : "";
};

/** Every failed testcase in `xml` (a JUnit report's text). */
export function junitFailures(xml) {
  const out = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const [, attrs, body = ""] = m;
    if (!/<(?:failure|error)\b/.test(body) && !/\bfailure="/.test(attrs)) continue;
    out.push([attr(attrs, "file"), attr(attrs, "classname"), attr(attrs, "name")].filter(Boolean).join(" > "));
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
