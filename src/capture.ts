import type { Message, MessageToolCall, ToolDef } from "./providers/index.js";

/**
 * A Sample is one replayable request. `reference` is the output that was logged
 * in production (optional; the noise floor comes from re-running the baseline).
 */
export interface Sample {
  id: string;
  messages: Message[];
  tools?: ToolDef[];
  temperature?: number;
  max_tokens?: number;
  json?: boolean;
  /** OpenAI reasoning effort the app sends ("none", "low"...), from reasoning_effort or the Responses API's reasoning.effort. */
  reasoning_effort?: string;
  reference?: string;
  /** Per-sample assertions. Patterns are regexes, case-insensitive by default; write "/pattern/flags" to set flags (e.g. "/Total/" is case-sensitive). */
  expect?: Expect;
}

export interface Expect {
  /** Patterns the output must match. */
  match?: string[];
  /** Patterns the output must not match. */
  notMatch?: string[];
  /** Output must be valid JSON (```json fences allowed). */
  json?: boolean;
  /** Output must contain a JSON object or array somewhere. */
  containsJson?: boolean;
}

/** Accepted line shapes:
 *  1. OpenAI-style log:   { request: { messages, tools?, temperature?, response_format? }, response: { choices: [{ message }] } }
 *     Responses API log:  { request: { input, instructions?, tools?, max_output_tokens?, reasoning? }, response: { output: [...] } }
 *  2. Bare request body:  { messages: [...], tools?, ... , output? }
 *  3. Langfuse-style:     { input: [...messages] | "prompt", output: "..." | { content } }
 *     (messages may be OpenAI-shaped, with tool_calls / role "tool", or Anthropic-shaped, with tool_use / tool_result blocks)
 *  4. Simple prompt:      { prompt: "...", system?: "...", output?: "..." }
 */
export function toSample(obj: any, n: number): Sample | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const req = obj.request ?? obj.body ?? obj;
  let messages: Message[] | undefined;
  const responsesApi = req !== obj && req.input !== undefined && !Array.isArray(req.messages);
  if (Array.isArray(req.messages)) messages = req.messages;
  else if (responsesApi) messages = responsesInput(req);
  else if (Array.isArray(obj.input)) messages = obj.input;
  else if (typeof obj.input === "string") messages = [{ role: "user", content: obj.input }];
  else if (obj.input && Array.isArray(obj.input.messages)) messages = obj.input.messages;
  else if (typeof obj.prompt === "string") messages = [...(obj.system ? [{ role: "system" as const, content: obj.system }] : []), { role: "user", content: obj.prompt }];
  if (!messages?.length) return undefined;

  const norm = normaliseMessages(messages);
  if (!norm.length) return undefined;

  const respMsg = obj.response?.choices?.[0]?.message;
  const respOut = Array.isArray(obj.response?.output) ? responsesOutputText(obj.response.output) : typeof obj.response?.output_text === "string" ? obj.response.output_text : undefined;
  const reference = respMsg ? contentToText(respMsg.content) : respOut !== undefined ? respOut : typeof obj.output === "string" ? obj.output : obj.output?.content !== undefined ? contentToText(obj.output.content) : undefined;

  const s: Sample = { id: String(obj.id ?? `s${n}`), messages: norm };
  if (Array.isArray(req.tools) && req.tools.length) {
    // Responses API tools are flat ({ type, name, parameters }); samples use the Chat Completions shape.
    const tools = req.tools
      .map((t: any) => (t?.function ? t : t?.type === "function" && t.name ? { type: "function", function: { name: t.name, ...(t.description ? { description: t.description } : {}), ...(t.parameters ? { parameters: t.parameters } : {}) } } : undefined))
      .filter(Boolean);
    if (tools.length) s.tools = tools;
  }
  if (typeof req.temperature === "number") s.temperature = req.temperature;
  const mt = req.max_tokens ?? req.max_completion_tokens ?? req.max_output_tokens;
  if (typeof mt === "number") s.max_tokens = mt;
  const effort = req.reasoning_effort ?? req.reasoning?.effort;
  if (typeof effort === "string") s.reasoning_effort = effort;
  const fmt = req.response_format?.type ?? req.text?.format?.type;
  if (fmt === "json_object" || fmt === "json_schema") s.json = true;
  if (reference) s.reference = reference;
  if (obj.expect) s.expect = obj.expect;
  return s;
}

