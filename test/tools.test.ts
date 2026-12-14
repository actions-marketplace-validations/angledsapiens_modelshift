import { test } from "node:test";
import assert from "node:assert/strict";
import { captureFromText, redactSample, toSample, type Sample } from "../src/capture.js";
import { createProvider, type ChatRequest, type ChatResponse, type FetchFn } from "../src/providers/index.js";
import { analyze, sampleRequest, type SampleRun } from "../src/run/index.js";
import { schemaErrors, toolCallErrors } from "../src/run/schema.js";

/* ---------------- fixtures */

const WEATHER = {
  type: "function" as const,
  function: {
    name: "get_weather",
    description: "Weather for a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" }, unit: { type: "string", enum: ["c", "f"] } },
      required: ["city"],
      additionalProperties: false,
    },
  },
};

/** A logged Chat Completions conversation with an earlier tool step. */
const CHAT_LOG = {
  request: {
    model: "gpt-4o",
    tools: [WEATHER],
    messages: [
      { role: "system", content: "You are a travel assistant." },
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: '{"temp":18}' },
      { role: "user", content: "And in Rome?" },
    ],
  },
  response: { choices: [{ message: { content: null, tool_calls: [{ id: "call_2", type: "function", function: { name: "get_weather", arguments: '{"city":"Rome"}' } }] } }] },
};

/** The same conversation as a Responses API log. */
const RESPONSES_LOG = {
  request: {
    model: "gpt-6-luna",
    instructions: "You are a travel assistant.",
    tools: [{ type: "function", name: "get_weather", parameters: WEATHER.function.parameters }],
    input: [
      { role: "user", content: "Weather in Paris?" },
      { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
      { type: "function_call_output", call_id: "call_1", output: '{"temp":18}' },
      { role: "user", content: "And in Rome?" },
    ],
  },
  response: { output: [{ type: "function_call", call_id: "call_2", name: "get_weather", arguments: '{"city":"Rome"}' }] },
};

function recording(response: unknown) {
  const calls: { url: string; body: any }[] = [];
  const fn: FetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify(response) };
  };
  return { fn, calls };
}

function captured(log: unknown): ChatRequest {
  const { samples } = captureFromText(JSON.stringify(log), { redact: false });
  assert.equal(samples.length, 1);
  return sampleRequest(samples[0]);
}

/* ---------------- capture keeps tool history */

test("capture keeps assistant tool calls from Chat Completions logs", () => {
  const s = toSample(CHAT_LOG, 1)!;
  const asst = s.messages[2];
  assert.equal(asst.role, "assistant");
  assert.deepEqual(asst.tool_calls, [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }]);
  assert.equal(s.messages[3].role, "tool");
  assert.equal(s.messages[3].tool_call_id, "call_1");
});

test("capture turns Responses API function_call items into assistant tool calls", () => {
  const s = toSample(RESPONSES_LOG, 1)!;
  assert.deepEqual(
    s.messages.map((m) => m.role),
    ["system", "user", "assistant", "tool", "user"],
  );
  assert.deepEqual(s.messages[2].tool_calls, [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }]);
  assert.equal(s.messages[3].tool_call_id, "call_1");
});

test("capture reads Anthropic-shaped tool_use / tool_result blocks (Langfuse-style input)", () => {
  const s = toSample(
    {
      input: [
        { role: "user", content: "Weather in Paris?" },
        { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "tu_1", name: "get_weather", input: { city: "Paris" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: '{"temp":18}' }] }, { type: "text", text: "And Rome?" }] },
      ],
      output: "ok",
    },
    1,
  )!;
  assert.deepEqual(
    s.messages.map((m) => m.role),
    ["user", "assistant", "tool", "user"],
  );
  assert.equal(s.messages[1].content, "Checking.");
  assert.deepEqual(s.messages[1].tool_calls, [{ id: "tu_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }]);
  assert.equal(s.messages[2].tool_call_id, "tu_1");
  assert.equal(s.messages[2].content, '{"temp":18}');
  assert.equal(s.messages[3].content, "And Rome?");
});

test("redaction also covers tool-call arguments", () => {
  const s = redactSample(toSample({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: "mail", arguments: '{"to":"jane.doe@example.com"}' } }] }, { role: "tool", tool_call_id: "c", content: "sent" }] }, 1)!);
  assert.ok(!s.messages[1].tool_calls![0].function.arguments.includes("jane.doe"));
});

/* ---------------- each adapter sends tool history in its own format */

