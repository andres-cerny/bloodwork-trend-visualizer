/**
 * The check that runs before the demos' first upload (`npm run deploy:demos`):
 * a Worker whose config names a route must hold that route's key, or every AI
 * route answers 503 on a deploy that reported success.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { missing, needed } from "../../tools/scripts/check-ai-secrets.mjs";

/** Made up, so that switching a real config back cannot turn this red. */
const agent = (provider: string) => `{ "vars": { "AI_PROVIDER": "${provider}" } }`;
const extract = (provider: string) => `{ "vars": { "AI_PROVIDER": "${provider}", "PHOTO_READERS": "sonnet+gemini" } }`;

describe("the AI key each demo Worker needs", () => {
  it("is OpenRouter's alone on that route", () => {
    expect([needed(agent("openrouter")), needed(extract("openrouter"))]).toEqual([["OPENROUTER_API_KEY"], ["OPENROUTER_API_KEY"]]);
  });

  it("can be read out of both real configs, whichever route they name", () => {
    for (const w of ["agent", "extract"]) {
      const config = readFileSync(`workers/${w}/wrangler.jsonc`, "utf-8");
      const provider = /^\s*"AI_PROVIDER": "(\w+)"/m.exec(config)?.[1];
      expect(needed(config)).toContain(provider === "openrouter" ? "OPENROUTER_API_KEY" : "ANTHROPIC_API_KEY");
    }
  });

  it("is the vendors' own on the way back, Google's only where a Gemini pair reads", () => {
    expect(needed(agent("direct"))).toEqual(["ANTHROPIC_API_KEY"]);
    expect(needed(extract("direct"))).toEqual(["ANTHROPIC_API_KEY", "GEMINI_API_KEY"]);
  });

  it("is reported missing when the Worker does not have it, whatever else it has", () => {
    expect(missing(agent("openrouter"), ["ANTHROPIC_API_KEY", "SESSION_SECRET"])).toEqual(["OPENROUTER_API_KEY"]);
    expect(missing(agent("openrouter"), ["OPENROUTER_API_KEY"])).toEqual([]);
  });

  it("does not read a setting out of a comment, and stops on a misspelt one", () => {
    expect(needed('// "AI_PROVIDER": "openrouter"\n"vars": {}')).toEqual(["ANTHROPIC_API_KEY"]);
    expect(() => needed('"AI_PROVIDER": "openruoter"')).toThrow(/openruoter/);
  });
});
