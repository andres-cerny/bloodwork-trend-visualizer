# Constraints

Things that look like ordinary code but will break something real if changed
without knowing why. Each has a test that fails if you get it wrong; where it
does not, that is noted.

## The parsing layer exists twice — keep it in step

`src/normalize.py` and `web/src/lib/normalize.ts` implement the same rules —
Python for the local pipeline, TypeScript so the browser can re-derive a
corrected value live. Two implementations of one specification drift silently,
and a drift here means the demo and the local tool disagree about what a
decimal means.

`tests/parity_cases.json` is read by **both** `tests/test_parity.py` and
`web/tests/parity.test.ts`. To change a parsing rule: edit the fixture first,
then make both implementations satisfy it. CI runs both.

## The PDF generators are font-locked

`scripts/make_demo_data.py` and `scripts/make_layout_fixtures.py` draw with a
DejaVu bundled at `assets/fonts/`, resolved from the repository and never from
the system. Their output is font-dependent — glyph widths move text, which
moves row bounding boxes and page images — and CI regenerates and asserts no
diff, so a system font makes that output machine-dependent.

**Do not repoint this at a system font.** Two are excluded for cause:

- **Plain Arial** loses the hyphen through pdf.js: a range printed
  `4,11-5,60` extracts as `4,115,60`, which parses to a plausible wrong number
  rather than failing.
- **Arial Unicode** works but is 23 MB, and PyMuPDF embeds the whole font into
  every PDF it writes — fixtures went from 1.5 MB to 24 MB each.

`web/tests/layouts.test.ts` fails if the hyphen ever goes missing again.

## Three kinds of range, and confusing them causes harm

| Question | Source | Where |
|---|---|---|
| Is this result abnormal? | The interval printed on the patient's own report | `normalize.py` / `normalize.ts` |
| Is this the same analyte? | Curated table → printed intervals → observed values | `web/src/lib/mapping.ts` |
| Is this number even possible? | Curated table, else the printed interval | `web/src/lib/implausible.ts` |

`scripts/reference_ranges.json` holds the curated intervals. **They are seeded
from commonly published adult values and are NOT verified against a Czech
clinical source** — check them against ČSKB recommendations or a lab handbook
before relying on them beyond a demo. They only ever tell analytes apart or
spot a misread; a result is never flagged normal or abnormal from them.

`web/tests/bench/plausibility.bench.test.ts` scores the strategies against each
other. On its current cases: observed values 8/15 with 7 false accepts, printed
intervals 12/15, the curated table 15/15. Run it after changing any of this.

## A trend has one unit, and a bound is not a number

A creatinine of 0,9 mg/dl from a foreign lab beside 80 µmol/l, on one axis
under one label, is a 99 % drop that never happened. `buildTrends` puts every
reading in the analyte's canonical unit where the registry declares the
factor (`packages/lab-core/src/units.ts`), and leaves a reading in a unit
nothing converts **out** of the series, counted in `Trend.otherUnits` and
named on every surface that summarises it (Trendy, Souhrn, the AI text) —
it never guesses a factor. The filtering is opt-in (`unitDefFn`): a caller
that passes no catalog gets every reading, because a filter nobody names is
a claim nobody made. A converted point's
`valueRaw` is the converted number, because every screen prints `valueRaw`;
the print is kept in `convertedFrom`. The misread check compares with the
curated interval only for a reading in the canonical unit.

A result printed as a bound ("> 200") has no value to plot, but its flag is
known when the bound is past the range's top: `censoredFlag` (both sides of
the parity fixture) calls it high. "< X" is deliberately left unknown — see
the ranges table above; "≥ X" is high only when X is past the top, since
it may equal it. Pinned by `packages/lab-core/tests/units.test.ts`
and the parity cases.

## Every doubt must reach the screen a patient is shown

`web/src/lib/review.ts` is the single authority for "can this reading be
trusted, and why". The verification chips, the review filter, its counter and
the trend screen all read it. Two tiers, because the doubts differ:

- **withheld** — believed *wrong* (a misread decimal). Kept out of the plotted
  series and named on the card.
- **unconfirmed** — may well be right, nothing confirmed it (two reads
  disagreed, or low confidence). Plotted, drawn hollow, named in words.

