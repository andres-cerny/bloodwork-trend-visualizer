/**
 * Route-level tests for the account's data: reports, page images, the
 * extract proxy and the per-person ledger. Everything real except D1, KV
 * and the extractor behind the service binding.
 *
 * The properties worth proving are the isolation ones — one account cannot
 * read, overwrite or delete another's report, and one account's spend cannot
 * freeze another — and the promise the schema makes: identity a client sends
 * is emptied before it is stored.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { SQL } from "../src/db";
import { mintCookieToken } from "../src/session";
import { recordUserSpendUsd, monthOf, userBudget } from "../src/ledger";
import { verifySession } from "@bw/gate";

const SECRET = "test-portal-secret";
const EXTRACT_SECRET = "test-extract-secret";

interface Tables {
  users: Array<{
    id: string;
    email: string;
    created_at: string;
    settings: string | null;
    budget_usd?: number | null;
    session_epoch: number;
    doc_allowance: number;
    doc_used: number;
  }>;
  reports: Array<{ id: string; user_id: string; report_date: string | null; lab_name: string | null; payload: string; created_at: string }>;
  pages: Array<{ report_id: string; page_num: number; kv_key: string; width: number | null; height: number | null }>;
  documents: Array<{ id: string; user_id: string; pages_sent: number; pages_read: number; pages_failed: number; released_at: string | null }>;
}

/** Dispatches on the exact SQL constants; a query without a branch throws. */
function fakeD1(t: Tables): D1Database {
  const run = (sql: string, a: unknown[]): { results: unknown[]; changes: number } => {
    switch (sql) {
      case SQL.userById:
        return { results: t.users.filter((u) => u.id === a[0]), changes: 0 };
      case SQL.reportsForUser:
        return {
          results: t.reports
            .filter((r) => r.user_id === a[0])
            .sort((x, y) => (x.report_date ?? "").localeCompare(y.report_date ?? ""))
            .map((r) => ({ id: r.id, payload: r.payload })),
          changes: 0,
        };
      case SQL.reportOwner:
        return { results: t.reports.filter((r) => r.id === a[0]).map((r) => ({ id: r.id, user_id: r.user_id })), changes: 0 };
      case SQL.upsertReport: {
        // The SQL's revision rule, restated: rev moves by one per write, and
        // a write made against a stale rev (?7) changes nothing.
        const [id, uid, date, lab, payload, created, expected] = a as [string, string, string | null, string | null, string, string, number | null];
        const existing = t.reports.find((r) => r.id === id);
        const revOf = (p: string) => (JSON.parse(p) as { rev?: number }).rev ?? 0;
        if (existing) {
          if (existing.user_id !== uid) return { results: [], changes: 0 };
          if (expected !== null && revOf(existing.payload) !== expected) return { results: [], changes: 0 };
          const rev = revOf(existing.payload) + 1;
          Object.assign(existing, { report_date: date, lab_name: lab, payload: JSON.stringify({ ...JSON.parse(payload), rev }) });
          return { results: [{ rev }], changes: 1 };
        }
        t.reports.push({ id, user_id: uid, report_date: date, lab_name: lab, payload: JSON.stringify({ ...JSON.parse(payload), rev: 1 }), created_at: created });
        return { results: [{ rev: 1 }], changes: 1 };
      }
      case SQL.countReports:
        return { results: [{ n: (t as { reports: Array<{ user_id: string }> }).reports.filter((r) => r.user_id === a[0]).length }], changes: 0 };
      case SQL.revokeSharesForUser:
        return { results: [], changes: 0 };
      case SQL.deleteReport: {
        const before = t.reports.length;
        t.reports = t.reports.filter((r) => !(r.id === a[0] && r.user_id === a[1]));
        return { results: [], changes: before - t.reports.length };
      }
      case SQL.pagesForReport:
        return { results: t.pages.filter((p) => p.report_id === a[0]), changes: 0 };
      case SQL.upsertPage: {
        const [rid, n, key, w, h] = a as [string, number, string, number | null, number | null];
        const existing = t.pages.find((p) => p.report_id === rid && p.page_num === n);
        if (existing) Object.assign(existing, { kv_key: key, width: w, height: h });
        else t.pages.push({ report_id: rid, page_num: n, kv_key: key, width: w, height: h });
        return { results: [], changes: 1 };
      }
      case SQL.deletePages: {
        const before = t.pages.length;
        t.pages = t.pages.filter((p) => p.report_id !== a[0]);
        return { results: [], changes: before - t.pages.length };
      }
      case SQL.settingsForUser:
        return { results: t.users.filter((u) => u.id === a[0]).map((u) => ({ settings: u.settings })), changes: 0 };
      case SQL.saveSettings: {
        const u = t.users.find((x) => x.id === a[0]);
        if (!u) return { results: [], changes: 0 };
        const rev = u.settings ? ((JSON.parse(u.settings) as { _rev?: number })._rev ?? 0) : 0;
        if (a[2] !== null && a[2] !== undefined && a[2] !== rev) return { results: [], changes: 0 };
        u.settings = JSON.stringify({ ...JSON.parse(a[1] as string), _rev: rev + 1 });
        return { results: [{ rev: rev + 1 }], changes: 1 };
      }
      // The document slot — only what the extract proxy needs here; the
      // allowance's own rules are tests/allowance.test.ts.
      case SQL.insertDocument: {
        if (t.documents.some((d) => d.id === a[0])) return { results: [], changes: 0 };
        t.documents.push({ id: a[0] as string, user_id: a[1] as string, pages_sent: 0, pages_read: 0, pages_failed: 0, released_at: null });
        return { results: [], changes: 1 };
      }
      case SQL.takeDocument: {
        const u = t.users.find((x) => x.id === a[0]);
        if (!u || !(u.doc_used < u.doc_allowance)) return { results: [], changes: 0 };
        u.doc_used += 1;
        return { results: [], changes: 1 };
      }
      case SQL.allowanceForUser:
        return { results: t.users.filter((u) => u.id === a[0]).map((u) => ({ doc_allowance: u.doc_allowance, doc_used: u.doc_used })), changes: 0 };
      case SQL.sendPage: {
        const d = t.documents.find((x) => x.id === a[0] && x.user_id === a[1] && x.released_at === null && x.pages_sent - x.pages_failed < (a[2] as number) && x.pages_sent < (a[2] as number) * 3);
        if (!d) return { results: [], changes: 0 };
        d.pages_sent += 1;
        return { results: [], changes: 1 };
      }
      case SQL.notePageRead: {
        const d = t.documents.find((x) => x.id === a[0]);
        if (d) d.pages_read += 1;
        return { results: [], changes: d ? 1 : 0 };
      }
      case SQL.notePageFailed: {
        const d = t.documents.find((x) => x.id === a[0]);
        if (d) d.pages_failed += 1;
        return { results: [], changes: d ? 1 : 0 };
      }
      default:
        throw new Error(`fakeD1: no branch for: ${sql}`);
    }
  };
  const make = (sql: string, args: unknown[]): unknown => ({
    bind: (...values: unknown[]) => make(sql, values),
    async first() {
      return run(sql, args).results[0] ?? null;
    },
    async all() {
      return { results: run(sql, args).results };
    },
    async run() {
      const r = run(sql, args);
      return { success: true, meta: { changes: r.changes } };
    },
  });
  return { prepare: (sql: string) => make(sql, []) } as unknown as D1Database;
}

