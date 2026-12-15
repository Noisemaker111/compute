// mcp.ts: `compute mcp`, every typed operation in spec.ts served as an MCP tool over stdio (newline-delimited JSON-RPC 2.0,
// MCP spec 2025-06-18: initialize, tools/list, tools/call, ping). Each tool's inputSchema and outputSchema are the
// operation's own schemas, and a result carries structuredContent (the typed output) plus the same JSON as text.
// stdout belongs to the protocol: while serving, console.log goes to stderr so a handler's stray line cannot corrupt it.
import { createInterface } from "node:readline";
import { type OpSpec, OPS } from "./spec.ts";
import { validate, withDefaults } from "./schema.ts";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** The tool list: the CLI-only `json` switch is not part of a tool's input. */
export function toolList() {
  return OPS.map((op: OpSpec) => {
    const { json: _json, ...properties } = (op.input.properties ?? {}) as Record<string, unknown>;
    const required = (op.input.required ?? []).filter((k) => k !== "json");
    return {
      name: op.name,
      title: `compute ${op.path.join(" ")}`,
      description: [op.summary, ...(op.details ?? [])].join(" ") + (op.runsOn === "hub" ? " (Fleet Hub record)" : op.runsOn === "host" ? " (runs on the named host)" : ""),
      inputSchema: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false },
      outputSchema: op.output,
      annotations: { readOnlyHint: !op.mutates, destructiveHint: Boolean(op.mutates) && /remove|reset/.test(op.name), openWorldHint: op.runsOn !== "here" },
    };
  });
}

type Msg = { jsonrpc: "2.0"; id?: number | string | null; method?: string; params?: any };

/** One request -> its response (null for a notification). Exported for tests. */
export async function handle(msg: Msg): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (msg.id === undefined) return null; // notifications (initialized, cancelled) need no answer
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "compute", version: "1" },
        instructions: "The compute pool: routing order, machines and their allowances, credits, status, where a job would go and why.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: toolList() });
    case "tools/call": {
      const op = OPS.find((o) => o.name === msg.params?.name) as OpSpec | undefined;
      if (!op) return fail(-32602, `Unknown tool: ${msg.params?.name}`);
      const input = withDefaults(op.input, { ...(msg.params?.arguments ?? {}) });
      const errs = validate(op.input, input);
      if (errs.length) return reply({ isError: true, content: [{ type: "text", text: errs.join("; ") }] });
      const { handlers } = await import("./handlers.ts");
      try {
        const out = await (handlers as Record<string, any>)[op.name].run(input, { say: (l: string) => process.stderr.write(`compute: ${l}\n`) });
        return reply({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out });
      } catch (e) {
        return reply({ isError: true, content: [{ type: "text", text: (e as Error).message }] });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

/** Serves stdin -> stdout until stdin closes. */
export async function serve(): Promise<number> {
  const write = process.stdout.write.bind(process.stdout);
  console.log = (...a: unknown[]) => console.error(...a);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: Msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      continue;
    }
    // Calls run side by side; each answers when it is done (ids pair them up).
    const p = handle(msg).then(
      (r) => void (r && write(`${JSON.stringify(r)}\n`)),
      (e) => void write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message: String(e?.message ?? e) } })}\n`),
    );
    pending.add(p);
    void p.finally(() => pending.delete(p));
  }
  await Promise.all(pending);
  return 0;
}
