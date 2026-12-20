// cli.ts: the `compute` command line, generated from spec.ts. Parsing follows trpc-cli's mapping of a schema to argv
// (github.com/mmkal/trpc-cli): each object field is a --kebab-case flag, booleans also take --no-<flag>, list fields repeat,
// object fields take JSON, and fields the spec lists in `args` are positional (the last may be a list). Help, `compute help
// all` and the command tables in docs/cli.md come from the same entries, so none of them can drift from what parses.
import { type Entry, type LegacySpec, type OpSpec, ENTRIES, NOTES, OPS, RUN_USAGE, resolve } from "./spec.ts";
import { type JsonSchema as JsonSchemaLike, validate, withDefaults } from "./schema.ts";

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const fields = (op: OpSpec) => (op.input.properties ?? {}) as Record<string, JsonSchemaLike>;
const isRequired = (op: OpSpec, k: string) => (op.input.required ?? []).includes(k);
const typeOf = (s: JsonSchemaLike) => (Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type);

export class UsageError extends Error {}

/** argv after the command words -> the operation's input object (not yet validated). */
export function parseInput(op: OpSpec, argv: string[]): Record<string, unknown> {
  const props = fields(op);
  const byFlag = new Map<string, string>(Object.keys(props).map((k) => [`--${kebab(k)}`, k]));
  for (const [flag, k] of Object.entries(op.flagAlias ?? {})) byFlag.set(flag, k);
  const input: Record<string, unknown> = {};
  const positional: string[] = [];
  const coerce = (k: string, raw: string, flag: string): unknown => {
    const s = props[k];
    const ty = typeOf(s);
    if (ty === "integer" || ty === "number") {
      const n = Number(raw);
      if (raw === "" || !Number.isFinite(n)) throw new UsageError(`${flag} takes a number, not "${raw}"`);
      return n;
    }
    if (ty === "object") {
      try {
        return JSON.parse(raw);
      } catch {
        throw new UsageError(`${flag} takes JSON, e.g. '{"remaining":10}'`);
      }
    }
    if (ty === "array") return [...((input[k] as unknown[]) ?? []), coerceItem(s.items ?? {}, raw, flag)];
    return raw;
  };
  const coerceItem = (s: JsonSchemaLike, raw: string, flag: string) => (typeOf(s) === "integer" || typeOf(s) === "number" ? Number(raw) : (void flag, raw));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-" || /^-\d/.test(a)) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    const negated = flag.startsWith("--no-") && byFlag.get(`--${flag.slice(5)}`);
    const k = byFlag.get(flag) ?? (negated || undefined);
    if (!k) throw new UsageError(`unknown flag ${flag}${byFlag.size ? ` (takes ${[...byFlag.keys()].join(", ")})` : ""}`);
    if (typeOf(props[k]) === "boolean") {
      if (negated) input[k] = false;
      else input[k] = inline === undefined ? true : !/^(false|0|no)$/i.test(inline);
      continue;
    }
    const raw = inline ?? argv[++i];
    if (raw === undefined) throw new UsageError(`${flag} needs a value`);
    input[k] = coerce(k, raw, flag);
  }
  const args = op.args ?? [];
  for (let j = 0; j < args.length && positional.length; j++) {
    const k = args[j];
    if (typeOf(props[k]) === "array") input[k] = [...((input[k] as unknown[]) ?? []), ...positional.splice(0).map((p) => coerceItem(props[k].items ?? {}, p, k))];
    else if (input[k] === undefined) input[k] = coerce(k, positional.shift()!, `<${k}>`);
  }
  if (positional.length) throw new UsageError(`unexpected ${positional.map((p) => JSON.stringify(p)).join(" ")}`);
  return input;
}

/** `compute routing set <cpu|gpu> <places...> [--json]` */
export function synopsis(op: OpSpec): string {
  const props = fields(op);
  const parts = ["compute", ...op.path];
  for (const k of op.args ?? []) {
    const s = props[k];
    const name = s.enum ? (s.enum as string[]).join("|") : k;
    const w = typeOf(s) === "array" ? `<${name}...>` : `<${name}>`;
    parts.push(isRequired(op, k) ? w : `[${w}]`);
  }
  for (const [k, s] of Object.entries(props)) {
    if ((op.args ?? []).includes(k)) continue;
    const flag = Object.entries(op.flagAlias ?? {}).find(([, v]) => v === k)?.[0] ?? `--${kebab(k)}`;
    const ty = typeOf(s);
    const w = ty === "boolean" ? (s.default === true ? `--no-${kebab(k)}` : flag) : `${flag} <${ty === "object" ? "json" : s.enum ? (s.enum as string[]).join("|") : ty === "integer" || ty === "number" ? "n" : kebab(k)}>`;
    parts.push(isRequired(op, k) ? w : `[${w}]`);
  }
  return parts.join(" ");
}