function fakeKv() {
  const store = new Map<string, { value: string | ArrayBuffer; metadata?: unknown }>();
  return {
    get: async (k: string) => {
      const v = store.get(k)?.value;
      return typeof v === "string" ? v : v ? new TextDecoder().decode(v) : null;
    },
    getWithMetadata: async (k: string) => {
      const e = store.get(k);
      return { value: e?.value ?? null, metadata: e?.metadata ?? null };
    },
    put: async (k: string, v: string | ArrayBuffer, opts?: { metadata?: unknown }) => {
      store.set(k, { value: v, metadata: opts?.metadata });
    },
    delete: async (k: string) => void store.delete(k),
    _store: store,
  } as unknown as KVNamespace & { _store: Map<string, { value: unknown; metadata?: unknown }> };
}

/** The extractor behind the binding: records what it was asked, answers a cost. */
function fakeExtract(reply: { status: number; body: unknown }) {
  const calls: Array<{ session: string | null; body: string }> = [];
  const fetcher = {
    fetch: async (req: Request) => {
      calls.push({ session: req.headers.get("x-demo-session"), body: await req.text() });
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
    },
  } as unknown as Fetcher;
  return { fetcher, calls };
}

/** The extractor answering as a stream: rows, then the whole answer on the last line. */
function fakeExtractStream(lines: unknown[]) {
  const calls: Array<{ session: string | null; body: string }> = [];
  const fetcher = {
    fetch: async (req: Request) => {
      calls.push({ session: req.headers.get("x-demo-session"), body: await req.text() });
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          // Deliberately split across chunks mid-line, as a network would.
          const text = lines.map((l) => JSON.stringify(l) + "\n").join("");
          ctrl.enqueue(enc.encode(text.slice(0, 20)));
          ctrl.enqueue(enc.encode(text.slice(20)));
          ctrl.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson; charset=utf-8" } });
    },
  } as unknown as Fetcher;
  return { fetcher, calls };
}

