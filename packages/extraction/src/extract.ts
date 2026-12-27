/**
 * Turning a printed lab page into structured rows.
 *
 * The model's only job here is verbatim transcription — it never computes,
 * converts a unit, or edits a number. Everything numeric is recomputed
 * afterwards by @bw/lab-core, which is what makes a misread decimal catchable
 * rather than merely plausible.
 *
 * The prompt and tool schema are lifted from src/extract.py and must stay in
 * step with it: if the Czech drifts between the two, the demo and the local
 * tool stop extracting the same way.
 *
 * The SDK client and usage accounting come from @bw/agent-core — both
 * capabilities price calls the same way, and duplicating that is how the two
 * halves drift.
 */

import Anthropic from "@anthropic-ai/sdk";
import { clientFor, usageOf, type AiAccess, type Usage } from "@bw/agent-core";

import { readerShape, recordInput, toolFor, UnusableReplyError } from "./models";
import { createRowScanner } from "./partial";

/** A row as the model wrote it, before the message is complete. */
export type OnRow = (row: Record<string, unknown>) => void;

/**
 * One call, buffered or streamed.
 *
 * Without `onRow` this is the plain request the worker has always made. With
 * it, the same request is streamed with eager tool-input streaming, every
 * fragment of the tool input goes through the row scanner, and the final
 * message — parsed whole, exactly as before — is what the caller gets back.
 * Streaming changes when a row can be *shown*; it changes nothing about what
 * is stored.
 */
async function call(access: AiAccess, params: Anthropic.MessageCreateParamsNonStreaming, onRow?: OnRow): Promise<Anthropic.Message> {
  const client = clientFor(access);
  if (!onRow) return client.messages.create(params);
  const scanner = createRowScanner(onRow);
  const stream = client.messages.stream({
    ...params,
    tools: (params.tools ?? []).map((t) => ("input_schema" in t ? { ...t, eager_input_streaming: true } : t)),
  });
  for await (const ev of stream) {
    if (ev.type === "content_block_delta" && ev.delta.type === "input_json_delta") scanner.feed(ev.delta.partial_json);
  }
  return stream.finalMessage();
}



/**
 * The deployed defaults. A Worker may override either through its `env`
 * (`MODEL_PRIMARY`, `MODEL_SECOND`; see `resolveReaderModel`), so a model
 * swap is a config change that can be reverted in a minute rather than a
 * code change — the same asymmetry `PHOTO_READERS` was built on.
 */
export const MODEL_PRIMARY = "claude-sonnet-5";
/**
 * The second reader. Haiku 4.5 rather than Opus 4.8, and the reason is accuracy
 * rather than cost: benchmarking found Sonnet 5 silently *normalising* units —
 * returning "10^9/l" where the page does not print it, in defiance of the
 * prompt's own `nepřeváděj jednotky` — while Haiku 4.5 and Opus 4.8 did not, on
 * the same pages. A second reader that does not share the first one's failure
 * is what makes the disagreement flag worth anything.
 *
 * Haiku is also ~2.6x cheaper than Opus and does not slow the page down: at
 * concurrency 8 a ten-file batch measured 43.6 s with Haiku against 89.7 s for
 * an Opus escalation path. See docs/extraction-speed.md.
 */
export const MODEL_ESCALATION = "claude-haiku-4-5";
/**
 * The second reader of a page **image** through OpenRouter, in the seat Gemini
 * holds on the direct route: every Gemini endpoint there may keep prompts for
 * abuse checks, and health data goes only to endpoints that keep nothing. Not
 * a Claude model on purpose — on barely legible photos Haiku 5.5 repeated 7 of
 * Sonnet 5.5's 17 value errors digit for digit, this one none
 * (docs/openrouter.md). Read through `extractPage` like any Claude reader.
 */
export const MODEL_PHOTO_SECOND = "gpt-6-luna";