If you add a new kind of doubt, add it **there**, not at a call site.

A doubt nobody could resolve by looking is noise, and noise teaches people
to click through the real ones: on 2026-09-27 one account's 15 born-digital
reports asked about 87 of 873 values. So three things are **not** doubts:
a value inside the interval printed beside it, or copied from its row's own
text layer (`printedOnPage`), is never suspected of a moved decimal point —
that check exists for values transcribed from pixels; two readings that
differ only by the lab's "!" agree; and a text result taken from the page
("negativní", an index) needs no confirming. Pinned by
`packages/lab-core/tests/review.test.ts`; the demo's deliberate misread is
still withheld, because its value is not its row's text. The bug
this replaced was a misread flag reaching the chart while a model disagreement
did not, so four readings the app had itself doubted were plotted silently.

## An upload joins a patient only when it is known to be that patient

`packages/lab-core/src/identity.ts` compares an uploaded report against every
distinct identity on screen; `apps/bloodwork/src/lib/admission.ts` decides when
that question can be asked. Trends merge every loaded report into one series,
so a PDF admitted for the wrong person does not produce a chart with a bug in
it — it produces a clinical claim about nobody.

Three rules, and each one is load-bearing:

- **Only a positive match is silent.** A mismatch and an identity that could
  not be read both stop and ask. Treating "could not read it" as a pass would
  disable the check on exactly the scans whose headers transcribe worst.
- **The rodné číslo decides only when both sides have a usable one** — 9 or 10
  digits. A number of any other length is unreadable, not different, or an OCR
  slip dropping a digit would read as a different patient. It is deliberately
  not routed through `parseRodneCislo`, which would additionally reject an
  impossible birth date; here the digits are only ever compared, never believed.
- **A mismatch asks at once, an unverifiable one waits for the last page.**
  Pages land out of order and 24 files run at once, so the first publish of an
  ordinary report routinely carries no header yet. Asking then would put a
  dialog on screen when nothing is wrong, which is how a dialog stops being
  read.

`tests/e2e/identity.e2e.ts` is what proves any of this reaches the screen. The
guard shipped once without it and the dialog was never seen by anybody.

## Signal colours draw, ink colours are for type

`web/src/styles.css` carries two tokens for what looks like one colour:
`--accent` / `--accent-ink`, `--status-critical` / `--critical-ink`. The split
is not cosmetic. The same blue that reads correctly as a 2px chart line on
white is only 3.4:1 as 12px type on a tinted chip, so one token serving both
jobs means every legibility fix dulls the graphics and every vivid graphic
costs legibility.

**Type takes the `-ink` token; lines, rings, bands and tints take the signal
token.** This is a screen a doctor reads numbers from, so `npm run test:audit`
fails on any piece of type below 4.5:1 — the rule that found `--ink-muted`
sitting at 3.2–3.8:1 across the whole app.

## The registry unlearns only what the UI taught

`Registry.removeSynonym` walks back an accepted mapping, and refuses to remove
a synonym that shipped with the registry: it deletes from `learned` first and
returns `false` if the name was not there. A shipped synonym is not the user's
to delete, because dropping it silently changes how every future report parses
— the undo for one session's mistake would become a permanent parsing change.

It also clears the lookup index entry only when no remaining name still
normalizes to that key, or unlearning one spelling would strand the others.
`web/tests/registry.test.ts` covers both.

## A derived value must refuse rather than approximate

`web/src/lib/derived.ts` computes what the panel did not print — non-HDL, LDL
by Friedewald, cholesterol/HDL, AST/ALT. Two rules make that safe, and both are
enforced in code rather than trusted:

- **Every input comes from the same draw**, keyed on report id. Pairing by
  nearest date would combine a cholesterol from March with a triglyceride from
  September, which is not a lipid panel but two halves of different ones.
- **Friedewald is refused above 4,5 mmol/l of triglycerides.** Above that it is
  not a worse estimate of LDL, it is a wrong one. The draw is dropped and the
  series carries the reason. An unexpected unit is refused the same way rather
  than silently converted.

