// The owner's own leak patterns, kept off GitHub ({ rules: [{ id, source, flags, kind }] }): compute's
// ~/.compute-fleet/privacy-rules.json (IPs, host ids, usernames) and public-leak's ~/.config/public-leak/rules.json (box
// names, ssh aliases, the PC's name). The same two files the door reads, so a machine name the door would stop is
// stopped here first. COMPUTE_PRIVACY_RULES (a path list) replaces both. Rules marked "kind": "personal" never block.
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function localRuleFiles(env = process.env) {
  if (env.COMPUTE_PRIVACY_RULES) return env.COMPUTE_PRIVACY_RULES.split(path.delimiter).filter(Boolean);
  return [path.join(os.homedir(), ".compute-fleet", "privacy-rules.json"), path.join(os.homedir(), ".config", "public-leak", "rules.json")];
}

/** The machine rules (every kind but "personal") from the files that exist, as { id, re }. */
export function localRules(files = localRuleFiles()) {
  return files
    .filter((f) => existsSync(f))
    .flatMap((f) => JSON.parse(readFileSync(f, "utf8")).rules ?? [])
    .filter(({ kind }) => kind !== "personal")
    .map(({ id, source, flags }) => ({ id, re: new RegExp(source, (flags ?? "").replace("g", "")) }));
}