/**
 * Image resolution, per reader — the photo path only.
 *
 * `MAX_EDGE` in packages/lab-core/src/pdf/pdf.ts is 1800 and stays there: a
 * 220 DPI A4 render is ~1800x2570 and the PDF path has no reason to send more.
 * A photograph does. Sonnet 5's image tier tops out at a 2576 px long edge, so
 * that is the most it can be shown; Gemini spends a fixed token budget per
 * image part whatever the pixels are (`GEMINI_IMAGE_TOKENS` in gemini.ts), so
 * it is shown the uncut original and nothing is thrown away for it.
 *
 * Two encodes of one photo, one per reader. Neither number touches the PDF
 * path — see docs/plans/lab-adaptability.md, "Image resolution per reader".
 */
export const SONNET_IMAGE_MAX_EDGE = 2576;

export const SYSTEM_EXTRACT =
  "Jsi přesný přepisovač českých laboratorních výsledků z obrázku. " +
  "Tvým jediným úkolem je VĚRNĚ PŘEPSAT to, co je vytištěno — nic nepočítej, " +
  "nepřeváděj jednotky, needituj čísla. Zachovej desetinnou čárku přesně tak, " +
  "jak je (např. '5,4', '<1,0'). Přepiš každý měřený řádek zvlášť; řádky " +
  "neslučuj ani nerozděluj. U každého řádku uveď název analytu přesně jak je " +
  "vytištěn (včetně předpony jako 'S_' nebo 'B_'), hodnotu, jednotku a " +
  "referenční interval. Pokud je jednotka nebo interval ve zvláštním sloupci, " +
  "přiřaď je ke správnému řádku. " +
  // D3, dropped on 2026-09-08 for changing nothing on Sonnet, and restored the
  // same day when the fault turned out to be intermittent rather than absent.
  // Twenty deployed `extractPageGemini` calls on Břeclav p122: **7 came back
  // with `URE urea`** and thirteen with `urea`, all fourteen rows of the page
  // folding or none. An intermittent fold is worse than a steady one — the
  // reconciler turns the unlucky attempt into a whole page of review rows, so
  // the review burden on an unchanged page swings between 0 and 14. With this
  // sentence, 0 of 20. Sonnet is unchanged by it: 142 of 142 rows on the same
  // three pages plus six with no abbreviation column, the two reads identical
  // cell for cell.
  //
  // Only here. The text path never sees a page image, and its cells arrive
  // already separated by the PDF's own coordinates — there is nothing to fold.
  // See docs/lab-adaptability.md, "D3, reopened".
  "Tiskne-li list zkratku i celý název ve dvou sloupcích, názvem analytu je " +
  "celý název. " +
  // D0 (docs/plans/lab-adaptability.md, Phase D). Three models independently
  // dropped rows whose printed result is a status, from three different roles,
  // because the prompt never said whether such a row is a result. It is: it
  // explains an absent value, and without it a vanished TSH cannot be told
  // from a reading failure. Material is NOT mentioned here on purpose — urine
  // is excluded deterministically by lab-core, and the model's job stays
  // "transcribe what is printed".
  //
  // The first wording ("vrať ho jako hodnotu s prázdnou jednotkou i
  // intervalem") over-specified: `S_Vitamin D celkový  neprovedeno  nmol/l`
  // prints a status *and* a unit, and Opus dutifully threw the unit away.
  // The rule is only that a status is a value; the other columns are
  // transcribed like any other row's. See docs/lab-adaptability.md, "Phase D
  // — the sentences, one at a time".
  "Je-li místo hodnoty vytištěn stav (např. 'málo materiálu', 'neprovedeno'), " +
  "je ten stav hodnotou; řádek přepiš jako každý jiný. " +
  "Řádky o převzetí vzorku (např. 'Krev srážlivá přijato'), pomocné řádky o " +
  "zpracování vzorku a údaje o pacientovi jako hmotnost nebo výška výsledky " +
  "nejsou; nevracej je. " +
  "Confidence nastav 'low' u čehokoli, co je " +
  "špatně čitelné nebo nejednoznačné.";

