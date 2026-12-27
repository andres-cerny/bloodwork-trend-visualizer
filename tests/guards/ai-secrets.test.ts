/**
 * The check that runs before the demos' first upload (`npm run deploy:demos`):
 * a Worker whose config names a route must hold that route's key, or every AI
 * route answers 503 on a deploy that reported success.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { missing, needed } from "../../tools/scripts/check-ai-secrets.mjs";

const agent = readFileSync("workers/agent/wrangler.jsonc", "utf-8");
const extract = readFileSync("workers/extract/wrangler.jsonc", "utf-8");
const direct = (config: string) => config.replace('"AI_PROVIDER": "openrouter"', '"AI_PROVIDER": "direct"');

describe("the AI key each demo Worker needs", () => {
  it("is OpenRouter's alone, as both configs stand", () => {
    expect([needed(agent), needed(extract)]).toEqual([["OPENROUTER_API_KEY"], ["OPENROUTER_API_KEY"]]);
  });

  it("is the vendors' own on the way back, Google's only where a Gemini pair reads", () => {
    expect(needed(direct(agent))).toEqual(["ANTHROPIC_API_KEY"]);
    expect(needed(direct(extract))).toEqual(["ANTHROPIC_API_KEY", "GEMINI_API_KEY"]);
  });

  it("is reported missing when the Worker does not have it, whatever else it has", () => {
    expect(missing(agent, ["ANTHROPIC_API_KEY", "SESSION_SECRET"])).toEqual(["OPENROUTER_API_KEY"]);
    expect(missing(agent, ["OPENROUTER_API_KEY"])).toEqual([]);
  });

  it("does not read a setting out of a comment, and stops on a misspelt one", () => {
    expect(needed('// "AI_PROVIDER": "openrouter"\n"vars": {}')).toEqual(["ANTHROPIC_API_KEY"]);
    expect(() => needed('"AI_PROVIDER": "openruoter"')).toThrow(/openruoter/);
  });
});