// Help-all columns, as the hand-written entries have them: the text starts at column 37, continuation lines at 38.
const COL = 37;
const MORE = " ".repeat(COL + 1);
const pad = (head: string, text: string) => (head.length < COL - 1 ? [`${head.padEnd(COL)}${text}`] : [head, `${MORE}${text}`]);

/** The help-all lines of one entry: `  compute ...` then continuation lines indented past column 3. */
export function entryLines(e: Entry): string[] {
  if (e.legacy) return e.usage.map((l) => `  ${l}`);
  const lines = pad(`  ${synopsis(e)}`, e.summary);
  for (const d of e.details ?? []) lines.push(`${MORE}${d}`);
  return lines;
}

const GROUP_ORDER = ["run", "inspect", "routing", "machines", "setup"] as const;

/** `compute help all`: every command, generated. */
export function fullUsage(): string {
  const lines = RUN_USAGE.map((l) => `  ${l}`);
  for (const g of GROUP_ORDER) for (const e of ENTRIES) if (e.group === g) lines.push(...entryLines(e));
  lines.push(
    "  compute priority [show | set <cpu|gpu> <keys...> | move <cpu|gpu> <key> <pos> | off|on <keys...> | reset] [--json]",
    "                                      The old name of compute routing; every form still works",
    "  compute mcp                       Serve every typed command as an MCP tool over stdio (claude mcp add compute -- compute mcp)",
    "  compute call <name> ['<json>']    Run one typed command with JSON input, print its JSON output (names: compute help api)",
  );
  return [...lines, ...NOTES].join("\n");
}

/** `compute help api`: the typed operations, as MCP tools and `compute call` names. */
export function apiUsage(): string {
  const w = Math.max(...OPS.map((o) => o.name.length)) + 2;
  return [
    "Typed commands: `compute call <name> '<json>'`, MCP tool <name> (`compute mcp`), and the CLI form shown.",
    ...OPS.map((o) => `  ${o.name.padEnd(w)}${o.runsOn.padEnd(6)}${synopsis(o)}`),
  ].join("\n");
}

/** One command's help: its synopsis, summary, details and every field. */
export function opHelp(op: OpSpec): string {
  const lines = [synopsis(op), "", op.summary, ...(op.details ?? [])];
  const props = fields(op);
  if (Object.keys(props).length) lines.push("");
  for (const [k, s] of Object.entries(props)) {
    const name = (op.args ?? []).includes(k) ? `<${k}>` : (Object.entries(op.flagAlias ?? {}).find(([, v]) => v === k)?.[0] ?? `--${kebab(k)}`);
    lines.push(`  ${name.padEnd(18)}${s.description ?? ""}${s.default !== undefined ? ` (default ${JSON.stringify(s.default)})` : ""}`);
  }
  lines.push("", `Runs on: ${op.runsOn === "hub" ? "the Fleet Hub (same answer from any machine)" : op.runsOn === "host" ? "the named host (over ssh)" : "this machine"}. MCP tool / compute call: ${op.name}`);
  return lines.join("\n");
}

// ---------- docs/cli.md ----------

const DOC_TITLES: Record<string, string> = { run: "Running jobs", inspect: "Inspection & costs", routing: "Routing order", machines: "Machines", setup: "Setup" };
export const DOC_START = "<!-- generated:commands (node tools/compute-api/docs.ts) -->";
export const DOC_END = "<!-- /generated:commands -->";