Nothing here invents a reference range — see the curated-interval warning
above. Every derived point carries flag `unknown` with no bounds: offered as a
number to look at, never judged normal or abnormal.

`web/tests/derived.test.ts` covers both rules. Both were proven by
reintroducing the fault.

## The model may name a chart, never fill one

`web/src/lib/chartSpec.ts` turns a request for a chart into a chart without the
model handling a value. It emits identifiers, a date window and a chart type;
everything plotted is read from the same trend map the Trendy tab renders from.
A chart built this way is therefore *by construction* the same data as the
chart in the tab, and there is no path by which an invented number reaches the
screen.

This is the same move `worker/claude.ts` already makes on the text path: the
model assigns columns rather than recognising characters, because the
characters come from the file.

`parseChartSpec` is the only door, so it is the only place that has to be
right. It reads four fields and drops everything else — a model that returns
its own values, a title and a colour gets none of them through. **Do not widen
it into a general validator**; anything it does not name cannot get through,
and that is the property doing the work.

Refusing is a first-class outcome: an unknown parameter, a window with fewer
than two draws, a single measurement, or mixed units each say so and say what
is available instead. An empty chart is worse than a refusal, because it looks
like a finding.

Note this reverses "prefer context injection over tool-calling" in
`docs/web-demo-plan.md`. That guidance was about multi-step agentic tool use on
weak models; this is single-step constrained output, and it is what *removes*
the fabrication risk.

## A filtered value is not a normal one

`review.ts` withholds a reading the app believes is wrong, and every derived
number, series and sentence is computed downstream of that filter. That is
correct, and on its own it produced the worst defect of the redesign: with the
latest draw's only abnormal reading withheld, the opening card announced
*"žádná hodnota mimo referenční rozmezí"* — a clean bill of health, in the
first paragraph on every tab, over a value the app had refused to believe.

**Filtering decides what may be counted. It does not decide what may be
claimed.** Anything that summarises has to carry the withheld set alongside the
numbers and say so: the card names them and qualifies its all-clear to "žádná
*ověřená* hodnota". If you add another summarising surface, it inherits this
obligation.

Related, and found the same way: "out of range now" must mean *measured at the
most recent draw*, not "the last time we looked at it". Reporting a parameter
last measured in 2022 as out of range "k poslednímu odběru 14. 4. 2026" is a
false sentence about a day nothing was measured on. The shipped demo cannot
show either bug, because all ten of its reports carry all twenty-two
parameters; only a real upload does.

`web/tests/patientSummary.test.ts` covers both, and a test had previously
pinned the all-clear as correct behaviour.

## A guard that only runs on the happy fixture is not a guard

Three separate times in this codebase a test passed while the property it
named was broken, and each looked fine in review:

- the collapsed-rail check measured the one viewport width where collapsing
  worked, and reported nothing at the width the app is actually read at;
- the Czech no-verb and nominative checks ran over a fixture that reaches two
  of five sentence templates, so the other three — including the one the demo
  renders — were unchecked;
- the nominative check also accepted `a ` as a preceding token, which any word
  ending in -a satisfies, so the prepositions *na* and *za* passed the guard
  written to catch exactly them.

The habit that catches these is not more assertions, it is **reintroducing the
fault and watching the test fail**. Every guard in this repository has been
demonstrated failing at least once; a guard that has never been seen to fail is
a guard nobody has tested. Where a fixture cannot reach a case at all — the
withheld-reading path in the browser, because the demo's misread is not at the
last draw — say so in the test file rather than letting a green run imply
coverage it does not have.

## A Worker entry module exports its handler and nothing else

workerd reads **every named export** of the module named by `main` as a service
or a handler. So a helper left on that surface is not dead weight, it is a
startup error:

```
service core:user:bloodwork-extract: Uncaught TypeError: Incorrect type for map
entry 'DEFAULT_PHOTO_READERS': the provided value is not of type 'function or
ExportedHandler'.
```

The trap is that nothing else notices. `wrangler deploy` accepts the module,
production serves every route, and `/api/status` returns the new field — the
entire cost lands on whoever next runs `wrangler dev`, as a failure that names
a constant rather than the rule it broke. That is why `PHOTO_PAIRS` and its
neighbours live in `workers/extract/src/readers.ts` and index.ts imports them.

