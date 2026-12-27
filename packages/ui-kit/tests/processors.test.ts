/**
 * The privacy copy's variable clauses: who processes a page, and what is kept.
 *
 * Both apps used to name their processors as literal text, so two commands on
 * a deployment — a secret and a var — could send page images of real medical
 * records to a second vendor while the page still named only the first
 * (docs/security-review-gemini.md, finding 1). The clauses are rendered from
 * `/api/status` instead, and the rule that makes that safe is the one pinned
 * hardest here: **not knowing must say more, never less.**
 */
import { describe, expect, it } from "vitest";
import {
  answerStorageNote,
  FLAGGED_CONTENT,
  processorPhrase,
  RETENTION_NOTE,
  RETENTION_NOTE_OPENROUTER,
  retentionNote,
  sendsToAnthropic,
  sendsToGoogle,
  sendsToMicrosoft,
  sendsToOpenRouter,
  type Processors,
} from "../src/processors";

/** The companies whose names appear, in a fixed order. */
const named = (p: Processors) => {
  const s = processorPhrase(p);
  return ["Anthropic", "OpenRouter", "Googl", "Amazon", "Microsoft", "Gemini"].filter((n) => s.includes(n));
};

describe("who is named", () => {
  it("each configuration names the companies it reaches and no other", () => {
    expect(processorPhrase({ aiProvider: "direct", photoReaders: "sonnet+gemini" })).toBe(
      "na Anthropic API, u fotografií také na Google Gemini API",
    );
    expect(processorPhrase({ aiProvider: "direct", photoReaders: "sonnet+haiku" })).toBe("na Anthropic API");
    expect(processorPhrase({ aiProvider: "openrouter", photoReaders: "sonnet+gpt" })).toBe(
      "přes společnost OpenRouter na servery Amazonu nebo Googlu, u fotografií a skenů také na servery Microsoftu",
    );
    expect(processorPhrase({ aiProvider: "openrouter", photoReaders: "sonnet+haiku" })).toBe(
      "přes společnost OpenRouter na servery Amazonu nebo Googlu",
    );
  });

  // A page that cannot reach /api/status is in exactly the state where it
  // knows least, and over-disclosure ages safely where under-disclosure is a
  // false promise about a medical record. An extractor from before this field
  // existed answers without `aiProvider`, which is the same state.
  it("names every company while the status is loading, failed or unrecognised", () => {
    const everyone = ["Anthropic", "OpenRouter", "Googl", "Amazon", "Microsoft", "Gemini"];
    for (const p of [{}, { aiProvider: null, photoReaders: null }, { photoReaders: "sonnet+gemini" }, { aiProvider: "azure" }, { aiProvider: "" }]) {
      expect(named(p), JSON.stringify(p)).toEqual(everyone);
    }
  });

  it("an unknown pair counts as one that reaches a second vendor", () => {
    for (const photoReaders of [null, undefined, "", "sonnet+opus"]) {
      expect(sendsToGoogle({ aiProvider: "direct", photoReaders })).toBe(true);
      expect(sendsToMicrosoft({ aiProvider: "openrouter", photoReaders })).toBe(true);
    }
  });

  it("the routes do not leak into each other", () => {
    const or = { aiProvider: "openrouter", photoReaders: "sonnet+gpt" };
    const direct = { aiProvider: "direct", photoReaders: "sonnet+gemini" };
    expect([sendsToAnthropic(or), sendsToGoogle(or), sendsToOpenRouter(or), sendsToMicrosoft(or)]).toEqual([false, false, true, true]);
    expect([sendsToAnthropic(direct), sendsToGoogle(direct), sendsToOpenRouter(direct), sendsToMicrosoft(direct)]).toEqual([true, true, false, false]);
  });
});

describe("what is kept", () => {
  // It read „data neukládají" — they do not store. On the direct route neither
  // vendor publishes that commitment; what both publish is that paid traffic
  // is not trained on, and both retain inputs briefly for abuse monitoring.
  it("on the direct route claims training, not storage", () => {
    expect(retentionNote({ aiProvider: "direct" })).toBe(RETENTION_NOTE);
    expect(RETENTION_NOTE).toContain("netrénuje");
    expect(RETENTION_NOTE).not.toMatch(/neuklád|neuchováv/);
  });

  it("says what OpenRouter may keep unless the deployment says nothing goes there", () => {
    expect(answerStorageNote({ aiProvider: "direct" })).toBe("");
    for (const p of [{ aiProvider: "openrouter" }, {}, { aiProvider: null }]) expect(answerStorageNote(p)).toContain("nejdéle 48 hodin");
  });

  it("claims no storage only when the deployment says it runs through OpenRouter, and with the exception", () => {
    expect(retentionNote({ aiProvider: "openrouter" })).toBe(RETENTION_NOTE_OPENROUTER);
    expect(RETENTION_NOTE_OPENROUTER).toMatch(/běžně neukládají; výjimkou/);
    expect(RETENTION_NOTE_OPENROUTER).toContain(FLAGGED_CONTENT);
    for (const p of [{}, { aiProvider: null }, { aiProvider: "azure" }]) {
      expect(retentionNote(p)).toContain(RETENTION_NOTE);
      expect(retentionNote(p)).toContain(FLAGGED_CONTENT);
      expect(retentionNote(p)).not.toMatch(/neuklád/);
    }
  });
});
