// docs.ts: writes the generated command tables into docs/cli.md (`node tools/compute-api/docs.ts`), or with --check exits 1
// when the file differs from what spec.ts generates (scripts/check.mjs runs that, so help and docs cannot drift).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { renderDocs } from "./cli.ts";

const file = path.join(import.meta.dirname, "..", "..", "docs", "cli.md");
const now = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const want = renderDocs(now);
if (process.argv.includes("--check")) {
  if (want !== now) {
    console.error("docs/cli.md differs from tools/compute-api/spec.ts; run: node tools/compute-api/docs.ts");
    process.exit(1);
  }
  console.log("docs/cli.md matches the command spec");
} else if (want !== now) {
  writeFileSync(file, want);
  console.log("docs/cli.md: command tables regenerated");
} else console.log("docs/cli.md already current");
