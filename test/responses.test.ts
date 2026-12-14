import { test } from "node:test";
import assert from "node:assert/strict";
import { createProvider, parseSpec, type ChatResponse, type FetchFn } from "../src/providers/index.js";
import { toSample } from "../src/capture.js";
import { analyze, sampleRequest, type SampleRun } from "../src/run/index.js";
import { ResponseCache } from "../src/run/cache.js";

const okJson = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const fail = (msg: string) => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: { message: msg } }) });

test("openai-responses translates the request and reads text, tool calls and usage", async () => {
  const calls: { url: string; body: any; headers: Record<string, string> }[] = [];
  const fn: FetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return okJson({
      model: "gpt-6-luna",
      status: "completed",
      output: [
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello " }, { type: "output_text", text: "there" }] },
        { type: "function_call", name: "get_weather", arguments: '{"city":"Leeds"}', call_id: "c1" },
      ],
      usage: { input_tokens: 20, output_tokens: 30, output_tokens_details: { reasoning_tokens: 12 } },
    });
  };
  assert.deepEqual(parseSpec("openai-responses:gpt-6-luna"), { provider: "openai-responses", model: "gpt-6-luna" });
  const p = createProvider("openai-responses:gpt-6-luna", { env: { OPENAI_API_KEY: "k" }, fetchFn: fn });
  assert.equal(p.spec, "openai-responses:gpt-6-luna");
  const r = await p.chat({
    messages: [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Weather?" },
      { role: "tool", content: "sunny", tool_call_id: "c0" },
    ],
    tools: [{ type: "function", function: { name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
    temperature: 0.2,
    max_tokens: 100,
    json: true,
    reasoning_effort: "low",
  });
  const { url, body, headers } = calls[0];
  assert.equal(url, "https://api.openai.com/v1/responses");
  assert.equal(headers.Authorization, "Bearer k");
  assert.equal(body.store, false);
  assert.equal(body.instructions, "Be brief.");
  assert.deepEqual(body.input, [
    { role: "user", content: "Weather?" },
    { role: "user", content: "[tool result] sunny" },
  ]);
  assert.deepEqual(body.tools, [{ type: "function", name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } } }]);
  assert.equal(body.max_output_tokens, 100);
  assert.equal(body.max_tokens, undefined);
  assert.deepEqual(body.text, { format: { type: "json_object" } });
  assert.deepEqual(body.reasoning, { effort: "low" });
  assert.equal(body.temperature, 0.2);

  assert.equal(r.text, "Hello there");
  assert.deepEqual(r.toolCalls, [{ name: "get_weather", arguments: '{"city":"Leeds"}' }]);
  assert.equal(r.inputTokens, 20);
  assert.equal(r.outputTokens, 30);
  assert.equal(r.reasoningTokens, 12);
  assert.equal(r.reasoned, true);
  assert.equal(r.finishReason, "completed");
  assert.equal(r.servedModel, "gpt-6-luna");
});

test("openai-responses reports the incomplete reason, so cut-off answers are caught", async () => {
  // Seen live on gpt-6-luna: max_output_tokens 16 gives status "incomplete", only a reasoning item, and usage of 0.
  const fn: FetchFn = async () =>
    okJson({ model: "gpt-6-luna", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "reasoning", summary: [] }], usage: { input_tokens: 0, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 } } });
  const r = await createProvider("openai-responses:gpt-6-luna", { env: { OPENAI_API_KEY: "k" }, fetchFn: fn }).chat({ messages: [{ role: "user", content: "a" }], max_tokens: 16 });
  assert.equal(r.text, "");
  assert.equal(r.finishReason, "max_output_tokens");
  assert.equal(r.reasoningTokens, undefined);
  assert.equal(r.reasoned, true);

  // The empty-answer diagnosis works from the reasoning item even when usage counts 0 reasoning tokens.
  const ok = (text: string, extra: Partial<ChatResponse> = {}): ChatResponse => ({ text, toolCalls: [], latencyMs: 100, ...extra });
  const samples = [{ id: "s1", messages: [{ role: "user" as const, content: "x" }] }];
  const runs: SampleRun[] = [{ id: "s1", baseline: [ok("positive"), ok("positive")], candidate: [r, r] }];
  const a = analyze(samples, runs);
  assert.ok(a.problems.some((x) => /hidden reasoning used the whole token limit/.test(x.title)), JSON.stringify(a.problems.map((x) => x.title)));
});

test("rejected temperature and reasoning effort are removed and recorded, on both APIs", async () => {
  // Live messages: gpt-6-luna on /v1/responses rejects temperature; gpt-4o-mini rejects reasoning effort on both APIs.
  const bodies: any[] = [];
  const responses: FetchFn = async (_u, init) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.temperature !== undefined) return fail("Unsupported parameter: 'temperature' is not supported with this model.");
    if (b.reasoning?.effort) return fail("Unsupported parameter: 'reasoning.effort' is not supported with this model.");
    return okJson({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }] });
  };
  const r = await createProvider("openai-responses:gpt-4o-mini-2024-07-18", { env: { OPENAI_API_KEY: "k" }, fetchFn: responses }).chat({ messages: [{ role: "user", content: "a" }], temperature: 0, reasoning_effort: "none" });
  assert.equal(r.error, undefined);
  assert.equal(r.text, "hi");
  assert.equal(r.adjustments?.length, 2);
  assert.match(r.adjustments![1], /rejects reasoning effort "none"/);
  assert.equal(bodies.length, 3);
  assert.equal(bodies.at(-1).reasoning, undefined);

  const chatBodies: any[] = [];
  const chat: FetchFn = async (_u, init) => {
    const b = JSON.parse(init.body);
    chatBodies.push(b);
    if (b.reasoning_effort !== undefined) return fail("Unrecognized request argument supplied: reasoning_effort");
    return okJson({ choices: [{ message: { content: "hi" } }] });
  };
  const c = await createProvider("openai:gpt-4o-mini-2024-07-18", { env: { OPENAI_API_KEY: "k" }, fetchFn: chat }).chat({ messages: [{ role: "user", content: "a" }], reasoning_effort: "none" });
  assert.equal(c.text, "hi");
  assert.equal(chatBodies[0].reasoning_effort, "none");
  assert.equal(chatBodies.at(-1).reasoning_effort, undefined);
  assert.match(c.adjustments![0], /rejects reasoning effort/);
});