test("OpenAI-compatible adapter sends assistant tool_calls and role tool", async () => {
  const { fn, calls } = recording({ choices: [{ message: { content: "ok" } }] });
  await createProvider("deepinfra:x/y", { env: { DEEPINFRA_API_KEY: "k" }, fetchFn: fn }).chat(captured(CHAT_LOG));
  const msgs = calls[0].body.messages;
  assert.equal(msgs[2].role, "assistant");
  assert.equal(msgs[2].content, null);
  assert.equal(msgs[2].tool_calls[0].id, "call_1");
  assert.equal(msgs[2].tool_calls[0].function.name, "get_weather");
  assert.deepEqual(msgs[3], { role: "tool", tool_call_id: "call_1", content: '{"temp":18}' });
});

test("Responses adapter sends function_call and function_call_output items", async () => {
  const { fn, calls } = recording({ output: [], status: "completed" });
  await createProvider("openai-responses:gpt-6-luna", { env: { OPENAI_API_KEY: "k" }, fetchFn: fn }).chat(captured(RESPONSES_LOG));
  const input = calls[0].body.input;
  assert.deepEqual(input[1], { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' });
  assert.deepEqual(input[2], { type: "function_call_output", call_id: "call_1", output: '{"temp":18}' });
  assert.ok(!JSON.stringify(input).includes("[tool result]"));
});

test("Anthropic adapter sends tool_use and tool_result blocks", async () => {
  const { fn, calls } = recording({ content: [{ type: "text", text: "ok" }] });
  await createProvider("anthropic:claude-sonnet-5-5", { env: { ANTHROPIC_API_KEY: "k" }, fetchFn: fn }).chat(captured(CHAT_LOG));
  const msgs = calls[0].body.messages;
  assert.deepEqual(
    msgs.map((m: any) => m.role),
    ["user", "assistant", "user"],
  );
  assert.deepEqual(msgs[1].content, [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } }]);
  assert.deepEqual(msgs[2].content[0], { type: "tool_result", tool_use_id: "call_1", content: '{"temp":18}' });
  assert.deepEqual(msgs[2].content[1], { type: "text", text: "And in Rome?" });
});

test("Gemini adapter sends functionCall and functionResponse parts", async () => {
  const { fn, calls } = recording({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  await createProvider("google:gemini-3.6-flash", { env: { GEMINI_API_KEY: "k" }, fetchFn: fn }).chat(captured(CHAT_LOG));
  const contents = calls[0].body.contents;
  assert.deepEqual(
    contents.map((c: any) => c.role),
    ["user", "model", "user", "user"],
  );
  assert.deepEqual(contents[1].parts[0].functionCall, { name: "get_weather", args: { city: "Paris" } });
  assert.deepEqual(contents[2].parts[0], { functionResponse: { name: "get_weather", response: { temp: 18 } } });
});

test("Bedrock adapter sends toolUse and toolResult blocks", async () => {
  const { fn, calls } = recording({ output: { message: { content: [{ text: "ok" }] } } });
  await createProvider("bedrock:anthropic.claude-x", { env: { AWS_BEARER_TOKEN_BEDROCK: "k", AWS_REGION: "eu-west-2" }, fetchFn: fn }).chat(captured(CHAT_LOG));
  const msgs = calls[0].body.messages;
  assert.deepEqual(
    msgs.map((m: any) => m.role),
    ["user", "assistant", "user"],
  );
  assert.deepEqual(msgs[1].content, [{ toolUse: { toolUseId: "call_1", name: "get_weather", input: { city: "Paris" } } }]);
  assert.deepEqual(msgs[2].content[0], { toolResult: { toolUseId: "call_1", content: [{ text: '{"temp":18}' }] } });
  assert.deepEqual(msgs[2].content[1], { text: "And in Rome?" });
});

/* ---------------- text fallback where the history can't be paired */

test("tool calls or results without a matching id fall back to text", async () => {
  const { fn, calls } = recording({ choices: [{ message: { content: "ok" } }] });
  await createProvider("openai:gpt-4o", { env: { OPENAI_API_KEY: "k" }, fetchFn: fn }).chat({
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: "", tool_calls: [{ id: "", type: "function", function: { name: "lookup", arguments: '{"q":1}' } }] },
      { role: "tool", content: "r1" },
      { role: "tool", tool_call_id: "nobody", content: "r2" },
    ],
  });
  const msgs = calls[0].body.messages;
  assert.deepEqual(msgs[1], { role: "assistant", content: '[tool call] lookup({"q":1})' });
  assert.deepEqual(msgs[2], { role: "user", content: "[tool result] r1" });
  assert.deepEqual(msgs[3], { role: "user", content: "[tool result] r2" });
});

