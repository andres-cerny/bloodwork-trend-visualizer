/**
 * Health data leaves for OpenRouter under one rule, and this proves the rule
 * has no way around it.
 *
 * OpenRouter's data-processing agreement takes health data only on requests
 * routed to zero-retention providers (docs/openrouter.md). The rule is stamped
 * in one place, `openRouterBody`; what could go wrong is a path that does not
 * pass through it — a new `new Anthropic(...)`, a retry, a streamed call. So
 * the first half drives every model call both Workers make, configured the way
 * production is with OpenRouter's key and no other, over a stubbed network, and
 * looks at what actually left. The second half reads the source, for the call
 * nobody has written yet.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_MODELS, OPENROUTER_MODELS, PROFILES, runAgent } from "@bw/agent-core";
import { SessionSource } from "@bw/datasource";
import { MODEL_ESCALATION, MODEL_MAP, MODEL_PHOTO_SECOND, MODEL_PRIMARY, READER_MODELS } from "@bw/extraction";
// The module, not the barrel: the barrel brings Cloudflare types into this node program.
import { mintSession } from "../../packages/gate/src/auth";
import { processorPhrase } from "../../packages/ui-kit/src/processors";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SECRET = "test-session-secret";

/* -------------------------------------------------------------- the network */

interface Sent {
  url: string;
  headers: Headers;
  body: any;
}
let sent: Sent[] = [];
/** How many requests to refuse with a retryable status before answering. */
let refuseFirst = 0;

/** The tool call that satisfies whichever tool the request offers. */
function answerFor(body: any): Array<Record<string, unknown>> {
  const names = (body.tools ?? []).map((t: any) => t.name);
  const use = (name: string, input: unknown) => [{ type: "tool_use", id: "toolu_1", name, input }];
  if (names.includes("record_lab_results")) {
    const row = { raw_analyte_name: "S_Na", value_raw: "140", unit_raw: "mmol/l", ref_range_raw: "137-146", source_snippet: "S_Na 140", confidence: "high" };
    return use("record_lab_results", { report_date: null, report_date_raw: null, lab_name: null, patient_name: null, patient_id: null, measurements: [row] });
  }
  if (names.includes("file_names")) {
    // "unknown" sends the name on to the shortlist, the third mapping call.
    return use("file_names", { suggestions: [{ raw_name: "S_Neznámý test", decision: "unknown", canonical_id: null, new_id: null, new_name_cs: null, new_unit: null, reason: "", confidence: "low" }] });
  }
  if (names.includes("pick_code")) return use("pick_code", { code: "unknown", confidence: "low", reason: "" });
  // The agent: one tool round, then an answer.
  const answered = body.messages.some((m: any) => Array.isArray(m.content) && m.content.some((c: any) => c.type === "tool_result"));
  return names.length && !answered ? use("list_analytes", {}) : [{ type: "text", text: "Hotovo." }];
}

const USAGE = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

function reply(body: any): Response {
  const content = answerFor(body);
  const stop_reason = content[0].type === "tool_use" ? "tool_use" : "end_turn";
  const message = { id: "gen-1", type: "message", role: "assistant", model: "anthropic/claude-x-20260101", stop_sequence: null, usage: USAGE };
  if (!body.stream) return Response.json({ ...message, content, stop_reason });
  const ev = (type: string, d: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`;
  const b = content[0] as any;
  const start = b.type === "tool_use" ? { ...b, input: {} } : { type: "text", text: "" };
  const delta = b.type === "tool_use" ? { type: "input_json_delta", partial_json: JSON.stringify(b.input) } : { type: "text_delta", text: b.text };
  const frames =
    ev("message_start", { message: { ...message, content: [], stop_reason: null } }) +
    ev("content_block_start", { index: 0, content_block: start }) +
    ev("content_block_delta", { index: 0, delta }) +
    ev("content_block_stop", { index: 0 }) +
    ev("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } }) +
    ev("message_stop", {});
  return new Response(frames, { headers: { "content-type": "text/event-stream" } });
}

beforeEach(() => {
  sent = [];
  refuseFirst = 0;
  vi.stubGlobal("fetch", async (input: any, init: any) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    sent.push({ url: typeof input === "string" ? input : (input.url ?? String(input)), headers: new Headers(init?.headers), body });
    if (refuseFirst-- > 0) return Response.json({ type: "error", error: { type: "overloaded_error", message: "busy" } }, { status: 529, headers: { "retry-after-ms": "1" } });
    return reply(body);
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Every request that left: OpenRouter's, stamped, with its key and no other. */
function expectAllStamped(atLeast: number) {
  expect(sent.length).toBeGreaterThanOrEqual(atLeast);
  for (const { url, headers, body } of sent) {
    expect(url).toMatch(/^https:\/\/openrouter\.ai\/api\/v1\/messages(\?|$)/);
    expect(body.provider?.zdr, body.model).toBe(true);
    expect(body.provider.data_collection).toBe("deny");
    const entry = Object.values(OPENROUTER_MODELS).find((m) => m.id === body.model);
    expect(entry, body.model).toBeDefined();
    expect(body.provider.only).toEqual([...entry!.hosts]);
    expect(headers.get("authorization")).toBe("Bearer sk-or-test");
    expect(headers.has("x-api-key")).toBe(false);
  }
}

/* -------------------------------------------------------------- the Workers */

const kv = () => {
  const store = new Map<string, string>();
  return { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v) };
};
/** What production holds after the switch: no Anthropic key, no Google key. */
const env = (over: Record<string, string> = {}): any => ({
  BUDGET: kv(),
  AI_PROVIDER: "openrouter",
  OPENROUTER_API_KEY: "sk-or-test",
  SESSION_SECRET: SECRET,
  TURNSTILE_SECRET_KEY: "t",
  MAX_PAGES_PER_SESSION: "30",
  PHOTO_READERS: "sonnet+gemini",
  MODEL_PRIMARY: "claude-sonnet-5-5",
  MODEL_MAP: "claude-haiku-5-5",
  MAP_MODE: "codes-retry",
  ...over,
});
const load = async (worker: string) => (await import(/* @vite-ignore */ pathToFileURL(join(REPO, "workers", worker, "src/index.ts")).href)).default;
async function post(worker: string, path: string, body: unknown, e = env()): Promise<string> {
  const session = await mintSession(SECRET, 1800, 30);
  const res: Response = await (await load(worker)).fetch(
    new Request(`https://w${path}`, { method: "POST", headers: { "x-demo-session": session, "content-type": "application/json" }, body: JSON.stringify(body) }),
    e,
  );
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return text;
}

