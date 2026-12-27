/**
 * The scheduled check: is the app up, is the extractor up, how much has it
 * spent — and a line in Telegram when the answer changes.
 *
 * Runs every 15 minutes from the cron trigger in wrangler.jsonc. Three
 * questions, each answered from what a Worker can actually see:
 *
 *   1. The shell, through the SHELL service binding. GET `/` and
 *      `/api/processors` — the second goes shell → this worker, so a 200
 *      there is the API answering, not a static page. (It answers 200 without
 *      the extractor too; that one has its own question below.)
 *      Anything but 200 on either is „aplikace neodpovídá".
 *      Not over the public address: a Worker that fetches a workers.dev
 *      address of its own account gets 404, error 1042, from Cloudflare.
 *      This check did until 2026-12-27, and from 2026-12-15 it said „down"
 *      about an app that was up. What a binding cannot see is the public
 *      address itself (DNS, the workers.dev route switched off); that takes
 *      a check from outside Cloudflare.
 *   2. The extractor, directly, through the service binding's /api/status.
 *      Unreachable or non-200 is „extraktor neodpovídá".
 *   3. The extractor's spend, out of the same /api/status — its `budget` is
 *      the capability ledger, spend and ceiling. This worker has the ledger's
 *      KV bound too (BUDGET, for the per-person counters), but reading the
 *      extractor's shards here would restate @bw/gate's key scheme in a
 *      second place; asking the worker that owns them is the honest way.
 *
 * One failed answer is not an outage: what fails is asked again after a few
 * seconds, and only the second answer counts.
 *
 * No alert storm. Up/down is remembered in KV and only a change posts — a
 * down line once, then a recovery line once. A spend threshold (80 %, then
 * 100 %) posts once per calendar month; the memory of that is in KV with a
 * two-month expiry. The state lives in the BUDGET namespace under `ops_`
 * keys rather than a new namespace: it is a handful of small counters of
 * the same kind that already live there (`pages_<sid>`, `user_spend_*`),
 * and PAGES is the person's images — nothing but a page belongs in it.
 *
 * The D1 export is not something a Worker can do or see; the handoff says
 * how it runs from Ondřej's machine. Without the Telegram secrets every
 * check still runs and logs its result.
 */
import { SQL } from "./db";
import { pruneEvents } from "./events";
import { notify, type TelegramEnv } from "./telegram";
import { triage, formatTriage, type TriageEnv } from "./triage";

export interface WatchEnv extends TelegramEnv, TriageEnv {
  DB: D1Database;
  BUDGET: KVNamespace;
  EXTRACT: Fetcher;
  TELEGRAM_OPS_CHAT?: string;
  /** The app shell (Worker moje-krev). Unbound skips the app check. */
  SHELL?: Fetcher;
}

/** Spend thresholds, in percent of the extractor's ceiling, each posted once a month. */
export const SPEND_THRESHOLDS = [80, 100] as const;

const STATE_KEY = (what: "app" | "extract") => `ops_state_${what}`;
const ALERTED_KEY = (month: string, pct: number) => `ops_budget_alerted_${month}_${pct}`;
/** A month's threshold memory outlives the month by a margin, then goes. */
const ALERTED_TTL = 62 * 86400;
const TIMEOUT_MS = 15_000;
/** The pause before a failed question is asked a second time. */
const RETRY_MS = 5_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type UpDown = "up" | "down";

export interface WatchReport {
  app: UpDown | "skipped";
  extract: UpDown;
  /** Spend as a percentage of the ceiling, or null when the extractor did not say. */
  spendPct: number | null;
  /** Every line posted (or logged) this run, in order. */
  posted: string[];
  /** Events older than thirty days, deleted this run. */
  pruned: number;
  /** Help-desk messages answered more than twelve months ago, deleted this run. */
  prunedMessages: number;
}

/** How long an answered help-desk message is kept — the privacy page's sentence. */
export const MESSAGE_RETENTION_MONTHS = 12;

/** The ISO instant before which an answered message is forgotten. */
export function messageCutoff(now: Date): string {
  const d = new Date(now.getTime());
  d.setUTCMonth(d.getUTCMonth() - MESSAGE_RETENTION_MONTHS);
  return d.toISOString();
}

const czUsd = (n: number) => n.toLocaleString("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** GET one path of a bound Worker; null when it did not answer. The host is never looked up. */
async function ask(worker: Fetcher, path: string): Promise<Response | null> {
  try {
    return await worker.fetch(new Request(`https://watch.internal${path}`, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) }));
  } catch {
    return null;
  }
}

/** The same, asked once more after a pause when the first answer is not a 200. */
async function askTwice(worker: Fetcher, path: string, wait: (ms: number) => Promise<void>): Promise<Response | null> {
  const first = await ask(worker, path);
  if (first?.status === 200) return first;
  await wait(RETRY_MS);
  return ask(worker, path);
}

/** The status alone; the body is dropped unread. */
async function statusOf(res: Response | null): Promise<number> {
  await res?.body?.cancel().catch(() => {});
  return res?.status ?? 0;
}