/**
 * Logged messages as samples' canonical (Chat Completions) shape. Keeps the tool history: an assistant turn's
 * tool_calls and the tool results that answer them, so a replayed conversation still pairs each result with its call.
 * Anthropic-shaped content blocks (tool_use / tool_result), as found in some observability exports, are converted.
 */
function normaliseMessages(raw: any[]): Message[] {
  const out: Message[] = [];
  for (const m of raw) {
    if (!m || typeof m.role !== "string") continue;
    const blocks: any[] = Array.isArray(m.content) ? m.content : [];
    if (blocks.some((b) => b?.type === "tool_use" || b?.type === "tool_result")) {
      if (m.role === "assistant") {
        const calls = blocks.filter((b) => b?.type === "tool_use").map((b) => toolCall(b.id, b.name, b.input));
        out.push({ role: "assistant", content: contentToText(blocks.filter((b) => b?.type !== "tool_use")), tool_calls: calls });
      } else {
        for (const b of blocks.filter((x) => x?.type === "tool_result")) out.push({ role: "tool", content: contentToText(b.content), ...(b.tool_use_id ? { tool_call_id: String(b.tool_use_id) } : {}) });
        const rest = blocks.filter((b) => b?.type !== "tool_result");
        if (rest.length) out.push({ role: m.role, content: contentToText(rest) });
      }
      continue;
    }
    const msg: Message = { role: m.role, content: contentToText(m.content) };
    const calls = Array.isArray(m.tool_calls) ? m.tool_calls.filter((c: any) => c?.function?.name).map((c: any) => toolCall(c.id, c.function.name, c.function.arguments)) : [];
    if (calls.length) msg.tool_calls = calls;
    if (m.tool_call_id) msg.tool_call_id = String(m.tool_call_id);
    if (m.name) msg.name = m.name;
    out.push(msg);
  }
  return out;
}

/** A tool call in the canonical shape. Arguments are kept as a JSON string (objects are serialised). An empty id means "unknown". */
function toolCall(id: unknown, name: unknown, args: unknown): MessageToolCall {
  return { id: id == null ? "" : String(id), type: "function", function: { name: String(name ?? ""), arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) } };
}

/** Responses API request: instructions + input (a string, or messages and function-call items) as chat messages. */
function responsesInput(req: any): any[] {
  const out: any[] = [];
  if (typeof req.instructions === "string" && req.instructions) out.push({ role: "system", content: req.instructions });
  if (typeof req.input === "string") out.push({ role: "user", content: req.input });
  else if (Array.isArray(req.input))
    for (const it of req.input) {
      if (it?.type === "function_call") {
        // Consecutive calls (and a call right after the assistant's text) belong to one assistant turn.
        const call = toolCall(it.call_id, it.name, it.arguments);
        const last = out.at(-1);
        if (last?.role === "assistant") (last.tool_calls ??= []).push(call);
        else out.push({ role: "assistant", content: "", tool_calls: [call] });
      } else if (it?.type === "function_call_output") out.push({ role: "tool", content: typeof it.output === "string" ? it.output : JSON.stringify(it.output), ...(it.call_id ? { tool_call_id: it.call_id } : {}) });
      else if (typeof it?.role === "string") out.push({ role: it.role === "developer" ? "system" : it.role, content: it.content });
    }
  return out;
}

function responsesOutputText(output: any[]): string {
  return output
    .filter((o) => o?.type === "message" && Array.isArray(o.content))
    .flatMap((o) => o.content)
    .filter((c: any) => c?.type === "output_text")
    .map((c: any) => c.text ?? "")
    .join("");
}