`export interface Env` is fine: type-only exports are erased before workerd
sees the module. A Durable Object class is fine too, and is the reason the
allowance is read from each config's `durable_objects` bindings rather than
hard-coded. Pinned by `tests/guards/entry-exports.test.ts`, which finds every
`wrangler.jsonc` in the repo, imports the entry each one names, and compares
the export names against that set.

## Privacy — the one hard rule

`data/`, `samples/*.pdf` and `web/public/demo/real/` are git-ignored because
they hold real medical data. Keep it that way.

The shipped demo dataset is synthetic (`scripts/make_demo_data.py`) and safe to
publish. To ship real reports instead:

```sh
python3 -m scripts.export_web_data --name "Jan Ukázka" --id "800101/0006" --shift-days -37
```

That replaces the identity in the JSON **and redacts the printed name and rodné
číslo from the page images before rendering them** — the images are photographs
of the original reports, and the verification tab is exactly where someone
studies them closely. It refuses to publish a page it cannot verify: finding
zero identifiers is only reassuring if it *could* have found them, so a page
without a usable text layer is rejected rather than exported. Images are staged
and published only once every page passes.

Its check reads the PDF text layer. It cannot catch an identifier that exists
only as pixels — a stamp, a signature, a handwritten note. **Look at
`web/public/demo/pages/` before deploying.**

The portal's AI share page (`/ai/<token>`, the AI konzultace tab) carries
values, units, ranges and draw dates, and — only if the person filled it in —
the context they wrote about themselves (sex, an age band, height, weight,
activity, medicines, diagnoses, smoking, alcohol, a note); never a page
image, never a report id, and never an identity the app adds — no e-mail,
no name from a report, no file name. The four free-text fields are the
person's own words, sent as typed, and capped. `packages/lab-core/tests/aiShare.test.ts`,
`packages/lab-core/tests/aiContext.test.ts` and
`workers/portal/tests/aiShare.test.ts` pin the absences. The page is HTML
with the text in a `<pre>`, whatever the fetcher's `Accept` says, at an
address with no extension — ChatGPT's browser refuses anything that looks
like a markdown file, and refused it again when the page negotiated.

### More than one processor, and which ones is a setting

Patient data never leaves the machine **except to the model APIs in use**, and
which those are is `AI_PROVIDER`. Through OpenRouter (deployed) every request
goes to zero-retention hosts only: Amazon or Google for Claude, Microsoft for
the second reader of a page image; the rule, its proof and the measurements are
in [openrouter.md](openrouter.md). On the direct route the text path sends
printed rows to Anthropic, and the image path sends the page image — header,
name and rodné číslo included — to Anthropic and, when `PHOTO_READERS` names a
Gemini pair, to Google as well; both on paid
tiers, **which do not train on the request**. Not *store* — neither vendor
publishes that, both retain inputs briefly for abuse monitoring, and the copy
claimed it until 2026-09-08. Claim the commitment that exists.

That pairing is not a preference: on 133 photographed pages the two Claude readers made 40 value
errors between them and flagged 494 rows for a human, where Sonnet with Gemini
made none and flagged 5 (docs/lab-adaptability.md). Two readers from one vendor
make the same judgement calls and so confirm each other on them, which is why
the pair is cross-vendor.

The obligation this creates is that **every surface claiming where the data goes
renders it from `/api/status`, never from memory** — `processorPhrase` in
`packages/ui-kit/src/processors.ts`, with `retentionNote` beside it, used by `apps/bloodwork/src/App.tsx`,
`apps/bloodwork/src/ui/UploadPanel.tsx` and `apps/portal/src/ui/Privacy.tsx`.
It was a hand-written sentence in each until a review pointed out that
`workers/portal-extract` is config over the same code, so two commands would
have sent real family pages to a second vendor with nothing failing and nothing
warning. README's cost note is prose and still says it by hand.

**Not knowing must say more, never less.** While the status request is in
flight, and whenever it fails, the copy names every processor: over-disclosure
ages safely, and the other direction is a false statement to a patient about
their own medical record. A new processor inherits both rules.

## A security review found one real defect

