/**
 * Which key a paid suite spends, chosen the way the Workers choose it:
 * `AI_PROVIDER=openrouter` with OPENROUTER_API_KEY, otherwise ANTHROPIC_API_KEY.
 * Null when that key is not there, and the suite skips.
 */
import { aiAccess, type AiAccess } from "@bw/agent-core";

export function liveAccess(): AiAccess | null {
  try {
    return aiAccess(process.env).access;
  } catch {
    return null;
  }
}