test("Anthropic and Bedrock send tool history as text when the request defines no tools", async () => {
  const req = captured(CHAT_LOG);
  delete req.tools;
  const a = recording({ content: [{ type: "text", text: "ok" }] });
  await createProvider("anthropic:claude-sonnet-5-5", { env: { ANTHROPIC_API_KEY: "k" }, fetchFn: a.fn }).chat(req);
  assert.ok(!JSON.stringify(a.calls[0].body).includes("tool_use"));
  assert.match(JSON.stringify(a.calls[0].body.messages), /\[tool call\] get_weather/);
  const b = recording({ output: { message: { content: [{ text: "ok" }] } } });
  await createProvider("bedrock:anthropic.claude-x", { env: { AWS_BEARER_TOKEN_BEDROCK: "k" }, fetchFn: b.fn }).chat(req);
  assert.ok(!JSON.stringify(b.calls[0].body).includes("toolUse"));
});

test("parallel tool calls stay together in each provider's format", async () => {
  const req: ChatRequest = {
    tools: [WEATHER],
    messages: [
      { role: "user", content: "Paris and Rome?" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "a", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
          { id: "b", type: "function", function: { name: "get_weather", arguments: '{"city":"Rome"}' } },
        ],
      },
      { role: "tool", tool_call_id: "a", content: "18" },
      { role: "tool", tool_call_id: "b", content: "21" },
    ],
  };
  const g = recording({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  await createProvider("google:gemini-3.6-flash", { env: { GEMINI_API_KEY: "k" }, fetchFn: g.fn }).chat(req);
  const contents = g.calls[0].body.contents;
  assert.equal(contents[1].parts.length, 2);
  assert.equal(contents[1].parts[0].thoughtSignature, undefined);
  assert.deepEqual(g.calls[0].body.tools[0].functionDeclarations[0].parametersJsonSchema, WEATHER.function.parameters, "full JSON Schema, additionalProperties included");
  assert.equal(g.calls[0].body.tools[0].functionDeclarations[0].parameters, undefined);
  assert.equal(contents[2].parts.length, 2, "both results in one turn");
  assert.deepEqual(contents[2].parts[1].functionResponse, { name: "get_weather", response: { result: "21" } });

  const r = recording({ output: [], status: "completed" });
  await createProvider("openai-responses:gpt-6-luna", { env: { OPENAI_API_KEY: "k" }, fetchFn: r.fn }).chat(req);
  assert.deepEqual(
    r.calls[0].body.input.map((i: any) => i.type ?? i.role),
    ["user", "function_call", "function_call", "function_call_output", "function_call_output"],
  );

  const an = recording({ content: [{ type: "text", text: "ok" }] });
  await createProvider("anthropic:claude-sonnet-5-5", { env: { ANTHROPIC_API_KEY: "k" }, fetchFn: an.fn }).chat(req);
  assert.equal(an.calls[0].body.messages[2].content.length, 2, "both tool_result blocks in one user turn");
});

test("redacted numbers in tool arguments keep the arguments valid JSON", () => {
  const s = redactSample(toSample({ messages: [{ role: "user", content: "pay" }, { role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: "pay", arguments: '{"card":4111111111111111,"n":3}' } }] }, { role: "tool", tool_call_id: "c", content: "ok" }] }, 1)!);
  const args = JSON.parse(s.messages[1].tool_calls![0].function.arguments);
  assert.equal(args.n, 3);
  assert.ok(!String(args.card).includes("4111"));
});

/* ---------------- tool-args-valid */