const A = { id: "u-a", email: "a@example.com", created_at: "2026-01-01T00:00:00Z", settings: null, session_epoch: 0, doc_allowance: 5, doc_used: 0 };
const B = { id: "u-b", email: "b@example.com", created_at: "2026-01-01T00:00:00Z", settings: null, session_epoch: 0, doc_allowance: 5, doc_used: 0 };

const report = (id: string) => ({
  id,
  sourceFile: "x.pdf",
  reportDate: "2026-03-04",
  labName: "Lab",
  // A client that forgot to redact. The worker must not keep these.
  patientName: "Jan Novák",
  patientId: "800101/0006",
  pages: [{ pageNum: 1, imageUrl: "data:image/jpeg;base64,AAAA", imageWidth: 800, imageHeight: 1100 }],
  measurements: [{ rawAnalyteName: "S_Glukóza", valueRaw: "5,32", unitRaw: "mmol/l", refRangeRaw: "(4,11-5,60)" }],
});

let tables: Tables;
let env: Env;
let extract: ReturnType<typeof fakeExtract>;

async function as(user: { id: string }) {
  return { cookie: `mojekrev_session=${await mintCookieToken(SECRET, user.id, 3600)}` };
}

async function call(user: { id: string }, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { ...(await as(user)), ...headers } };
  if (body instanceof ArrayBuffer) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["content-type"] = "application/json";
  }
  return worker.fetch(new Request(`https://portal${path}`, init), env);
}

/**
 * A page to the extractor, the way the browser sends one: under a document
 * it opened first. The slot is taken at the open (tests/allowance.test.ts
 * owns that); here the document is the ticket every page must carry.
 */
async function extractPage(user: { id: string }, body: unknown, doc = "d-1") {
  await call(user, "POST", "/api/documents", { id: doc });
  return call(user, "POST", "/api/extract", body, { "x-document": doc });
}

beforeEach(() => {
  tables = { users: [{ ...A }, { ...B }], reports: [], pages: [], documents: [] };
  extract = fakeExtract({ status: 200, body: { reads: [], mode: "text", costUsd: 0.0123, budget: { spentUsd: 1 } } });
  env = {
    DB: fakeD1(tables),
    PAGES: fakeKv(),
    BUDGET: fakeKv(),
    EXTRACT: extract.fetcher,
    SESSION_SECRET: SECRET,
    EXTRACT_SESSION_SECRET: EXTRACT_SECRET,
    PORTAL_USD_LIMIT: "5",
  };
});

describe("the door", () => {
  it("refuses every data route without a session", async () => {
    for (const [m, p] of [["GET", "/api/reports"], ["POST", "/api/extract"], ["GET", "/api/pages/r/1"], ["GET", "/api/settings"]]) {
      const res = await worker.fetch(new Request(`https://portal${p}`, { method: m }), env);
      expect(res.status, `${m} ${p}`).toBe(401);
    }
  });
});