const said = (status: number) => (status === 0 ? "bez odpovědi" : String(status));

/** Post to the ops chat when the state changed; remember the new state. */
async function transition(env: WatchEnv, what: "app" | "extract", now: UpDown, down: string, up: string, report: WatchReport): Promise<void> {
  const before = ((await env.BUDGET.get(STATE_KEY(what))) as UpDown | null) ?? "up";
  if (before === now) return;
  await env.BUDGET.put(STATE_KEY(what), now);
  const line = now === "down" ? down : up;
  report.posted.push(line);
  await notify(env, env.TELEGRAM_OPS_CHAT, line);
  if (now === "down") {
    const guess = await triage(env, { kind: "ops", text: line, userHash: null, extractor: null });
    if (guess) {
      const t = formatTriage(guess);
      report.posted.push(t);
      await notify(env, env.TELEGRAM_OPS_CHAT, t);
    }
  }
}

export async function runWatch(env: WatchEnv, now = new Date(), wait = sleep): Promise<WatchReport> {
  const report: WatchReport = { app: "skipped", extract: "up", spendPct: null, posted: [], pruned: 0, prunedMessages: 0 };

  // 1. The shell, end to end.
  if (env.SHELL) {
    const app = env.SHELL;
    const [shell, chain] = await Promise.all(["/", "/api/processors"].map(async (path) => statusOf(await askTwice(app, path, wait))));
    report.app = shell === 200 && chain === 200 ? "up" : "down";
    await transition(
      env,
      "app",
      report.app,
      `Moje krev — aplikace neodpovídá: GET / → ${said(shell)}, GET /api/processors → ${said(chain)}.`,
      `Moje krev — aplikace zase odpovídá (GET / → 200, GET /api/processors → 200).`,
      report,
    );
  } else {
    console.log("watch: SHELL not bound, the shell is not probed");
  }

  // 2. The extractor, and 3. its spend, from one answer.
  const res = await askTwice(env.EXTRACT, "/api/status", wait);
  const status = res?.status ?? 0;
  report.extract = status === 200 ? "up" : "down";
  await transition(
    env,
    "extract",
    report.extract,
    `Moje krev — extraktor neodpovídá: GET /api/status → ${said(status)}.`,
    `Moje krev — extraktor zase odpovídá (GET /api/status → 200).`,
    report,
  );

  if (res && status === 200) {
    const data = (await res.json().catch(() => ({}))) as { budget?: { spentUsd?: number; budgetUsd?: number; frozen?: boolean } };
    const spent = data.budget?.spentUsd;
    const limit = data.budget?.budgetUsd;
    if (typeof spent === "number" && typeof limit === "number" && limit > 0) {
      const pct = (spent / limit) * 100;
      report.spendPct = Math.round(pct * 10) / 10;
      const month = now.toISOString().slice(0, 7);
      for (const threshold of SPEND_THRESHOLDS) {
        if (pct < threshold) continue;
        const key = ALERTED_KEY(month, threshold);
        if (await env.BUDGET.get(key)) continue;
        await env.BUDGET.put(key, now.toISOString(), { expirationTtl: ALERTED_TTL });
        const line =
          threshold >= 100
            ? `Moje krev — extraktor je zamrzlý: útrata ${czUsd(spent)} z ${czUsd(limit)} USD. Každé nahrání teď odpovídá „společný limit je vyčerpán". Ledger se sám nenuluje — docs/moje-krev-handoff.md, „Ledger extraktoru".`
            : `Moje krev — útrata extraktoru ${czUsd(spent)} z ${czUsd(limit)} USD (${Math.floor(pct)} %). Nový účet stojí nejvýš 1,50 USD; při 100 % nahrávání zamrzne pro všechny.`;
        report.posted.push(line);
        await notify(env, env.TELEGRAM_OPS_CHAT, line);
        const guess = await triage(env, {
          kind: "ops",
          text: line,
          userHash: null,
          extractor: { status, spentUsd: spent, budgetUsd: limit, frozen: data.budget?.frozen ?? pct >= 100 },
        });
        if (guess) {
          const t = formatTriage(guess);
          report.posted.push(t);
          await notify(env, env.TELEGRAM_OPS_CHAT, t);
        }
      }
    }
  }

  // Housekeeping that rides along: the events table forgets its month, and
  // the help desk forgets a message a year after it was answered — the
  // privacy page's „do odpovědi a 12 měsíců po ní". An unanswered message
  // is never touched: it is still someone waiting.
  try {
    report.pruned = await pruneEvents(env, Math.floor(now.getTime() / 1000));
  } catch (e) {
    console.error(`watch: events not pruned: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200));
  }
  try {
    const r = await env.DB.prepare(SQL.pruneAnsweredMessages).bind(messageCutoff(now)).run();
    report.prunedMessages = r.meta?.changes ?? 0;
  } catch (e) {
    console.error(`watch: messages not pruned: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200));
  }

  console.log(JSON.stringify({ watch: { app: report.app, extract: report.extract, spendPct: report.spendPct, posted: report.posted.length, pruned: report.pruned, prunedMessages: report.prunedMessages } }));
  return report;
}