test("Responses API limits from the live API: token floor of 16, and 'json' must be in the input", async () => {
  const bodies: any[] = [];
  const fn: FetchFn = async (_u, init) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.max_output_tokens < 16) return fail(`Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got ${b.max_output_tokens} instead.`);
    if (b.text && !JSON.stringify(b.input).toLowerCase().includes("json")) return fail("Response input messages must contain the word 'json' in some form to use 'text.format' of type 'json_object'.");
    return okJson({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: '{"a":1}' }] }] });
  };
  const p = createProvider("openai-responses:gpt-4o-mini-2024-07-18", { env: { OPENAI_API_KEY: "k" }, fetchFn: fn });
  const r = await p.chat({ messages: [{ role: "system", content: "Return JSON." }, { role: "user", content: "Priya, Leeds" }], max_tokens: 10, json: true });
  assert.equal(r.error, undefined);
  assert.equal(r.adjustments?.length, 2);
  assert.match(r.adjustments![0], /max_output_tokens 10 .*minimum is 16/);
  assert.match(r.adjustments![1], /developer message/);
  const last = bodies.at(-1);
  assert.equal(last.max_output_tokens, 16);
  assert.equal(last.instructions, undefined);
  assert.deepEqual(last.input[0], { role: "developer", content: "Return JSON." });
  // Learned: the next request goes out fixed the first time.
  bodies.length = 0;
  await p.chat({ messages: [{ role: "system", content: "Return JSON." }, { role: "user", content: "x" }], max_tokens: 5, json: true });
  assert.equal(bodies.length, 1);
});

test("capture reads Responses API logs and keeps the reasoning effort", () => {
  const s = toSample(
    {
      request: {
        model: "gpt-6-luna",
        instructions: "Classify sentiment.",
        input: [
          { role: "developer", content: "One word." },
          { role: "user", content: [{ type: "input_text", text: "It broke." }] },
          { type: "function_call", name: "lookup", arguments: "{}", call_id: "c1" },
          { type: "function_call_output", call_id: "c1", output: "order 12" },
        ],
        tools: [{ type: "function", name: "lookup", description: "Find order", parameters: { type: "object" } }],
        max_output_tokens: 50,
        reasoning: { effort: "none" },
        text: { format: { type: "json_schema", name: "x", schema: {} } },
      },
      response: { output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "negative" }] }] },
    },
    1,
  )!;
  assert.deepEqual(s.messages, [
    { role: "system", content: "Classify sentiment." },
    { role: "system", content: "One word." },
    { role: "user", content: "It broke." },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
    { role: "tool", content: "order 12", tool_call_id: "c1" },
  ]);
  assert.deepEqual(s.tools, [{ type: "function", function: { name: "lookup", description: "Find order", parameters: { type: "object" } } }]);
  assert.equal(s.max_tokens, 50);
  assert.equal(s.reasoning_effort, "none");
  assert.equal(s.json, true);
  assert.equal(s.reference, "negative");

  // A plain string input, and Chat Completions logs keep reasoning_effort too.
  const str = toSample({ request: { input: "Hi" }, response: { output_text: "Hello" } }, 2)!;
  assert.deepEqual(str.messages, [{ role: "user", content: "Hi" }]);
  assert.equal(str.reference, "Hello");
  const chat = toSample({ request: { messages: [{ role: "user", content: "Hi" }], reasoning_effort: "low" } }, 3)!;
  assert.equal(chat.reasoning_effort, "low");
  // Langfuse-style records (top-level input) are unchanged.
  assert.deepEqual(toSample({ input: "prompt", output: "x" }, 4)!.messages, [{ role: "user", content: "prompt" }]);
});

test("reasoning effort reaches the request and the cache key, without changing old keys", () => {
  const s = { id: "s1", messages: [{ role: "user" as const, content: "a" }] };
  assert.equal("reasoning_effort" in sampleRequest(s), false);
  assert.equal(sampleRequest({ ...s, reasoning_effort: "low" }).reasoning_effort, "low");
  assert.equal(sampleRequest({ ...s, reasoning_effort: "low" }, undefined, "none").reasoning_effort, "none");
  const plain = ResponseCache.key("openai:m", sampleRequest(s), 0);
  // Same canonical form as 0.1.4, so existing caches still hit.
  const old = ResponseCache.key("openai:m", { messages: s.messages, tools: undefined, temperature: undefined, max_tokens: undefined, json: undefined }, 0);
  assert.equal(plain, old);
  assert.notEqual(ResponseCache.key("openai:m", sampleRequest(s, undefined, "none"), 0), plain);
});