/**
 * Prompt for the text-layer path.
 *
 * The model is doing column assignment, not character recognition — the rows
 * arrive already reconstructed from the PDF's own text coordinates. Copying
 * cells verbatim is therefore not a plea for accuracy but a checkable rule:
 * the client verifies every returned value against the printed page and
 * rejects anything that is not there.
 */
export const SYSTEM_EXTRACT_TEXT =
  "Jsi přesný extraktor českých laboratorních výsledků. Dostaneš řádky " +
  "vytištěné na stránce, tak jak jsou v PDF, buňky oddělené znakem '|'. " +
  "Tvým úkolem je rozhodnout, které řádky jsou naměřené výsledky, a přiřadit " +
  "buňky do sloupců: název analytu, hodnota, jednotka, referenční interval. " +
  "Text buněk NIKDY neupravuj — kopíruj ho ZNAKOVĚ PŘESNĚ tak, jak je uveden " +
  "(včetně desetinné čárky, '<', '>' a značek jako '!'). Nic nepočítej ani " +
  "nepřeváděj. Pokud některý sloupec na řádku chybí, vrať prázdný řetězec. " +
  "Hlavičky, patičky a informace o pacientovi mezi výsledky nezahrnuj. " +
  // The same two sentences as SYSTEM_EXTRACT, and for the same reason; see
  // the comment there.
  "Je-li místo hodnoty vytištěn stav (např. 'málo materiálu', 'neprovedeno'), " +
  "je ten stav hodnotou; řádek přepiš jako každý jiný. " +
  "Řádky o převzetí vzorku (např. 'Krev srážlivá přijato'), pomocné řádky o " +
  "zpracování vzorku a údaje o pacientovi jako hmotnost nebo výška výsledky " +
  "nejsou; nevracej je. " +
  "Confidence nastav 'low', pokud si přiřazením sloupců nejsi jistý. " +
  // Without this the model copies the *input's* cell delimiter into the field:
  // an interval printed in "od"/"do" columns came back as "0,17 | 0,78", which
  // does not parse and silently became flag "unknown". The instruction to copy
  // cells exactly is what made it literal about the separator too.
  "Pokud je referenční interval vytištěn ve dvou sloupcích (např. 'od' a " +
  "'do'), spoj obě čísla do jednoho pole ve tvaru '0,17 - 0,78'; nikdy " +
  "nepoužívej oddělovač '|' z vstupu. " +
  // Conditional on the field existing, because this prompt is also handed to
  // schemas that have no `row_index`: the vision `TOOL` keeps `source_snippet`
  // instead, and the Mistral annotation arm derives its schema from `TOOL`.
  // Asking for a field the schema lacks caused no visible harm — no
  // `row_index` came back and every row carried a snippet — but a prompt that
  // does not match its own tool is a fault waiting to be believed.
  "Každý řádek vstupu začíná pořadovým číslem a tabulátorem. Má-li nástroj " +
  "pole 'row_index', vrať v něm u každého výsledku číslo řádku, ze kterého " +
  "pochází; samotné číslo řádku neopisuj do žádného jiného pole.";

export const TEXT_LAYER_HINT =
  "Nápověda — textová vrstva PDF (pořadí může být zpřeházené, " +
  "obrázek je závazný pro přiřazení sloupců; text použij jen k " +
  "ověření číslic):\n\n";