const CATALOG = [{ id: "sodik", name: "Sodík", unit: "mmol/l" }];
const NAMES = [{ rawName: "S_Neznámý test", unit: "mmol/l", refRange: "1 - 2", material: "s" }];

describe("every model request to OpenRouter is zero-retention", () => {
  for (const stream of [false, true]) {
    it(`a text page, both readers, ${stream ? "streamed" : "buffered"}`, async () => {
      await post("extract", "/api/extract", { rowsText: "0\tS_Na | 140 | mmol/l", stream });
      expectAllStamped(2);
    });

    it(`a page image, both readers, ${stream ? "streamed" : "buffered"}`, async () => {
      await post("extract", "/api/extract", { imageBase64: "AAAA", mediaType: "image/jpeg", stream });
      expectAllStamped(2);
      expect(sent.map((s) => s.body.model).sort()).toEqual(["anthropic/claude-sonnet-5.5", "openai/gpt-6-luna"]);
    });
  }

  for (const MAP_MODE of ["", "codes-shortlist", "codes-retry"]) {
    it(`mapping names, MAP_MODE "${MAP_MODE}"`, async () => {
      await post("extract", "/api/map", { names: NAMES, catalog: CATALOG }, env({ MAP_MODE }));
      expectAllStamped(MAP_MODE === "codes-retry" ? 2 : 1);
    });
  }

  it("the bloodwork chat", async () => {
    await post("agent", "/api/chat", { profile: "bloodwork", history: [{ role: "user", content: "Co se změnilo?" }], context: "S_Na 140" });
    expectAllStamped(1);
  });

  it("the clinical agent, every tool round", async () => {
    const turn = runAgent({
      access: { openRouterKey: "sk-or-test" },
      profile: PROFILES.clinical,
      history: [{ role: "user", content: "Co se změnilo?" }],
      data: { source: new SessionSource([]) },
    });
    for await (const _ of turn);
    expectAllStamped(2);
  });

  it("the attempts after a refused one", async () => {
    refuseFirst = 2;
    await post("extract", "/api/map", { names: NAMES, catalog: CATALOG }, env({ MAP_MODE: "" }));
    expect(sent).toHaveLength(3);
    expectAllStamped(3);
  });
});

/* --------------------------------------------------------------- the tables */

describe("the model table", () => {
  it("holds every model a deployment can be configured with", () => {
    const configurable = [
      ...READER_MODELS, ...AGENT_MODELS, MODEL_PRIMARY, MODEL_ESCALATION, MODEL_MAP, MODEL_PHOTO_SECOND,
      ...Object.values(PROFILES).map((p) => p.model),
    ];
    for (const m of configurable) expect(Object.keys(OPENROUTER_MODELS), m).toContain(m);
  });

  it("allows no host whose company the privacy copy does not name", () => {
    const COMPANY: Record<string, string> = { "google-vertex": "Googlu", "amazon-bedrock": "Amazonu", azure: "Microsoftu" };
    const images = processorPhrase({ aiProvider: "openrouter", photoReaders: "sonnet+gpt" });
    const text = processorPhrase({ aiProvider: "openrouter", photoReaders: "sonnet+haiku" });
    for (const [model, { hosts }] of Object.entries(OPENROUTER_MODELS)) {
      expect(hosts.length).toBeGreaterThan(0);
      for (const h of hosts) {
        expect(COMPANY[h], `${model} runs on ${h}`).toBeDefined();
        expect(images).toContain(COMPANY[h]);
        // Everything but the second photo reader also sees text pages.
        if (model !== MODEL_PHOTO_SECOND) expect(text).toContain(COMPANY[h]);
      }
    }
  });
});

/* --------------------------------------------------------------- the source */

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "tests" || name.startsWith("dist-")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) yield path;
  }
}

describe("no second door", () => {
  const files = ["packages", "workers", "apps"].flatMap((d) => [...sources(join(REPO, d))]);
  const holding = (re: RegExp) => files.filter((f) => re.test(readFileSync(f, "utf8"))).map((f) => relative(REPO, f)).sort();

  it("model clients are built in one module per route", () => {
    expect(holding(/new Anthropic\(|extends Anthropic\b/)).toEqual(["packages/agent/core/src/client.ts", "packages/agent/core/src/openrouter.ts"]);
    expect(holding(/new GoogleGenAI\(/)).toEqual(["packages/extraction/src/gemini.ts"]);
  });

  it("OpenRouter's address is written once", () => {
    expect(holding(/["'`]https:\/\/openrouter\.ai/)).toEqual(["packages/agent/core/src/openrouter.ts"]);
  });
});