describe("extract proxy", () => {
  it("forwards the page under a session the extractor's secret verifies, and books the cost to the person", async () => {
    const res = await extractPage(A, { rowsText: "0\tS_Glukóza | 5,32" });
    expect(res.status).toBe(200);
    expect(extract.calls).toHaveLength(1);
    expect(JSON.parse(extract.calls[0].body)).toEqual({ rowsText: "0\tS_Glukóza | 5,32" });
    const claims = await verifySession(EXTRACT_SECRET, extract.calls[0].session);
    expect(claims?.pages).toBe(1);

    const data = (await res.json()) as { costUsd: number; budget: { spentUsd: number; budgetUsd: number } };
    expect(data.costUsd).toBe(0.0123);
    // The budget in the answer is the person's ledger, not the extractor's.
    expect(data.budget).toMatchObject({ spentUsd: 0.0123, budgetUsd: 5 });
  });

  it("passes a streamed answer through line by line, and books the cost from the last line", async () => {
    const stream = fakeExtractStream([
      { type: "row", model: "claude-haiku-4-5", row: { raw_analyte_name: "S_Glukóza", value_raw: "5,32" } },
      { type: "done", reads: [], mode: "text", costUsd: 0.0123, budget: { spentUsd: 99 } },
    ]);
    env.EXTRACT = stream.fetcher;
    const res = await extractPage(A, { rowsText: "0\tS_Glukóza | 5,32", stream: true });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("x-ndjson");
    expect(JSON.parse(stream.calls[0].body).stream).toBe(true);

    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ type: "row", model: "claude-haiku-4-5", row: { raw_analyte_name: "S_Glukóza", value_raw: "5,32" } });
    // The last line carries the person's ledger, not the extractor's, and the
    // cost has been booked by the time the stream closes.
    expect(lines[1]).toMatchObject({ type: "done", costUsd: 0.0123, budget: { spentUsd: 0.0123, budgetUsd: 5 } });
    expect((await userBudget(env.BUDGET, A.id, 5)).spentUsd).toBe(0.0123);
  });

  it("settles a stream that ends without its final line as a failed page, and says so", async () => {
    const stream = fakeExtractStream([{ type: "row", model: "claude-haiku-4-5", row: { raw_analyte_name: "S_Glukóza", value_raw: "5,32" } }]);
    env.EXTRACT = stream.fetcher;
    const res = await extractPage(A, { rowsText: "x", stream: true });
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.at(-1)).toMatchObject({ type: "error", error: "stream_ended", message: expect.stringMatching(/přerušilo/) });
    // Counted failed, not left in flight: the release can now give it back.
    expect(tables.documents[0]).toMatchObject({ pages_sent: 1, pages_failed: 1, pages_read: 0 });
  });

  it("books a streamed read even when the browser stops listening halfway", async () => {
    let waited: Promise<unknown> | null = null;
    const ctx = { waitUntil: (p: Promise<unknown>) => void (waited = p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const stream = fakeExtractStream([
      { type: "row", model: "m", row: { raw_analyte_name: "S_Glukóza", value_raw: "5,32" } },
      { type: "done", reads: [], mode: "text", costUsd: 0.02, budget: {} },
    ]);
    env.EXTRACT = stream.fetcher;
    await call(A, "POST", "/api/documents", { id: "d-1" });
    const res = await worker.fetch(
      new Request("https://portal/api/extract", { method: "POST", headers: { ...(await as(A)), "content-type": "application/json", "x-document": "d-1" }, body: JSON.stringify({ rowsText: "x", stream: true }) }),
      env,
      ctx,
    );
    // The tab closes: the body is cancelled before a line is read.
    await res.body!.cancel();
    expect(waited).not.toBeNull();
    await waited;
    expect(tables.documents[0]).toMatchObject({ pages_read: 1 });
    expect((await userBudget(env.BUDGET, A.id, 5)).spentUsd).toBe(0.02);
  });

  it("lets a failed page be sent again, and bounds the retries", async () => {
    extract = fakeExtract({ status: 502, body: { error: "extraction_failed", message: "no" } });
    env.EXTRACT = extract.fetcher;
    await call(A, "POST", "/api/documents", { id: "d-1" });
    const statuses: number[] = [];
    // The cap is 10 pages; a page that failed does not count against it, and
    // retries stop at three times the cap.
    for (let i = 0; i < 32; i++) statuses.push((await call(A, "POST", "/api/extract", { rowsText: "x" }, { "x-document": "d-1" })).status);
    expect(statuses.filter((s) => s === 502)).toHaveLength(30);
    expect(statuses.slice(30)).toEqual([409, 409]);
  });

  it("freezes the person who spent the month's allowance, and nobody else", async () => {
    await recordUserSpendUsd(env.BUDGET, A.id, monthOf(), 10);
    const a = await extractPage(A, { rowsText: "x" });
    expect(a.status).toBe(402);
    expect(extract.calls).toHaveLength(0);
    const b = await extractPage(B, { rowsText: "x" }, "d-2");
    expect(b.status).toBe(200);
    expect(extract.calls).toHaveLength(1);
  });

  it("passes the extractor's refusal through, in the portal's words", async () => {
    extract = fakeExtract({ status: 402, body: { error: "budget_exhausted", message: "Demo vyčerpalo…", budget: {} } });
    env.EXTRACT = extract.fetcher;
    const res = await extractPage(A, { rowsText: "x" });
    expect(res.status).toBe(402);
    const data = (await res.json()) as { error: string; message: string };
    expect(data.error).toBe("budget_exhausted");
    expect(data.message).not.toContain("Demo");
  });
});