The redaction guard above could not detect the case it existed for: redaction
and verification both ran through the text layer, so on a scanned page nothing
matched, nothing was painted over, and a page whose header carries the
patient's name rendered straight through looking clean. Fixed as described.

**A photograph enters by that same door, and by no other.** Moje krev takes
phone photos as well as PDFs, and a photograph has no text layer at all — not
lost in a scanner, never present. So `prepareFile` gives it precisely a scan's
shape: no words, `canRedact` false, no hits, its page listed in `scanPages`.
The review screen therefore says nothing was found *because nothing could be
looked at* and hands the reader the pencil; there is no path on which a photo
is reported clean, and none on which it is sent without that confirmation. One
word differs: it is a *fotografie*, never a *sken*, because telling someone
their own phone snapshot is a scan is a false statement on the single screen
asking them to trust the app. Pinned by
`apps/portal/tests/redactReview.test.ts` and `tests/e2e/upload-portal.e2e.ts`.

Confirmed sound in the same review: HMAC session verification denies on every
malformed path rather than falling through; no secret can reach the client
bundle or an error body; the spend ledger is driven only by token counts the
API reports; the Worker's only outbound hosts are hardcoded (OpenRouter's is in
`packages/agent/core/src/openrouter.ts`). Worth re-running
`/security-review` if you change `worker/`.

## The chat demo's four rules

The clinical demo (apps/chat, the two D1 practices) added invariants of its
own. Each has a test; the file that pins it is named.

**The model names a patient; the server opens one.** find_patient resolves the
model's query deterministically; a unique match travels as a `patient` event
whose ref came from the directory, never from model text, and every later turn
revalidates the ref against the tenant. Asking about a second patient re-scopes
the tools, not just the chip — the browser walkthrough caught the version that
did not, answering with one patient's blood under another patient's name.
Pinned by `workers/agent/tests/routes.test.ts`.

**SQL filters what lab-core computed; it never re-derives it.**
`reports.payload` is the lossless truth; `measurements` and
`patient_analyte_summary` are seed-time indexes. The direction rule lives in
the seeder, once. A cohort answer is names and last values — opening a record
stays a separate, reader-visible act. Pinned by the cohort route test.

**An unconnected source refuses; an empty one answers.** DatabaseSource and
the document store both throw for a ref that resolved to nobody, because "no
documents" about a person who was never looked up reads as a fact about
nobody. A validated patient with nothing on file is a real answer. Pinned by
`packages/agent/datasource/tests/database.test.ts`.

**A citation is a registry entry, not a convention.** Tools register what they
read through a server-owned counter; the numbers ride inside the tool results
the model sees; the client renders the registry exactly as sent, so a [n] the
model invented points at nothing visibly. The live test asserts every marker
in a real answer resolves (`tests/live/clinical.live.ts`).

## The CSM pitch's three rules

The two-surface demo (apps/csm-portal + the /csm tenant) added its own. Each has
a test; the file that pins it is named.

**The card and the tools may not disagree.** Both surfaces read the same
DatabaseSource + lab-core trends, filtered by the same `numericPoints` rule
the charts obey; a trend through `/api/card/trend` equals `get_trend`'s,
number for number, display name included. Deltas are computed server-side
from each series' own previous draw — and rounded before they leave, because
IEEE 754's `−1.9000000000000004` printed at a patient is the server's defect,
not the client's. Pinned by the parity test in
`workers/agent/tests/routes.test.ts`.

**The app only knows what the record says.** The portal shows no AI text and
no annotation without a document or measurement behind it: the charted metric
list is the closed inventory in `docs/csm-protocol.md`, per-visit summaries
are composed from counts alone, and an unexplained dip stays unexplained —
the doctor explains it, not the app. The perf tool refuses a metric the
record lacks rather than estimating (`packages/agent/tools/tests/perfTrend.test.ts`).

**The card serves when the AI cannot.** `/api/card/*` is session-gated but
never ledger-gated: a frozen AI budget promises „Ukázková data zůstávají
dostupná", and the card is that data. Frozen-ledger availability and per-tenant
freeze isolation are pinned in `workers/agent/tests/routes.test.ts`.
