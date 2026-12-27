/**
 * Who processes a page — said by the deployment, not from memory.
 *
 * Both apps' privacy copy used to name its processors as literal text. That
 * made the promise falsifiable by configuration: `workers/portal-extract` is
 * config over the extractor's code, so a secret and a var would send redacted
 * page images of real family data to another company while the page still named
 * Anthropic alone, with nothing failing and nothing warning
 * (docs/security-review-gemini.md, finding 1).
 *
 * `/api/status` reports the route (`aiProvider`) and the pair that actually
 * runs (`photoReaders`), so the sentences are rendered from them. A notice
 * driven by the deployment cannot be falsified by a config flip.
 *
 * **Not knowing says more, never less.** While the status request is in
 * flight, or when it fails, these answer with the broader set. Naming a
 * processor that turns out to be idle is an over-disclosure and ages safely;
 * the other direction is a false statement to a patient about where their
 * medical record went, and there is no small version of that.
 *
 * The companies behind OpenRouter are the hosts its requests are pinned to
 * (`OPENROUTER_MODELS`, packages/agent/core); tests/guards/openrouter-zdr.test.ts
 * fails when a host is added there and not named here.
 */

/** What `/api/status` says about the model calls; every field may be missing. */
export interface Processors {
  /** "openrouter" or "direct". */
  aiProvider?: string | null;
  /** The pair that reads page images, e.g. "sonnet+gpt". */
  photoReaders?: string | null;
}

/** Whether pages may go to Anthropic's own API. */
export const sendsToAnthropic = (p: Processors): boolean => p.aiProvider !== "openrouter";

/** Whether pages may go through OpenRouter, and so to Amazon's or Google's servers. */
export const sendsToOpenRouter = (p: Processors): boolean => p.aiProvider !== "direct";

/**
 * The pairs whose two readers are both Claude. An allowlist rather than a
 * search for "gemini" or "gpt", so the failing direction is the safe one: a
 * pair added later, or a value nobody here recognises, discloses more.
 */
const CLAUDE_ONLY: ReadonlySet<string> = new Set(["sonnet+haiku"]);
const secondVendor = (p: Processors) => typeof p.photoReaders !== "string" || !CLAUDE_ONLY.has(p.photoReaders);

/** Whether page images may go to Google's Gemini API — the direct route only. */
export const sendsToGoogle = (p: Processors): boolean => sendsToAnthropic(p) && secondVendor(p);

/** Whether page images may go to Microsoft's servers — through OpenRouter only. */
export const sendsToMicrosoft = (p: Processors): boolean => sendsToOpenRouter(p) && secondVendor(p);

/**
 * The processor clause, preposition included — the one part of the privacy
 * copy that varies with the deployment, so it varies in exactly one place.
 * "Fotografie a skeny": every page read as an image, which a scanned PDF is too.
 * The direct route keeps the sentence its users have been shown ("fotografií")
 * word for word; new wording arrives with a new version of the page.
 */
export function processorPhrase(p: Processors): string {
  const anthropic = sendsToAnthropic(p) ? "na Anthropic API" : null;
  const openRouter = sendsToOpenRouter(p) ? "přes společnost OpenRouter na servery Amazonu nebo Googlu" : null;
  const google = sendsToGoogle(p) ? "na Google Gemini API" : null;
  const microsoft = sendsToMicrosoft(p) ? "na servery Microsoftu" : null;
  const text = [anthropic, openRouter].filter(Boolean).join(", nebo ");
  const image = [google, microsoft].filter(Boolean).join(", nebo ");
  const pages = sendsToOpenRouter(p) ? "u fotografií a skenů" : "u fotografií";
  return image ? `${text}, ${pages} také ${image}` : text;
}

/**
 * What the providers actually commit to, on the direct route.
 *
 * This read „data neukládají ani na nich netrénují" — they neither store nor
 * train. Only the second half is a published commitment: both vendors say paid
 * traffic is not trained on, and both retain inputs briefly for abuse
 * monitoring. The weaker sentence is the true one, and it is a factual claim
 * to a patient about their medical records, so it says only what is true.
 */
export const RETENTION_NOTE =
  "Na datech se netrénuje; u zpracovatele se uchovávají jen krátkodobě kvůli kontrole zneužití.";

/**
 * The same through OpenRouter, where every request is routed to zero-retention
 * endpoints only: "no routine storage of prompts or responses after
 * processing", no training, and one stated exception — "content flagged as
 * potential CSAM may be retained for human review, reporting, and preservation
 * where required by law" (openrouter.ai/docs/guides/features/zdr and
 * /docs/guides/privacy/data-collection, read 2026-12-27). It speaks of the
 * servers that run the models; what OpenRouter itself may keep is in its bullet
 * on the privacy page. `FLAGGED_CONTENT` is shared so both say it one way.
 */
export const FLAGGED_CONTENT =
  "obsah, který automatická kontrola OpenRouteru označí jako možné zobrazení sexuálního zneužívání dětí";
export const RETENTION_NOTE_OPENROUTER =
  `Modely se na datech netrénují a servery, na kterých běží, je po zpracování běžně neukládají; výjimkou je ${FLAGGED_CONTENT}.`;

/**
 * What OpenRouter itself may keep, for the demo's upload copy. Moje krev says
 * it in OpenRouter's bullet on its privacy page; the demo has no such page.
 * Switching this storage off is not confirmed (docs/openrouter.md), so the
 * copy says that it may happen. Empty where nothing goes through OpenRouter.
 */
export const answerStorageNote = (p: Processors): string =>
  sendsToOpenRouter(p)
    ? " OpenRouter může mít odpověď modelu (přepsané hodnoty, jméno i rodné číslo, pokud na stránce jsou) dočasně uloženou, nejdéle 48 hodin."
    : "";

/**
 * The stronger sentence only when the deployment says it runs that way; when
 * it does not say, the direct route's sentence and OpenRouter's exception too.
 */
export const retentionNote = (p: Processors): string => {
  if (p.aiProvider === "openrouter") return RETENTION_NOTE_OPENROUTER;
  return sendsToOpenRouter(p) ? `${RETENTION_NOTE} Přes OpenRouter může být ponechán i ${FLAGGED_CONTENT}.` : RETENTION_NOTE;
};