describe("reports", () => {
  it("stores what the client built, with the identity fields emptied", async () => {
    expect((await call(A, "PUT", "/api/reports/r-1", report("r-1"))).status).toBe(200);
    const list = (await (await call(A, "GET", "/api/reports")).json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0].patientName).toBeNull();
    expect(list[0].patientId).toBeNull();
    expect(tables.reports[0].payload).not.toContain("Novák");
    expect(tables.reports[0].payload).not.toContain("800101");
    // The page image is named by route, never carried inline.
    expect(list[0].pages).toEqual([{ pageNum: 1, imageWidth: 800, imageHeight: 1100, imageUrl: "/api/pages/r-1/1" }]);
    expect(tables.reports[0].payload).not.toContain("data:image");
  });

  it("is each account's own: another account sees nothing and cannot overwrite", async () => {
    await call(A, "PUT", "/api/reports/r-1", report("r-1"));
    expect(await (await call(B, "GET", "/api/reports")).json()).toEqual([]);
    const res = await call(B, "PUT", "/api/reports/r-1", { ...report("r-1"), labName: "Hijack" });
    expect(res.status).toBe(403);
    expect(tables.reports[0].lab_name).toBe("Lab");
  });

  it("rejects a payload that is not a report, or whose id disagrees with the path", async () => {
    expect((await call(A, "PUT", "/api/reports/r-1", { id: "r-2", measurements: [], pages: [] })).status).toBe(400);
    expect((await call(A, "PUT", "/api/reports/r-1", "nonsense")).status).toBe(400);
    expect((await call(A, "PUT", "/api/reports/../etc", report("../etc"))).status).toBe(404);
  });

  it("refuses a save made against an older revision — another tab saved since — and takes one made against the current", async () => {
    expect(((await (await call(A, "PUT", "/api/reports/r-1", report("r-1"))).json()) as { rev: number }).rev).toBe(1);
    // Tab one saves against rev 1: rev 2.
    const one = await call(A, "PUT", "/api/reports/r-1", report("r-1"), { "if-match": "1" });
    expect(await one.json()).toEqual({ ok: true, rev: 2 });
    // Tab two still holds rev 1: refused, in Czech, and nothing changed.
    const two = await call(A, "PUT", "/api/reports/r-1", { ...report("r-1"), labName: "stale" }, { "if-match": "1" });
    expect(two.status).toBe(409);
    expect(((await two.json()) as { message: string }).message).toMatch(/jiném okně/);
    expect(JSON.parse(tables.reports[0].payload).labName).toBe("Lab");
    // An edit to a report deleted elsewhere is not a way to bring it back.
    const gone = await call(A, "PUT", "/api/reports/r-9", report("r-9"), { "if-match": "3" });
    expect(gone.status).toBe(409);
    expect(tables.reports.find((r) => r.id === "r-9")).toBeUndefined();
  });

  it("answers a body that is not JSON with a Czech 400, not a crash", async () => {
    const res = await call(A, "PUT", "/api/reports/r-1", new TextEncoder().encode("{not json").buffer as ArrayBuffer);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message: "Neplatný report." });
  });

  it("gives a refusal that named only a code a Czech sentence", async () => {
    const res = await call(A, "GET", "/api/nothing-here");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "not_found", message: expect.stringMatching(/obnovte/) });
  });

  it("turns an exception no route expected into a Czech 500", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const prepare = env.DB.prepare;
    (env.DB as { prepare: unknown }).prepare = () => {
      throw new Error("D1_ERROR: overloaded");
    };
    try {
      const res = await call(A, "GET", "/api/reports");
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toMatchObject({ error: "server_error" });
      expect(JSON.stringify(body)).not.toContain("D1_ERROR");
    } finally {
      (env.DB as { prepare: unknown }).prepare = prepare;
      spy.mockRestore();
    }
  });
});