test("schema check covers required, types, enums, unknown fields and nesting", () => {
  const schema = WEATHER.function.parameters;
  assert.deepEqual(schemaErrors({ city: "Paris" }, schema), []);
  assert.deepEqual(schemaErrors({ city: "Paris", unit: "c" }, schema), []);
  assert.match(schemaErrors({}, schema).join(), /missing required "city"/);
  assert.match(schemaErrors({ city: 3 }, schema).join(), /\$\.city: expected string, got integer/);
  assert.match(schemaErrors({ city: "Paris", unit: "kelvin" }, schema).join(), /not one of "c", "f"/);
  assert.match(schemaErrors({ city: "Paris", country: "FR" }, schema).join(), /unknown field "country"/);
  // integer vs number, arrays, nullable, anyOf, and unknown keywords ignored
  const s2 = { type: "object", properties: { n: { type: "integer" }, tags: { type: "array", items: { type: "string" } }, note: { type: "string", nullable: true }, id: { anyOf: [{ type: "string" }, { type: "integer" }] }, email: { type: "string", format: "email", maxLength: 3 } } };
  assert.deepEqual(schemaErrors({ n: 2, tags: ["a"], note: null, id: 7, email: "long@example.com" }, s2), []);
  assert.match(schemaErrors({ n: 2.5 }, s2).join(), /expected integer/);
  assert.match(schemaErrors({ tags: ["a", 1] }, s2).join(), /tags\[1\]: expected string/);
  assert.match(schemaErrors({ id: true }, s2).join(), /none of the allowed shapes/);
  assert.deepEqual(schemaErrors({ anything: 1 }, undefined), [], "no schema: nothing to check");
});

const resp = (calls: [string, string][]): ChatResponse => ({ text: "", toolCalls: calls.map(([name, args]) => ({ name, arguments: args })), latencyMs: 1 });

test("toolCallErrors flags unknown tools, non-object arguments and schema mismatches", () => {
  assert.deepEqual(toolCallErrors(resp([["get_weather", '{"city":"Paris"}']]), [WEATHER]), []);
  assert.deepEqual(toolCallErrors(resp([]), [WEATHER]), []);
  assert.match(toolCallErrors(resp([["get_forecast", "{}"]]), [WEATHER]).join(), /get_forecast: not one of the tools offered/);
  assert.match(toolCallErrors(resp([["get_weather", '{"city":"Par']]), [WEATHER]).join(), /not a JSON object/);
  assert.match(toolCallErrors(resp([["get_weather", '["Paris"]']]), [WEATHER]).join(), /not a JSON object/);
  assert.match(toolCallErrors(resp([["get_weather", '{"city":"Paris","unit":"K"}']]), [WEATHER]).join(), /get_weather: unit: "K" is not one of/);
  assert.match(toolCallErrors(resp([["get_weather", "{}"]]), [WEATHER]).join(), /get_weather: missing required "city"/);
});

const toolSamples = (n: number): Sample[] => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, messages: [{ role: "user", content: `weather ${i}` }], tools: [WEATHER] }));
const good = () => resp([["get_weather", '{"city":"Paris"}']]);
const bad = () => resp([["get_weather", '{"city":"Paris","unit":"kelvin"}']]);

test("tool-args-valid flags a candidate that sends invalid arguments, and explains the example", () => {
  const samples = toolSamples(30);
  const runs: SampleRun[] = samples.map((s, i) => ({ id: s.id, baseline: [good(), good()], candidate: [i < 15 ? bad() : good(), i < 15 ? bad() : good()] }));
  const a = analyze(samples, runs);
  const m = a.metrics.find((x) => x.name === "tool-args-valid")!;
  assert.equal(m.mode, "paired");
  assert.equal(m.severity, "fail");
  assert.equal(m.baseline, 1);
  assert.equal(m.candidate, 0.5);
  assert.ok(m.regression);
  assert.equal(a.verdict, "unsafe");
  // Same tool names on both sides, so the older check alone would have passed.
  assert.ok(!a.metrics.find((x) => x.name === "tool-calls")!.regression);
  const ex = a.examples.find((e) => e.metric === "tool-args-valid")!;
  assert.match(ex.candidate, /→ get_weather: unit: "kelvin" is not one of "c", "f"/);
});

test("tool-args-valid needs no baseline: it still judges the candidate when the old model fails", () => {
  const samples = toolSamples(10);
  const gone: ChatResponse = { text: "", toolCalls: [], latencyMs: 1, error: "HTTP 404: model not found" };
  const runs: SampleRun[] = samples.map((s, i) => ({ id: s.id, baseline: [gone], candidate: [i < 5 ? bad() : good()] }));
  const m = analyze(samples, runs).metrics.find((x) => x.name === "tool-args-valid")!;
  assert.equal(m.mode, "candidate-only");
  assert.equal(m.candidate, 0.5);
  assert.ok(m.regression);
});

test("tool-args-valid doesn't apply to samples without tools", () => {
  const samples: Sample[] = [{ id: "x", messages: [{ role: "user", content: "hi" }] }];
  const runs: SampleRun[] = [{ id: "x", baseline: [resp([])], candidate: [resp([])] }];
  assert.equal(analyze(samples, runs).metrics.find((x) => x.name === "tool-args-valid"), undefined);
});