export const TOOL = {
  name: "record_lab_results",
  description: "Zaznamenej přepsané laboratorní výsledky z jedné stránky.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      report_date: {
        type: ["string", "null"],
        description: "Datum odběru v ISO formátu YYYY-MM-DD, jinak null.",
      },
      report_date_raw: { type: ["string", "null"] },
      lab_name: { type: ["string", "null"] },
      patient_name: { type: ["string", "null"] },
      patient_id: { type: ["string", "null"] },
      measurements: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            raw_analyte_name: { type: "string" },
            value_raw: { type: "string" },
            unit_raw: { type: "string" },
            ref_range_raw: { type: "string" },
            source_snippet: {
              type: "string",
              description: "Celý řádek tak, jak je vytištěn (pro ověření).",
            },
            confidence: { type: "string", enum: ["high", "medium", "low"] },
          },
          required: [
            "raw_analyte_name",
            "value_raw",
            "unit_raw",
            "ref_range_raw",
            "source_snippet",
            "confidence",
          ],
        },
      },
    },
    required: [
      "report_date",
      "report_date_raw",
      "lab_name",
      "patient_name",
      "patient_id",
      "measurements",
    ],
  },
} as const;

/**
 * The text path's tool: `source_snippet` swapped for a `row_index` integer.
 *
 * The deployed schema made the model echo the whole printed row back for every
 * measurement — a 45-row page re-emitting 45 rows, for one line of display in
 * the verification tab. Since latency is almost exactly output tokens divided
 * by a per-model rate (r² = 0.993 over 46 measured calls), that echo *was* the
 * wait: dropping it cut a dense Sonnet page from 30.2 s to 19.8 s.
 *
 * The row already came from the client, so an index points at it exactly —
 * a stricter anchor than matching a fuzzy string back against the page.
 */
const TOOL_TEXT = (() => {
  const tool = JSON.parse(JSON.stringify(TOOL)) as any;
  const item = tool.input_schema.properties.measurements.items;
  delete item.properties.source_snippet;
  item.required = item.required.filter((k: string) => k !== "source_snippet");
  item.properties.row_index = {
    type: "integer",
    description: "Pořadové číslo řádku vstupu, ze kterého tento výsledek pochází.",
  };
  item.required.push("row_index");
  return tool as Anthropic.Tool;
})();

/**
 * Claude models a Worker may name as a reader through its env. An allowlist,
 * not a free string: a typo in a var must fall back to the default rather
 * than send every page to a model nobody priced (`priceUsd` falls back to a
 * guess for an unknown id) or one whose request shape nobody checked.
 */
export const READER_MODELS: ReadonlySet<string> = new Set([
  "claude-sonnet-5",
  "claude-sonnet-5-5",
  "claude-haiku-4-5",
  "claude-haiku-5-5",
  "claude-opus-5-5",
]);

/** `asked` when it is an allowed reader model, otherwise `fallback`. */
export function resolveReaderModel(asked: string | undefined, fallback: string): string {
  const t = (asked ?? "").trim();
  return READER_MODELS.has(t) ? t : fallback;
}

/** A record whose rows are not a list was not read; it must never pass as a page without results. */
function withRows(input: Record<string, unknown>, model: string, usage: Usage): Record<string, unknown> {
  if (!Array.isArray(input.measurements)) throw new UnusableReplyError("reply carried no list of rows", model, usage, null);
  return input;
}

/**
 * The one place a reader's raw tool input becomes a `PageExtraction`.
 *
 * Exported so the Gemini reader lands on exactly this shape rather than a
 * parallel one: `reconcile()` unions reads from both providers, and the moment
 * the two readers normalise a missing field differently, a disagreement flag
 * starts meaning "different vendor" instead of "different number".
 */
export function toExtraction(input: Record<string, any>, usage: Usage, model: string): PageExtraction {
  return {
    report_date: input.report_date ?? null,
    report_date_raw: input.report_date_raw ?? null,
    lab_name: input.lab_name ?? null,
    patient_name: input.patient_name ?? null,
    patient_id: input.patient_id ?? null,
    measurements: Array.isArray(input.measurements) ? input.measurements : [],
    usage,
    model,
  };
}

export interface PageExtraction {
  report_date: string | null;
  report_date_raw: string | null;
  lab_name: string | null;
  patient_name: string | null;
  patient_id: string | null;
  measurements: Array<{
    raw_analyte_name: string;
    value_raw: string;
    unit_raw: string;
    ref_range_raw: string;
    source_snippet: string;
    confidence: "high" | "medium" | "low";
  }>;
  usage: Usage;
  model: string;
}