describe("page images", () => {
  const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).buffer;

  it("round-trips for the owner, under the type it was sent as", async () => {
    await call(A, "PUT", "/api/reports/r-1", report("r-1"));
    const put = await call(A, "PUT", "/api/reports/r-1/1", jpeg(), { "content-type": "image/jpeg", "x-image-width": "800", "x-image-height": "1100" });
    expect(put.status).toBe(200);
    expect(tables.pages).toEqual([{ report_id: "r-1", page_num: 1, kv_key: "u-a/r-1/page_1", width: 800, height: 1100 }]);

    const get = await call(A, "GET", "/api/pages/r-1/1");
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toBe("image/jpeg");
    expect(get.headers.get("cache-control")).toContain("private");
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(new Uint8Array(jpeg()));
  });

  it("is invisible to another account, and cannot be attached to another's report", async () => {
    await call(A, "PUT", "/api/reports/r-1", report("r-1"));
    await call(A, "PUT", "/api/reports/r-1/1", jpeg(), { "content-type": "image/jpeg" });
    expect((await call(B, "GET", "/api/pages/r-1/1")).status).toBe(404);
    expect((await call(B, "PUT", "/api/reports/r-1/2", jpeg(), { "content-type": "image/jpeg" })).status).toBe(404);
    expect(tables.pages).toHaveLength(1);
  });

  it("refuses anything that is not an image, and a page number past the cap", async () => {
    await call(A, "PUT", "/api/reports/r-1", report("r-1"));
    expect((await call(A, "PUT", "/api/reports/r-1/1", jpeg(), { "content-type": "application/pdf" })).status).toBe(400);
    expect((await call(A, "PUT", "/api/reports/r-1/31", jpeg(), { "content-type": "image/jpeg" })).status).toBe(404);
  });
});

describe("delete", () => {
  it("removes the row, the page rows and the images together", async () => {
    await call(A, "PUT", "/api/reports/r-1", report("r-1"));
    await call(A, "PUT", "/api/reports/r-1/1", new Uint8Array([1]).buffer, { "content-type": "image/jpeg" });
    await call(A, "PUT", "/api/reports/r-1/2", new Uint8Array([2]).buffer, { "content-type": "image/jpeg" });
    const pages = env.PAGES as unknown as { _store: Map<string, unknown> };
    expect(pages._store.size).toBe(2);

    const res = await call(A, "DELETE", "/api/reports/r-1");
    expect(res.status).toBe(200);
    expect(tables.reports).toEqual([]);
    expect(tables.pages).toEqual([]);
    expect(pages._store.size).toBe(0);
  });

  it("is not something another account can do", async () => {
    await call(A, "PUT", "/api/reports/r-1", report("r-1"));
    expect((await call(B, "DELETE", "/api/reports/r-1")).status).toBe(404);
    expect(tables.reports).toHaveLength(1);
  });
});