const cell = (s: string) => s.replace(/\|/g, "\\|");
function legacyRows(e: LegacySpec): [string, string][] {
  const rows: [string, string][] = [];
  for (const l of e.usage) {
    if (l.startsWith("compute ")) {
      const [cmd, ...rest] = l.split(/\s{3,}/);
      rows.push([cmd, rest.join(" ")]);
    } else if (rows.length) {
      const t = l.trim();
      const last = rows[rows.length - 1];
      if (!last[1] && /^\[|^--|^or /.test(t)) last[0] += ` ${t}`;
      else last[1] = `${last[1]} ${t}`.trim();
    }
  }
  return rows;
}

/** The generated part of docs/cli.md: one table per group, every command and (for typed ones) its MCP tool name. */
export function docsBlock(): string {
  const out = [DOC_START, ""];
  out.push("| Command | Description |", "|---|---|");
  for (const [c, d] of legacyRows({ usage: RUN_USAGE } as LegacySpec)) out.push(`| \`${cell(c)}\` | ${cell(d)} |`);
  for (const g of GROUP_ORDER) {
    const es = ENTRIES.filter((e) => e.group === g && !(e.legacy && !e.usage.length));
    if (!es.length) continue;
    out.push("", `### ${DOC_TITLES[g]}`, "", "| Command | Description | MCP tool |", "|---|---|---|");
    for (const e of es) {
      if (e.legacy) for (const [c, d] of legacyRows(e)) out.push(`| \`${cell(c)}\` | ${cell(d)} | |`);
      else out.push(`| \`${cell(synopsis(e))}\` | ${cell([e.summary, ...(e.details ?? [])].join(" "))} | \`${e.name}\` |`);
    }
  }
  out.push("", DOC_END);
  return out.join("\n");
}

/** docs/cli.md with its generated block replaced; throws when the markers are missing. */
export function renderDocs(current: string): string {
  const a = current.indexOf(DOC_START);
  const b = current.indexOf(DOC_END);
  if (a < 0 || b < a) throw new Error(`docs/cli.md lacks the ${DOC_START} ... ${DOC_END} markers`);
  return current.slice(0, a) + docsBlock() + current.slice(b + DOC_END.length);
}

// ---------- running ----------

export { resolve };

/** Validates an input against its operation, defaults filled; throws UsageError naming every problem. */
export function checkInput(op: OpSpec, input: Record<string, unknown>): Record<string, unknown> {
  const full = withDefaults(op.input, input);
  const errs = validate(op.input, full);
  if (errs.length) throw new UsageError(errs.join("; "));
  return full;
}

/** Runs a typed operation from argv (the words after its path). Returns the exit code. */
export async function runCli(op: OpSpec, argv: string[], words: string): Promise<number> {
  const options = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  if (options.includes("--help") || options.includes("-h")) {
    console.log(opHelp(op));
    return 0;
  }
  let input;
  try {
    input = checkInput(op, parseInput(op, argv));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`compute ${words}: ${e.message}\nUsage: ${synopsis(op)}`);
    if (op.name === "node.list") console.error("To run Node.js, use compute -- node <args...>.");
    return 2;
  }
  return invoke(op, input, { json: Boolean(input.json), words });
}

export async function invoke(op: OpSpec, input: Record<string, unknown>, { json, words }: { json: boolean; words: string }): Promise<number> {
  const { handlers, ApiError } = await import("./handlers.ts");
  const h = (handlers as Record<string, any>)[op.name];
  let out;
  try {
    out = await h.run(input, { say: (l: string) => process.stderr.write(`compute: ${l}\n`) });
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    console.error(`compute ${words}: ${e.message}`);
    return e.code;
  }
  if (json || !h.print) console.log(JSON.stringify(out, null, 2));
  else {
    const lines = await h.print(out, input);
    if (Array.isArray(lines)) for (const l of lines) console.log(l);
  }
  return h.exit ? h.exit(out) : 0;
}

/** `compute call <name> ['<json>' | -]`: JSON in, JSON out; the same door MCP uses, for scripts and ssh. */
export async function callCommand(argv: string[]): Promise<number> {
  const [name, raw] = argv;
  const op = OPS.find((o) => o.name === name);
  if (!op) {
    console.error(`compute call: no operation "${name ?? ""}" (compute help api lists them)`);
    return 2;
  }
  let input: Record<string, unknown>;
  try {
    const text = raw === "-" ? await new Response(process.stdin as unknown as ReadableStream).text() : (raw ?? "{}");
    input = checkInput(op, JSON.parse(text));
  } catch (e) {
    console.error(`compute call ${name}: ${(e as Error).message}`);
    return 2;
  }
  return invoke(op, input, { json: true, words: `call ${name}` });
}