/**
 * The system prompt and tool schema are byte-identical on every page of a
 * report, so they are marked cacheable. Caching is a prefix match in the order
 * tools -> system -> messages, so the breakpoint goes on the system block:
 * everything before it (the tools) is cached with it, and the per-page rows
 * that follow stay outside.
 *
 * Note the minimum cacheable prefix is ~1024 tokens; this prefix may sit under
 * that, in which case caching silently does not engage. `cacheReadTokens` on
 * the result is there so that can be checked against a real key rather than
 * assumed — if it stays zero across the pages of one report, the prefix is too
 * short to cache and the annotation is simply inert.
 */
function cachedSystem(text: string): Anthropic.TextBlockParam[] {
  return [{ type: "text", text, cache_control: { type: "ephemeral" } }];
}

/**
 * Extract from the page's own text layer — no image sent.
 *
 * Preferred over `extractPage` whenever the PDF is digital: the characters
 * come from the file rather than from pixels, so a misread decimal is not
 * merely unlikely, it is impossible. Also markedly cheaper, since a page of
 * text costs a fraction of a 220 DPI image in input tokens.
 */
export async function extractPageText(
  access: AiAccess,
  model: string,
  rowsText: string,
  onRow?: OnRow,
): Promise<PageExtraction> {
  // No `effort` here, deliberately. Lowering it measured a 0.7% latency gain
  // — indistinguishable from noise, because latency on this call is almost
  // entirely output tokens — and Haiku 4.5, the second reader, rejects the
  // parameter outright with a 400. A knob worth nothing that breaks one of
  // the two readers is not worth carrying. What does vary by model (forced
  // tool or not, how thinking is turned off) is in ./models.
  const shape = readerShape(model, TOOL.name);
  const user = `Řádky vytištěné na stránce:\n\n${rowsText.slice(0, 40000)}`;
  const message = await call(access, {
    model,
    max_tokens: 8000,
    system: cachedSystem(SYSTEM_EXTRACT_TEXT),
    tools: [toolFor(model, TOOL_TEXT)],
    tool_choice: shape.tool_choice,
    ...shape.extra,
    messages: [{ role: "user", content: shape.nudge ? `${user}\n\n${shape.nudge}` : user }],
  }, onRow);
  const usage = usageOf(message.usage);
  return toExtraction(withRows(recordInput(message, model, usage, TOOL.name), model, usage), usage, model);
}

/** Transcribe one rendered page image with one model — Claude, or `MODEL_PHOTO_SECOND`. */
export async function extractPage(
  access: AiAccess,
  model: string,
  imageBase64: string,
  mediaType: string,
  textLayer: string | null,
  onRow?: OnRow,
): Promise<PageExtraction> {
  const content: unknown[] = [
    { type: "image", source: { type: "base64", media_type: mediaType, data: imageBase64 } },
  ];
  if (textLayer && textLayer.trim()) {
    content.push({ type: "text", text: TEXT_LAYER_HINT + textLayer.slice(0, 20000) });
  }
  content.push({ type: "text", text: "Přepiš všechny měřené řádky z této stránky." });
  const shape = readerShape(model, TOOL.name);
  if (shape.nudge) content.push({ type: "text", text: shape.nudge });

  const message = await call(access, {
    model,
    max_tokens: 8000,
    system: cachedSystem(SYSTEM_EXTRACT),
    tools: [toolFor(model, TOOL as unknown as Anthropic.Tool)],
    tool_choice: shape.tool_choice,
    ...shape.extra,
    messages: [{ role: "user", content: content as Anthropic.ContentBlockParam[] }],
  }, onRow);
  const usage = usageOf(message.usage);
  return toExtraction(withRows(recordInput(message, model, usage, TOOL.name), model, usage), usage, model);
}
