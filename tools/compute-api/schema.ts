// schema.ts: JSON Schema builders that carry their TypeScript type, so one definition is both the runtime contract (MCP's
// inputSchema/outputSchema, CLI flag parsing, input validation) and the compile-time type of a handler's input and output.
// The pattern is TypeBox's (github.com/sinclairzx81/typebox: `Type.Object({...})` is a plain JSON Schema object, `Static<T>`
// its type); this is the subset compute needs, with no runtime dependency, because `compute` runs from a bare copy of
// tools/ on every machine. Erasable TypeScript only: Node strips the types and imports this file directly.

/** A JSON Schema object whose TypeScript type is T. `__t` exists only in the type system; no runtime object carries it. */
export type Schema<T = unknown> = JsonSchema & { readonly __t?: T };
export type Static<S> = S extends Schema<infer T> ? T : never;

export interface JsonSchema {
  type?: "string" | "number" | "integer" | "boolean" | "object" | "array" | "null" | Array<"string" | "number" | "integer" | "boolean" | "object" | "array" | "null">;
  description?: string;
  enum?: readonly unknown[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  minItems?: number;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  default?: unknown;
  examples?: unknown[];
}

/** Marks an object property optional. A symbol key: JSON.stringify and MCP clients never see it. */
const OPTIONAL = Symbol.for("compute-api.optional");
type Optional<T> = Schema<T> & { readonly [OPTIONAL]: true };
type Opts = { description?: string; default?: unknown; examples?: unknown[] };

type Props = Record<string, Schema<any>>;
type OptionalKeys<P extends Props> = { [K in keyof P]: P[K] extends Optional<any> ? K : never }[keyof P];
type RequiredKeys<P extends Props> = Exclude<keyof P, OptionalKeys<P>>;
type Flatten<T> = { [K in keyof T]: T[K] } & {};
export type ObjectOf<P extends Props> = Flatten<{ [K in RequiredKeys<P>]: Static<P[K]> } & { [K in OptionalKeys<P>]?: Static<P[K]> }>;

const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export const t = {
  string: (o: Opts & { pattern?: string; minLength?: number } = {}): Schema<string> => clean({ type: "string" as const, ...o }),
  number: (o: Opts & { minimum?: number; maximum?: number } = {}): Schema<number> => clean({ type: "number" as const, ...o }),
  integer: (o: Opts & { minimum?: number; maximum?: number } = {}): Schema<number> => clean({ type: "integer" as const, ...o }),
  boolean: (o: Opts = {}): Schema<boolean> => clean({ type: "boolean" as const, ...o }),
  /** One of these strings. */
  enum: <const V extends readonly string[]>(values: V, o: Opts = {}): Schema<V[number]> => clean({ type: "string" as const, enum: values, ...o }),
  array: <I>(items: Schema<I>, o: Opts & { minItems?: number } = {}): Schema<I[]> => clean({ type: "array" as const, items, ...o }),
  object: <P extends Props>(properties: P, o: Opts & { additionalProperties?: boolean } = {}): Schema<ObjectOf<P>> => {
    const required = Object.keys(properties).filter((k) => !(properties[k] as Partial<Optional<unknown>>)[OPTIONAL]);
    return clean({ type: "object" as const, properties, required: required.length ? required : undefined, additionalProperties: o.additionalProperties ?? false, description: o.description, default: o.default, examples: o.examples });
  },
  /** A string-keyed map of one value type. */
  record: <V>(value: Schema<V>, o: Opts = {}): Schema<Record<string, V>> => clean({ type: "object" as const, additionalProperties: value, ...o }),
  /** Any JSON value; used for payloads the hub or a probe owns (their own types say what is inside). */
  unknown: (o: Opts = {}): Schema<unknown> => clean({ ...o }),
  nullable: <T>(s: Schema<T>): Schema<T | null> => ({ ...s, type: [s.type as "string", "null"] }) as Schema<T | null>,
  optional: <T>(s: Schema<T>): Optional<T> => Object.assign({ ...s }, { [OPTIONAL]: true as const }) as Optional<T>,
};

/** Every way `value` breaks `schema`, as "path: what is wrong" lines; empty when it fits. */
export function validate(schema: JsonSchema, value: unknown, at = "input"): string[] {
  const errs: string[] = [];
  const types = schema.type === undefined ? null : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types) {
    const ok = types.some((ty) =>
      ty === "null" ? value === null
      : ty === "array" ? Array.isArray(value)
      : ty === "object" ? typeof value === "object" && value !== null && !Array.isArray(value)
      : ty === "integer" ? Number.isInteger(value)
      : ty === "number" ? typeof value === "number" && Number.isFinite(value)
      : typeof value === ty);
    if (!ok) return [`${at}: expected ${types.join(" or ")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`];
  }
  if (value === null) return errs;
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${at}: must be one of ${schema.enum.join(", ")}, not ${JSON.stringify(value)}`);
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${at}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
    if (schema.minLength !== undefined && value.length < schema.minLength) errs.push(`${at}: must not be empty`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${at}: must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${at}: must be at most ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${at}: needs at least ${schema.minItems} item(s)`);
    if (schema.items) value.forEach((v, i) => errs.push(...validate(schema.items!, v, `${at}[${i}]`)));
  }
  if (typeof value === "object" && !Array.isArray(value) && (schema.properties || schema.additionalProperties !== undefined)) {
    const obj = value as Record<string, unknown>;
    for (const k of schema.required ?? []) if (obj[k] === undefined) errs.push(`${at}.${k}: required`);
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      const p = schema.properties?.[k];
      if (p) errs.push(...validate(p, v, `${at}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${at}.${k}: unknown field (known: ${Object.keys(schema.properties ?? {}).join(", ") || "none"})`);
      else if (typeof schema.additionalProperties === "object") errs.push(...validate(schema.additionalProperties, v, `${at}.${k}`));
    }
  }
  return errs;
}

/** Fills declared defaults into a top-level object input (the CLI and MCP both call this before validating). */
export function withDefaults<T>(schema: JsonSchema, input: T): T {
  if (!schema.properties || typeof input !== "object" || input === null) return input;
  const out = { ...(input as Record<string, unknown>) };
  for (const [k, p] of Object.entries(schema.properties)) if (out[k] === undefined && p.default !== undefined) out[k] = structuredClone(p.default);
  return out as T;
}

/** Compile-time proof that two types are the same; `const _: Same<A, B> = true` fails to compile when they drift. */
export type Same<A, B> = (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2) ? true : false;
