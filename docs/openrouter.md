# One key: every model call through OpenRouter

`AI_PROVIDER` on each capability Worker picks the route of every model call:

| | `openrouter` (Moje krev and the demos) | `direct` (the way back) |
|---|---|---|
| Secrets | `OPENROUTER_API_KEY` | `ANTHROPIC_API_KEY`, and `GEMINI_API_KEY` in the extractor |
| Claude runs at | Amazon, or Google when Amazon does not answer | Anthropic |
| Second photo reader | GPT-6 Luna, at Microsoft | Gemini 3.8 Flash, at Google |
| Kept after the answer | nothing, as a rule (below) | briefly, for abuse checks |

It is one setting: `PHOTO_READERS`, `MODEL_*` and `MAP_MODE` mean the same on
both routes and stay as they are. A missing key or a misspelt value answers 503
`ai_not_configured` before a page is counted. It never falls back to the other
route, because the privacy copy names companies from this setting. Unset means
`direct`.

The help-desk triage (`workers/portal/src/triage.ts`) runs on Cloudflare's own
Workers AI binding. It needs no key and is not part of this.

## The rule for health data

OpenRouter's [data processing agreement](https://openrouter.ai/data-processing-agreement),
section 2(f), takes health data only when, for each request: routing is
zero-retention only, prompt logging is off, "Temporary Output Storage" is
disabled, and no web search, plugin or hosted tool is used.

| Condition | Where it is met |
|---|---|
| Zero-retention routing | `provider.zdr: true` on every request, stamped by `openRouterBody` (`packages/agent/core/src/openrouter.ts`); and a guardrail on the two keys that also excludes "Safety Retention" endpoints |
| No hosted tools or plugins | `openRouterBody` throws on them |
| Prompt logging off, no data discount | account settings, readable with the management key: `GET /api/v1/workspaces`, `is_observability_io_logging_enabled` and `is_data_discount_logging_enabled` both `false` (2026-12-27). Look again before the switch |
| Temporary Output Storage disabled | account setting or a written notice to OpenRouter; the public documentation does not say where the setting is (searched 2026-12-25). **Open**: this condition is not confirmed. The operator knows and decided on 2026-12-27 to switch Moje krev anyway; the privacy page says that answers may be kept for up to 48 hours, and so does the demo's upload copy (`answerStorageNote`) |

`tests/guards/openrouter-zdr.test.ts` drives every model path of both Workers
over a stubbed network, retries and streams included, and fails if one request
leaves without the stamp, for another host, or with another key.

`only` pins the companies that may run each model, so OpenRouter cannot move a
page to one the privacy page does not name; the same guard ties the two lists
together. `order` tries Amazon first because the prompt cache belongs to the
host: over 8 pages it was read 7 times, against 4–6 with free routing and 1–3
with Google first.

