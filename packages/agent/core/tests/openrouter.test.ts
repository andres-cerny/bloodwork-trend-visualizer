/** What may leave for OpenRouter, what is refused before it does, and which route a deployment takes. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiAccess, clientFor } from "../src/client";
import { openRouterBody } from "../src/openrouter";

afterEach(() => vi.unstubAllGlobals());

describe("openRouterBody", () => {
  it("renames the model and stamps the routing over whatever the caller wrote", () => {
    const out = openRouterBody({ model: "claude-haiku-5-5", max_tokens: 5, provider: { zdr: false, only: ["anthropic"] } });
    expect(out).toEqual({
      model: "anthropic/claude-haiku-5.5",
      max_tokens: 5,
      provider: { zdr: true, data_collection: "deny", only: ["amazon-bedrock", "google-vertex"], order: ["amazon-bedrock", "google-vertex"] },
    });
  });

  it("gives the same request when the SDK hands it back for a retry", () => {
    const once = openRouterBody({ model: "claude-sonnet-5-5", tools: [{ name: "t" }], tool_choice: { type: "tool", name: "t" } });
    expect(openRouterBody(once)).toEqual(once);
  });

  it("refuses a model it has no name for", () => {
    for (const model of ["gemini-3.8-flash", "claude-sonnet-9", "constructor", undefined]) {
      expect(() => openRouterBody({ model })).toThrow(/no OpenRouter name/);
    }
  });

  it("refuses hosted tools and plugins, which are outside zero retention", () => {
    const base = { model: "claude-haiku-5-5" };
    expect(() => openRouterBody({ ...base, tools: [{ type: "web_search_20250305", name: "web_search" }] })).toThrow(/web_search/);
    expect(() => openRouterBody({ ...base, plugins: [{ id: "web" }] })).toThrow(/plugins/);
  });

  it("makes a forced tool strict and leaves the agent's own tools as they are", () => {
    const tools = [{ name: "t", input_schema: {} }];
    const forced = openRouterBody({ model: "claude-haiku-5-5", tools, tool_choice: { type: "tool", name: "t" } });
    expect(forced.tools).toEqual([{ name: "t", input_schema: {}, strict: true }]);
    expect(openRouterBody({ model: "claude-haiku-5-5", tools }).tools).toEqual(tools);
  });
});

describe("a failure inside a 200", () => {
  const ask = () => clientFor({ openRouterKey: "k" }, 1).messages.create({ model: "claude-haiku-5-5", max_tokens: 5, messages: [{ role: "user", content: "a" }] });

  it("is retried like the status it carries", async () => {
    const replies = [
      { error: { code: 503, message: "provider failed" } },
      { id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    vi.stubGlobal("fetch", async () => Response.json(replies.shift(), { headers: { "retry-after-ms": "1" } }));
    expect((await ask()).content).toEqual([{ type: "text", text: "ok" }]);
  });

  it("throws when it does not go away, and never reads as an empty answer", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: { message: "no code" } }, { headers: { "retry-after-ms": "1" } }));
    await expect(ask()).rejects.toMatchObject({ status: 502 });
  });
});

describe("aiAccess", () => {
  it("is direct when nothing is set, as before the setting existed", () => {
    expect(aiAccess({ ANTHROPIC_API_KEY: "a" })).toEqual({ provider: "direct", access: "a" });
  });

  it("needs only OpenRouter's key on that route, and ignores the others", () => {
    expect(aiAccess({ AI_PROVIDER: "openrouter", OPENROUTER_API_KEY: "o" })).toEqual({ provider: "openrouter", access: { openRouterKey: "o" } });
  });

  it("throws on a missing key or a misspelt value rather than taking the other route", () => {
    const both = { ANTHROPIC_API_KEY: "a", OPENROUTER_API_KEY: "o" };
    expect(() => aiAccess({ AI_PROVIDER: "openrouter", ANTHROPIC_API_KEY: "a" })).toThrow(/OPENROUTER_API_KEY is not set/);
    expect(() => aiAccess({ AI_PROVIDER: "direct", OPENROUTER_API_KEY: "o" })).toThrow(/ANTHROPIC_API_KEY is not set/);
    for (const AI_PROVIDER of ["OpenRouter", "open-router", ""]) expect(() => aiAccess({ ...both, AI_PROVIDER })).toThrow(/neither/);
  });
});