function contentToText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p: any) => (typeof p === "string" ? p : p?.text ?? "")).join("");
  if (c == null) return "";
  return JSON.stringify(c);
}

/** Best-effort PII / secret redaction. Not a guarantee: review samples before sharing them. */
const REDACTIONS: [RegExp, string][] = [
  [/\b(sk|pk|rk)-[A-Za-z0-9_\-]{16,}\b/g, "[REDACTED_KEY]"],
  [/\bBearer\s+[A-Za-z0-9._\-]{16,}/g, "Bearer [REDACTED_KEY]"],
  [/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]"],
  [/\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, "[REDACTED_IBAN]"],
  [/\b(?:\d[ -]?){13,19}\b/g, "[REDACTED_NUMBER]"],
  [/\b[A-CEGHJ-PR-TW-Z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b/gi, "[REDACTED_NINO]"],
  [/(?:\+44\s?7\d{3}|\(?07\d{3}\)?)\s?\d{3}\s?\d{3}\b/g, "[REDACTED_PHONE]"],
  [/\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]\d{3,4}[\s.-]\d{3,4}\b/g, "[REDACTED_PHONE]"],
];

export function redact(text: string): string {
  let t = text;
  for (const [re, rep] of REDACTIONS) t = t.replace(re, rep);
  return t;
}

/** Tool-call arguments: redact inside the JSON, so the result still parses (a redacted number becomes a string). */
function redactArgs(args: string): string {
  try {
    return JSON.stringify(redactJson(JSON.parse(args)));
  } catch {
    return redact(args);
  }
}

function redactJson(v: unknown): unknown {
  if (typeof v === "string") return redact(v);
  if (typeof v === "number") {
    const r = redact(String(v));
    return r === String(v) ? v : r;
  }
  if (Array.isArray(v)) return v.map(redactJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactJson(x)]));
  return v;
}

export function redactSample(s: Sample): Sample {
  return {
    ...s,
    messages: s.messages.map((m) => ({ ...m, content: redact(m.content), ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: redactArgs(c.function.arguments) } })) } : {}) })),
    ...(s.reference ? { reference: redact(s.reference) } : {}),
  };
}

export interface CaptureResult {
  samples: Sample[];
  skipped: number;
}

/** Parse JSONL (or a JSON array) of logged requests into samples. */
export function captureFromText(text: string, opts: { redact?: boolean; limit?: number } = {}): CaptureResult {
  const doRedact = opts.redact ?? true;
  const items: unknown[] = [];
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) items.push(...JSON.parse(trimmed));
  else for (const line of trimmed.split(/\r?\n/)) if (line.trim()) {
    try {
      items.push(JSON.parse(line));
    } catch {
      items.push(undefined);
    }
  }
  const samples: Sample[] = [];
  let skipped = 0;
  items.forEach((it, i) => {
    const s = toSample(it, i + 1);
    if (!s) {
      skipped++;
      return;
    }
    samples.push(doRedact ? redactSample(s) : s);
  });
  const limited = opts.limit ? sampleEvenly(samples, opts.limit) : samples;
  return { samples: limited, skipped };
}

/** Deterministic spread across the log (not just the first N), so the test set covers different traffic. */
export function sampleEvenly<T>(arr: T[], n: number): T[] {
  if (arr.length <= n) return arr;
  const step = arr.length / n;
  return Array.from({ length: n }, (_, i) => arr[Math.floor(i * step)]);
}

export function samplesToJsonl(samples: Sample[]): string {
  return samples.map((s) => JSON.stringify(s)).join("\n") + "\n";
}

export function parseSamplesJsonl(text: string): Sample[] {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l, i) => {
      const s = JSON.parse(l) as Sample;
      if (!Array.isArray(s.messages)) throw new Error(`samples line ${i + 1}: missing "messages"`);
      return { ...s, id: s.id ?? `s${i + 1}` };
    });
}
