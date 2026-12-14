import type { ChatResponse, ToolDef } from "../providers/index.js";
import { parseArgs } from "../providers/index.js";

/**
 * A small JSON Schema check for tool-call arguments: the subset tool definitions use in practice
 * (type, properties, required, additionalProperties, enum, const, items, anyOf / oneOf / allOf, nullable).
 * Keywords it doesn't know (formats, lengths, $ref...) are ignored, so it can miss a problem but never
 * flags valid arguments as invalid because of an unsupported keyword.
 */
export function schemaErrors(value: unknown, schema: unknown, path = "$"): string[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  const s = schema as Record<string, any>;
  const errors: string[] = [];

  if (value === null && s.nullable === true) return [];
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => sameJson(e, value))) errors.push(`${path}: ${show(value)} is not one of ${s.enum.map(show).join(", ")}`);
  if ("const" in s && !sameJson(s.const, value)) errors.push(`${path}: must be ${show(s.const)}`);

  const types: string[] | undefined = typeof s.type === "string" ? [s.type] : Array.isArray(s.type) ? s.type : undefined;
  if (types && !types.some((t) => isType(value, t))) {
    errors.push(`${path}: expected ${types.join(" or ")}, got ${typeOf(value)}`);
    return errors; // the rest assumes the right type
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props: Record<string, unknown> = s.properties && typeof s.properties === "object" ? s.properties : {};
    if (Array.isArray(s.required)) for (const k of s.required) if (!(k in obj)) errors.push(`${path}: missing required "${k}"`);
    for (const [k, v] of Object.entries(obj)) {
      if (k in props) errors.push(...schemaErrors(v, props[k], `${path}.${k}`));
      else if (s.additionalProperties === false) errors.push(`${path}: unknown field "${k}"`);
      else if (s.additionalProperties && typeof s.additionalProperties === "object") errors.push(...schemaErrors(v, s.additionalProperties, `${path}.${k}`));
    }
  }
  if (Array.isArray(value) && s.items && typeof s.items === "object" && !Array.isArray(s.items)) value.forEach((v, i) => errors.push(...schemaErrors(v, s.items, `${path}[${i}]`)));

  for (const key of ["anyOf", "oneOf"] as const)
    if (Array.isArray(s[key]) && s[key].length && !s[key].some((sub: unknown) => schemaErrors(value, sub, path).length === 0)) errors.push(`${path}: matches none of the allowed shapes (${key})`);
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) errors.push(...schemaErrors(value, sub, path));
  return errors;
}

/** Problems with one response's tool calls against the request's tool definitions; empty when every call is valid. */
export function toolCallErrors(r: ChatResponse, tools: ToolDef[] | undefined): string[] {
  const byName = new Map((tools ?? []).map((t) => [t.function.name, t]));
  const errors: string[] = [];
  for (const c of r.toolCalls) {
    const def = byName.get(c.name);
    if (!def) {
      errors.push(`${c.name}: not one of the tools offered`);
      continue;
    }
    const args = parseArgs(c.arguments);
    if (args === undefined) {
      errors.push(`${c.name}: arguments are not a JSON object`);
      continue;
    }
    errors.push(...schemaErrors(args, def.function.parameters).map((e) => `${c.name}: ${e.startsWith("$: ") ? e.slice(3) : e.replace(/^\$\./, "")}`));
  }
  return errors;
}

function isType(v: unknown, t: string): boolean {
  switch (t) {
    case "string":
      return typeof v === "string";
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    case "boolean":
      return typeof v === "boolean";
    case "null":
      return v === null;
    case "array":
      return Array.isArray(v);
    case "object":
      return !!v && typeof v === "object" && !Array.isArray(v);
    default:
      return true; // unknown type name: don't guess
  }
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function show(v: unknown): string {
  const s = JSON.stringify(v);
  return s && s.length > 40 ? s.slice(0, 37) + "..." : String(s);
}