describe("settings", () => {
  it("refuses a settings save against an older revision", async () => {
    const first = (await (await call(A, "PUT", "/api/settings", { learned: {} })).json()) as { rev: number };
    expect(first.rev).toBe(1);
    expect((await call(A, "PUT", "/api/settings", { learned: { a: ["x"] } }, { "if-match": "1" })).status).toBe(200);
    expect((await call(A, "PUT", "/api/settings", { learned: {} }, { "if-match": "1" })).status).toBe(409);
  });

  it("round-trips a JSON object and starts empty", async () => {
    expect(await (await call(A, "GET", "/api/settings")).json()).toEqual({});
    expect((await call(A, "PUT", "/api/settings", { learned: { glukoza: ["S-GLU"] } })).status).toBe(200);
    // With its revision, which the next save names (If-Match).
    expect(await (await call(A, "GET", "/api/settings")).json()).toEqual({ learned: { glukoza: ["S-GLU"] }, _rev: 1 });
    // Someone else's settings are their own.
    expect(await (await call(B, "GET", "/api/settings")).json()).toEqual({});
  });

  it("refuses anything but an object", async () => {
    expect((await call(A, "PUT", "/api/settings", [1, 2])).status).toBe(400);
  });

  /**
   * `settings.aiAsked` files the mapping model's answer per printed name —
   * decision, id, confidence, reason, model, date — at ~200 bytes a name.
   * The cap was 64 kB, which a few hundred unmapped names from an unknown
   * lab pass, and every save after that failed with the client's generic
   * „Přiřazení se nepodařilo uložit." — with no way to learn why.
   */
  it("keeps a 300 kB settings body, and refuses a 600 kB one saying what is too large", async () => {
    // One asked name, as aiMapping.ts stores it; ASCII, so bytes are chars.
    const asked = (i: number) => [
      `S_Parametr_${String(i).padStart(5, "0")}`,
      { decision: "unknown", canonicalId: null, confidence: "low", reason: "Nazev nelze bez dalsiho kontextu priradit k polozce katalogu.", model: "claude-haiku-4-5", at: "2026-09-19T10:00:00.000Z" },
    ];
    // Sized from one entry's bytes, not by re-serialising the whole object
    // per name: that was quadratic and timed out under a loaded machine.
    const perEntry = JSON.stringify(Object.fromEntries([asked(0)])).length;
    const settingsOf = (kb: number) => {
      const out: Record<string, unknown> = {};
      for (let i = 0; i < Math.ceil((kb * 1024) / perEntry) + 24; i++) {
        const [name, record] = asked(i);
        out[name as string] = record;
      }
      return { aiAsked: out };
    };
    const kept = settingsOf(300);
    expect((await call(A, "PUT", "/api/settings", kept)).status).toBe(200);
    expect(await (await call(A, "GET", "/api/settings")).json()).toEqual({ ...kept, _rev: 1 });

    const res = await call(A, "PUT", "/api/settings", settingsOf(600));
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("too_large");
    expect(body.message).toMatch(/^Nastavení účtu \(přiřazení názvů, vlastní parametry a AI kontext\) je příliš velké: 6\d\d kB, nejvýše 512 kB\.$/);
    // The refusal kept the last good settings.
    expect(await (await call(A, "GET", "/api/settings")).json()).toEqual({ ...kept, _rev: 1 });
  });
});

/**
 * Who processes a page, answered by the deployment.
 *
 * workers/portal-extract is config over the extractor's code, so a
 * `GEMINI_API_KEY` secret and a `PHOTO_READERS` var would send redacted page
 * images of real family data to Google while /soukromi still named Anthropic
 * alone (docs/security-review-gemini.md, finding 1). The privacy page is
 * reachable logged out, so this route is public — it says nothing the demo's
 * own /api/status does not already say to anyone.
 */
describe("GET /api/processors", () => {
  const extractStatus = (body: unknown, status = 200) =>
    ({
      fetch: async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    }) as unknown as Fetcher;

  const ask = () => worker.fetch(new Request("https://portal/api/processors"), env);

  it("reports the extractor's pair without a session", async () => {
    env.EXTRACT = extractStatus({ photoReaders: "sonnet+gpt", aiProvider: "openrouter" });
    const res = await ask();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ photoReaders: "sonnet+gpt", aiProvider: "openrouter" });
  });

  it("answers null when the extractor cannot be asked, so the page claims more rather than less", async () => {
    env.EXTRACT = extractStatus({ error: "nope" }, 500);
    expect(await (await ask()).json()).toEqual({ photoReaders: null, aiProvider: null });

    // An extractor deployed before the route was reported: the pair alone.
    env.EXTRACT = extractStatus({ photoReaders: "sonnet+gemini" });
    expect(await (await ask()).json()).toEqual({ photoReaders: "sonnet+gemini", aiProvider: null });

    env.EXTRACT = { fetch: async () => { throw new Error("down"); } } as unknown as Fetcher;
    expect(await (await ask()).json()).toEqual({ photoReaders: null, aiProvider: null });
  });
});

/**
 * What the operator's log may hold.
 *
 * The extractor's refusal used to be logged with its `message`, and a Gemini
 * body that will not parse produced a message V8 built out of the model's own
 * output — a fragment of the patient's page, in Workers observability
 * (docs/security-review-gemini.md, finding 6). Status and error code are the
 * part that helps and the part that is ours.
 */