What OpenRouter still does: it keeps metadata without content, sorts a small
sample of requests by topic anonymously, and may keep content that an automatic
check flags as suspected child-abuse material
([data collection](https://openrouter.ai/docs/guides/privacy/data-collection),
[ZDR](https://openrouter.ai/docs/guides/features/zdr)). The privacy page says so.

## The second photo reader

Gemini cannot sit there: every Gemini endpoint on OpenRouter is "Safety
Retention" — Google may keep flagged prompts for up to 90 days — so under the
guardrail it answers 404. The seat needs a reader from another vendor than the
first one (docs/lab-adaptability.md), on a host that keeps nothing.

Measured 2026-12-25 on 11 readable pages (nine public sample sheets, two
synthetic scans, 173 scored rows). First reader Sonnet 5.5, `pairStats` of
bench:adapt:

| second reader | confirmed | flagged | uncaught | digit errors alone | s / page | $ / page |
|---|---|---|---|---|---|---|
| Gemini 3.8 Flash (direct, stored reads of 2026-10-19) | 173 | 0 | 0 | 0 | 13.3 | 0.0091 |
| **GPT-6 Luna** | 169 | 7 | 0 | 0 | 11.0 | 0.0017 |
| Haiku 5.5 | 172 | 1 | 0 | 0 | 8.3 | 0.0018 |
| GPT-6.1 Terra | 171 | 2 | 0 | 1 (0,95 → 4,55) | 8.7 | 0.0154 |
| Mistral 5 Flash, low effort | 160 | 24 | 0 | 0 | 15.3 | 0.0024 |

Through the app's own `reconcile` and review rules the difference is smaller:
9 of 192 rows to check with Luna, 7 with Gemini, none uncaught.

On readable pages every candidate looks fine, because Sonnet makes no mistakes
there to catch. So the same sheets were degraded
(`tests/bench/degrade_sheets.py`) until it did — 8 barely legible photos, 17
value errors by Sonnet:

| second reader | confirmed | flagged | **uncaught** | caught |
|---|---|---|---|---|
| **GPT-6 Luna** | 34 | 171 | **0** | 58 |
| Haiku 5.5 | 94 | 118 | **7** | 37 |

Haiku is the better reader of the two and the worse witness: it wrote 7 of
Sonnet's 17 wrong numbers digit for digit (HDL 1,54 → 1,04, leukocytes
8,1 → 6,1). Two readers from one vendor misread alike, which is what this seat
exists to prevent.

Between the two, on 24 dark, glaring and soft photos: Luna made no digit error
on the dark and glaring ones and 7 on the soft ones, where it also failed two of
eight pages. A failed second read leaves the page unconfirmed, not wrong.

Also tried on five pages and dropped: Grok 4.7 (9 value errors on three pages,
two pages cut off, 30–60 s), Gemma 4 31B and Mistral Large 2512 (28 and 11 value
errors). Mistral Large 4 was cut off on two of nine sheets.

Not measured: the 133-photo corpus of real reports, which stays on Ondřej's
machine, and Gemini on the degraded photos.

## The rest, through OpenRouter against direct

| Call | Direct | OpenRouter |
|---|---|---|
| Text page, Sonnet 5.5 (8 synthetic, 52 rows) | 52/52, 5.3 s | 52/52, 4.5 s |
| Text page, Haiku 4.5 (same) | 52/52, 4.9 s | 52/52, 2.9 s |
| Image page, Sonnet 5.5 (3 sheets, 89 rows) | 88/88 scored, 15.7 s, $0.045 | 88/88, 16.4 s, $0.048 |
| Mapping, `codes-retry` (held-out / urine twins / public misses) | 131/133, 9/9, 11/11 | 134/134, 9/9, 11/11, none wrong |
| Chat with tools, Sonnet 5 (3 eval cases) | pass | 15/15 pass, $0.012–0.024 an answer |

OpenRouter charges the vendors' list prices per token, so one price table
serves both routes; its fee is on buying credits.

## Switching

An app from before this change would name Anthropic and Google over a deployment
that sends pages elsewhere. So the app that can name the new companies has to be
live before the extractor uses them; the new app over the old extractor names
every company, which is allowed.

**Moje krev**, where a merge into main goes live and uploads the extractor
*first* (`release:moje-krev`), takes two merges:

1. This change with `"AI_PROVIDER": "direct"` in
   `workers/portal-extract/wrangler.jsonc`. No new secret is needed and pages
   go where they went before. `/api/processors` then says
   `"aiProvider":"direct"` and the privacy page names Anthropic and Google.
2. The account conditions of the table above, looked at again: prompt logging
   and data discount off, Temporary Output Storage off (setting or written
   notice; for the switch of 2026-12-27 left open, see the table). Then `npx wrangler secret put OPENROUTER_API_KEY -c workers/portal-extract/wrangler.jsonc`.
   Unused until step 4.
3. The e-mail to every account, which section 10 of the privacy page promises.
   It names the day and carries the new text: until step 4 the page shows the
   old one. (Left out for the switch of 2026-12-27: the operator approved the
   text and decided that nobody has to be told separately.)
4. A second change: `"AI_PROVIDER": "openrouter"` and the new `LEGAL_VERSION`
   (`apps/portal/src/ui/legal.tsx`). The page renders the companies from the
   extractor's answer, so its text changes with the extractor, not after it;
   only the date on top follows with the app, the last of the three uploads.
   Without the secret of step 2 no page can be read (503).

**The demos** go up by hand; a merge does not deploy them. First
`npx wrangler secret put OPENROUTER_API_KEY` with `-c workers/agent/wrangler.jsonc`
and with `-c workers/extract/wrangler.jsonc`, then `npm run deploy:demos`. It
stops if a key is missing, and uploads the two apps before the two Workers, for
the reason above. Not `npm run deploy`: it uploads the apps last, and creates
the Worker `csm-portal`. The older shells (`bloodwork-chat-a`, `-r1` to `-r3`,
`csm-portal-a` to `-c`) use the same agent and move with it.

Both Workers hold the same key, and it has a monthly limit below the ledger's
ceilings. So one busy demo can use up the month for the others: accepted on
purpose, because the limit is what bounds the bill on a public page. When it is
reached, OpenRouter answers 403, and chat and upload say that the demo has used
up its budget, until the next month. (`/api/status` does not know: its ledger
still has room.)

Back: the direct secrets have to be on the Workers (they stay there after a
switch); set `AI_PROVIDER` to `"direct"` in
`workers/{agent,extract,portal-extract}/wrangler.jsonc` (or
`--var AI_PROVIDER:direct` on the deploy) and deploy. The privacy copy follows
by itself.

Running the paid suites on this route:
`AI_PROVIDER=openrouter OPENROUTER_API_KEY=… npm run test:live` (or `eval`), and
the `or_*` arms of `bench:adapt`.
