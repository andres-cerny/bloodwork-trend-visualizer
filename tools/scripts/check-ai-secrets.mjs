#!/usr/bin/env node
/**
 * Refuse to deploy the demos' Workers onto an AI route whose key is not there.
 *
 * `AI_PROVIDER` is in wrangler.jsonc, the key is a secret on the live Worker,
 * and nothing ties the two together: with "openrouter" and no
 * OPENROUTER_API_KEY the deploy succeeds and every AI route answers 503. So
 * this asks each Worker for the names of its secrets (never the values) before
 * the first upload of `npm run deploy:demos`.
 *
 *   node tools/scripts/check-ai-secrets.mjs
 *
 * It needs Workers read access on the Cloudflare token. A check that cannot
 * see is not a check that passed: an unreadable answer stops the deploy.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CONFIGS = ["workers/agent/wrangler.jsonc", "workers/extract/wrangler.jsonc"];

/** The secret names a Worker needs for the route its config names. */
export function needed(config) {
  const text = config.replace(/^\s*\/\/.*$/gm, "");
  const provider = /"AI_PROVIDER":\s*"([^"]*)"/.exec(text)?.[1] ?? "direct";
  if (provider === "openrouter") return ["OPENROUTER_API_KEY"];
  if (provider !== "direct") throw new Error(`AI_PROVIDER "${provider}" is neither openrouter nor direct`);
  return /"PHOTO_READERS":\s*"[^"]*gemini/.test(text) ? ["ANTHROPIC_API_KEY", "GEMINI_API_KEY"] : ["ANTHROPIC_API_KEY"];
}

/** What is missing, given the names wrangler reports. */
export const missing = (config, names) => needed(config).filter((n) => !names.includes(n));

function main() {
  let ok = true;
  for (const path of CONFIGS) {
    const out = execFileSync("npx", ["wrangler", "secret", "list", "-c", path], { cwd: ROOT, encoding: "utf-8" });
    const names = JSON.parse(out).map((s) => s.name);
    const gone = missing(readFileSync(`${ROOT}/${path}`, "utf-8"), names);
    console.log(gone.length ? `✗ ${path}: ${gone.join(", ")} is not set. npx wrangler secret put ${gone[0]} -c ${path}` : `✓ ${path}: the key for its AI route is set`);
    ok &&= gone.length === 0;
  }
  if (!ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