describe("the extract refusal log", () => {
  it("logs the status and the code, never the extractor's message", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((m?: unknown) => void logged.push(String(m)));
    extract = fakeExtract({
      status: 502,
      body: { error: "extraction_failed", message: "Unexpected token 'O', \"Omlouvám se, Jan Novák\"... is not valid JSON" },
    });
    env.EXTRACT = extract.fetcher;

    await extractPage(A, { rowsText: "x" });

    expect(logged.join(" ")).toContain("502");
    expect(logged.join(" ")).toContain("extraction_failed");
    expect(logged.join(" ")).not.toContain("Novák");
    expect(logged.join(" ")).not.toContain("Omlouvám");
    spy.mockRestore();
  });
});


/**
 * The per-person ceiling.
 *
 * `PORTAL_USD_LIMIT` is the deployment's answer for everyone who has no
 * number of their own; `budget_usd` on the account overrides it so one
 * person can be raised — or paused — without moving the family. The pair
 * that matters is the last two: a raise must not leak into the next
 * account, and 0 must not be read as "unset".
 */
describe("a person's own budget", () => {
  const statusOf = async (user: { id: string }) =>
    (await (await call(user, "GET", "/api/status")).json()) as {
      budget: { budgetUsd: number; remainingUsd: number; frozen: boolean; spentUsd: number };
    };

  it("falls back to PORTAL_USD_LIMIT when the account has none", async () => {
    expect((await statusOf(A)).budget.budgetUsd).toBe(5);
  });

  it("carries the document allowance beside the ledger, so the shell loads both in one call", async () => {
    tables.users[0].doc_used = 3;
    const status = (await (await call(A, "GET", "/api/status")).json()) as { allowance: unknown };
    expect(status.allowance).toEqual({ free: 5, purchased: 0, used: 3, remaining: 2 });
  });

  it("uses the account's own number when it has one", async () => {
    tables.users[0].budget_usd = 20;
    const { budget } = await statusOf(A);
    expect(budget.budgetUsd).toBe(20);
    expect(budget.remainingUsd).toBe(20);
  });

  it("raises only that person, not the one beside them", async () => {
    tables.users[0].budget_usd = 20;
    expect((await statusOf(A)).budget.budgetUsd).toBe(20);
    expect((await statusOf(B)).budget.budgetUsd).toBe(5);
  });

  it("spends an extract against the raised ceiling", async () => {
    tables.users[0].budget_usd = 20;
    const res = await extractPage(A, { rowsText: "0\tS_Glukóza | 5,32" });
    const data = (await res.json()) as { budget: { budgetUsd: number } };
    expect(res.status).toBe(200);
    expect(data.budget.budgetUsd).toBe(20);
  });

  it("refuses a frozen person in Czech, with a decimal comma", async () => {
    // A ceiling of 2.5 is legal (moje-krev-budget.mjs takes any number), and
    // a template literal would print it as "2.5 USD" under a screen that
    // writes every other number with a comma.
    tables.users[0].budget_usd = 2.5;
    await recordUserSpendUsd(env.BUDGET as KVNamespace, A.id, monthOf(), 3);
    for (const [path, body] of [
      ["/api/extract", { rowsText: "x" }],
      ["/api/map", { names: [], catalog: [] }],
    ] as const) {
      const res = await call(A, "POST", path, body);
      const data = (await res.json()) as { error: string; message: string };
      expect(res.status).toBe(402);
      expect(data.error).toBe("budget_exhausted");
      expect(data.message).toContain("(2,50 USD)");
      expect(data.message).not.toMatch(/\d\.\d/);
    }
  });

  it("lets a raise thaw someone the old ceiling had frozen", async () => {
    await recordUserSpendUsd(env.BUDGET as KVNamespace, A.id, monthOf(), 6);
    expect((await statusOf(A)).budget.frozen).toBe(true);
    // The ledger is untouched; only the ceiling moves.
    tables.users[0].budget_usd = 20;
    const { budget } = await statusOf(A);
    expect(budget.frozen).toBe(false);
    expect(budget.spentUsd).toBeCloseTo(6, 5);
    const res = await extractPage(A, { rowsText: "x" });
    expect(res.status).toBe(200);
  });

  it("treats 0 as a freeze, not as an absent value", async () => {
    // `??` and not `||`: with `||` a stored 0 would fall through to 5 and
    // the pause would silently be a full budget.
    tables.users[0].budget_usd = 0;
    const { budget } = await statusOf(A);
    expect(budget.budgetUsd).toBe(0);
    expect(budget.frozen).toBe(true);
    const res = await extractPage(A, { rowsText: "x" });
    expect(res.status).toBe(402);
  });
});
