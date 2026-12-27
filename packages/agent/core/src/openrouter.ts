/**
 * OpenRouter: one key, and a rule no call can miss.
 *
 * What these apps send is health data — lab rows, page images, a clinical
 * record. OpenRouter's data-processing agreement (section 2(f)) takes such
 * data only when every request is routed to providers that store nothing (zero
 * data retention, "ZDR"), with prompt logging off and no web search, plugin or
 * hosted tool on the request. So the rule is not an option a caller passes: it
 * is stamped here, on the one client that talks to openrouter.ai, over
 * whatever the caller wrote. `tests/guards/openrouter-zdr.test.ts` drives
 * every model path of both Workers and fails if one request leaves without it.
 *
 * `only` holds the hosts that may run each model. ZDR alone would let
 * OpenRouter pick any host that qualifies, today's or next month's, and the
 * privacy page names companies — so the list the page renders and the list the
 * request carries are held together by that same guard.
 *
 * The transport is the Anthropic SDK against OpenRouter's Messages endpoint,
 * for Claude and for the second photo reader alike: same prompt, same tool
 * schema, same streaming, same usage numbers as the direct path.
 */
import Anthropic from "@anthropic-ai/sdk";

/** The SDK appends /v1/messages. Hardcoded: no caller and no env var moves it. */
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api";

/**
 * Zero-retention hosts of Claude, in the order they are tried. Anthropic's own
 * endpoint retains, so it is not one. The order is for the prompt cache, which
 * each host keeps for itself: left to alternate, 8 pages read the cached
 * prompt 4–6 times and with Amazon first 7 times, at the same speed.
 */
const CLAUDE_HOSTS = ["amazon-bedrock", "google-vertex"] as const;

/**
 * This repo's model names → OpenRouter's, with the hosts allowed to run each.
 * Checked against `GET /api/v1/models` and `/api/v1/endpoints/zdr` on
 * 2026-12-25. Everything else in the repo — prices, request shapes, logs —
 * keeps the short name; only the request on the wire carries OpenRouter's, and
 * the dated name in its answer is never read.
 */
export const OPENROUTER_MODELS: Readonly<Record<string, { id: string; hosts: readonly string[] }>> = {
  "claude-sonnet-5": { id: "anthropic/claude-sonnet-5", hosts: CLAUDE_HOSTS },
  "claude-sonnet-5-5": { id: "anthropic/claude-sonnet-5.5", hosts: CLAUDE_HOSTS },
  "claude-opus-5-5": { id: "anthropic/claude-opus-5.5", hosts: CLAUDE_HOSTS },
  "claude-haiku-4-5": { id: "anthropic/claude-haiku-4.5", hosts: CLAUDE_HOSTS },
  "claude-haiku-5-5": { id: "anthropic/claude-haiku-5.5", hosts: CLAUDE_HOSTS },
  // The second reader of a page image: another vendor's model on purpose, and
  // the host is Microsoft (docs/openrouter.md, "The second photo reader").
  "gpt-6-luna": { id: "openai/gpt-6-luna", hosts: ["azure"] },
};

/**
 * The request as it may leave for OpenRouter.
 *
 * Throws on a model the table does not hold — an unknown name must fail here,
 * loudly, not reach a host nobody checked — and on any hosted tool or plugin,
 * which run outside the zero-retention endpoint. Safe to apply twice: the SDK
 * hands the same options object back on every retry.
 *
 * A forced tool call is also made `strict`. Without it, one of 46 Haiku 5.5
 * image reads here spent 3,288 output tokens and still decoded to no rows —
 * the rows came back in some other shape than the list the schema asks for.
 */
export function openRouterBody(body: Record<string, unknown>): Record<string, unknown> {
  const asked = String(body.model ?? "");
  const entry = Object.hasOwn(OPENROUTER_MODELS, asked)
    ? OPENROUTER_MODELS[asked]
    : Object.values(OPENROUTER_MODELS).find((m) => m.id === asked);
  if (!entry) throw new Error(`no OpenRouter name for model "${asked}" (packages/agent/core/src/openrouter.ts)`);
  const tools = (body.tools ?? []) as Array<{ type?: string }>;
  for (const t of tools) {
    if (t.type && t.type !== "custom") throw new Error(`hosted tool "${t.type}" is not allowed on a health-data request`);
  }
  if (body.plugins) throw new Error("plugins are not allowed on a health-data request");
  const forced = (body.tool_choice as { type?: string } | undefined)?.type === "tool";
  return {
    ...body,
    ...(forced ? { tools: tools.map((t) => ({ ...t, strict: true })) } : {}),
    model: entry.id,
    provider: { zdr: true, data_collection: "deny", only: [...entry.hosts], order: [...entry.hosts] },
  };
}

/**
 * A provider that fails after OpenRouter has started answering can arrive as
 * an `error` inside a 200. Given back its status, the SDK retries or throws as
 * for any failure, instead of handing on a message with no content.
 */
async function openRouterFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("application/json")) return res;
  const text = await res.text();
  let failed: { code?: unknown } | undefined;
  try {
    failed = (JSON.parse(text) as { error?: { code?: unknown } }).error;
  } catch {
    // Not JSON after all: the SDK says so in its own words.
  }
  const code = typeof failed?.code === "number" && failed.code >= 400 && failed.code < 600 ? failed.code : 502;
  return new Response(text, { status: failed ? code : res.status, headers: res.headers });
}

class OpenRouterClient extends Anthropic {
  /** Runs before every attempt of every request, streamed or not. */
  protected override async prepareOptions(options: Parameters<Anthropic["prepareOptions"]>[0]): Promise<void> {
    options.body = openRouterBody((options.body ?? {}) as Record<string, unknown>);
    await super.prepareOptions(options);
  }
}

export function openRouterClient(key: string, maxRetries: number): Anthropic {
  return new OpenRouterClient({
    // The key travels as a Bearer token; `null` keeps the SDK from also
    // sending an x-api-key it finds in the environment.
    apiKey: null,
    authToken: key,
    baseURL: OPENROUTER_BASE_URL,
    maxRetries,
    fetch: openRouterFetch,
  });
}
