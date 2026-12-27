/**
 * The model client and the usage numbers every call reports.
 *
 * Both capabilities need these — extraction prices two reads per page, the
 * agent prices one answer per turn — so they sit in agent-core rather than
 * being duplicated or re-exported through the extractor.
 */
import Anthropic from "@anthropic-ai/sdk";

import { openRouterClient } from "./openrouter";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Non-zero once the tools+system prefix is long enough to cache. */
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function usageOf(u: Anthropic.Usage | undefined): Usage {
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
  };
}

/**
 * Whose key a call spends. A plain string is Anthropic's own key — the direct
 * path, exactly as it always was; the object goes through OpenRouter.
 */
export type AiAccess = string | { openRouterKey: string };

export type AiProvider = "openrouter" | "direct";

export interface AiEnv {
  /** "openrouter" or "direct" (Anthropic's and Google's own APIs). Unset means "direct". */
  AI_PROVIDER?: string;
  OPENROUTER_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
}

/**
 * The deployment's one setting, resolved — or a throw that names what is
 * wrong. A missing key or a misspelt value must stop the call: quietly taking
 * the other route would send a medical record to companies the privacy page,
 * which renders from this same setting, does not name.
 */
export function aiAccess(env: AiEnv): { provider: AiProvider; access: AiAccess } {
  const asked = env.AI_PROVIDER ?? "direct";
  if (asked === "openrouter") {
    if (!env.OPENROUTER_API_KEY) throw new Error("AI_PROVIDER is openrouter but OPENROUTER_API_KEY is not set");
    return { provider: "openrouter", access: { openRouterKey: env.OPENROUTER_API_KEY } };
  }
  if (asked === "direct") {
    if (!env.ANTHROPIC_API_KEY) throw new Error("AI_PROVIDER is direct but ANTHROPIC_API_KEY is not set");
    return { provider: "direct", access: env.ANTHROPIC_API_KEY };
  }
  throw new Error(`AI_PROVIDER "${asked}" is neither openrouter nor direct`);
}

// Three attempts total. A page that still fails is skipped and reported
// rather than sinking the whole report.
export function clientFor(access: AiAccess, maxRetries = 3): Anthropic {
  if (typeof access !== "string") return openRouterClient(access.openRouterKey, maxRetries);
  return new Anthropic({ apiKey: access, maxRetries });
}

/**
 * The provider refused for want of money: 402 without credit, or 403 when the
 * key's own limit is reached (OpenRouter: "Key limit exceeded"). A key may
 * have a monthly limit below the ledger's ceilings, so this is an ordinary end
 * of a month: it gets the ledger's answer (`budget_exhausted`), not "try again".
 */
export function outOfMoney(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return status === 402 || (status === 403 && /limit exceeded/i.test(String(e)));
}
