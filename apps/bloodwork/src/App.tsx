/**
 * App shell. All state is in memory — reload and the session is gone, which is
 * the privacy guarantee the demo makes rather than a limitation to work around.
 *
 * Layout: a left rail for everything to do with *which* documents are loaded
 * (upload, the list, clearing them) and a reading area on the right for
 * everything to do with what they say. That split is the one the Streamlit
 * original had, and it is the right one — ingest is a side activity you return
 * to, not a card that sits at the bottom of every screen you read.
 *
 * The rail can be put away. Below 1080px it is an off-canvas drawer; above it,
 * a column the reader can collapse to give the 316px to a wide table. Which of
 * those two the toggle moves is decided by the width alone, and whether the
 * column was left collapsed is remembered — the second display preference this
 * app persists, after the theme. Nothing about a patient is stored anywhere.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getStatus, type Budget } from "@bw/api-client";
import { buildChatContext } from "@bw/lab-core";
import {
  type AnalyteDef,
  type LabReport,
  type Measurement,
  Registry,
  buildTrends,
  count,
  distinctIdentities,
  reviewOf,
  czDate,
} from "@bw/lab-core";
import {
  type Admission,
  EMPTY as NOTHING_LOADED,
  answer as answerIdentity,
  clearAll,
  mapReports,
  pending as pendingIdentity,
  preload,
  receive,
  remove as removeReport,
} from "./lib/admission";
import ChatPanel from "./ui/ChatPanel";
import IdentityGate from "./ui/IdentityGate";
import MappingTab from "./ui/MappingTab";
import PatientCard from "./ui/PatientCard";
import Sidebar from "./ui/Sidebar";
import { answerStorageNote, processorPhrase, retentionNote, ThemeSwitch, type Processors } from "@bw/ui-kit";
import SummaryTab from "./ui/SummaryTab";
import TrendsTab from "./ui/TrendsTab";
import VerifyTab from "./ui/VerifyTab";

/**
 * Whether the rail is a permanent column or an off-canvas drawer. Must stay in
 * step with the breakpoint in styles.css: above it the rail owns a grid
 * column, below it the rail is an overlay and this whole idea does not apply.
 */
const RAIL_COLUMN = "(min-width: 1080px)";

/**
 * Is the rail wide enough to be a column right now?
 *
 * The toggle has to know, because the same button answers two different
 * questions at the two layouts, and `aria-expanded` has to be true of the one
 * the reader can actually see.
 */
function useRailIsColumn(): boolean {
  const [isColumn, setIsColumn] = useState(() => {
    try {
      return window.matchMedia(RAIL_COLUMN).matches;
    } catch {
      // No matchMedia: assume the desktop layout, which is the one the CSS
      // gives by default.
      return true;
    }
  });
  useEffect(() => {
    let mq: MediaQueryList;
    try {
      mq = window.matchMedia(RAIL_COLUMN);
    } catch {
      return;
    }
    const onChange = () => setIsColumn(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return isColumn;
}

/**
 * Whether the rail was last left collapsed, alongside the theme in
 * localStorage. Like the theme it is a display preference and says nothing
 * about a patient — and a reader who put the rail away to read a wide table
 * did not ask to be given it back on every reload.
 */
const RAIL_KEY = "bloodwork-rail";

function storedCollapsed(): boolean {
  try {
    return localStorage.getItem(RAIL_KEY) === "collapsed";
  } catch {
    // Private mode, or storage blocked. Expanded is the honest default: the
    // rail is where uploading lives.
    return false;
  }
}

type TabId = "trends" | "summary" | "verify" | "mapping" | "chat";
const TABS: Array<[TabId, string]> = [
  ["trends", "📈 Trendy"],
  ["summary", "📝 Souhrn změn"],
  ["verify", "🔍 Ověření"],
  ["mapping", "🗂️ Přiřazení názvů"],
  ["chat", "💬 Zeptat se"],
];

/**
 * One tab panel. Rendered whether or not it is the active tab; `hidden` is what
 * takes it off the screen, so its subtree keeps its state while the reader is
 * looking at something else.
 *
 * `hidden` rather than a CSS class because it also removes the panel from the
 * accessibility tree and from sequential focus — a class that only sets
 * `display: none` would need all three behaviours re-implemented, and a
 * keyboard user tabbing into an invisible panel is the failure that follows
 * from getting it wrong.
 */
function Panel({
  id,
  active,
  children,
}: {
  id: TabId;
  active: TabId;
  children: React.ReactNode;
}) {
  return (
    <div
      id={`tabpanel-${id}`}
      role="tabpanel"
      aria-labelledby={`tab-${id}`}
      hidden={active !== id}
    >
      {children}
    </div>
  );
}

export default function App() {
  /**
   * Everything loaded, plus anything still waiting to be identified.
   *
   * An upload is not a report the app has until it is known whose it is —
   * `admission.ts` holds it in between. `reports` below is the loaded set and
   * is what every screen reads, so nothing renders a document that has not
   * passed the guard.
   */
  const [admission, setAdmission] = useState<Admission>(NOTHING_LOADED);
  const reports = admission.admitted;
  const identityQuestion = pendingIdentity(admission);

  /** Rewrite the reports in place — a correction, or an accepted mapping. */
  const editReports = useCallback(
    (fn: (r: LabReport) => LabReport) => setAdmission((s) => mapReports(s, fn)),
    [],
  );
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [tab, setTab] = useState<TabId>("trends");
  const [budget, setBudget] = useState<Budget | null>(null);
  const [maxPages, setMaxPages] = useState(12);
  // Which route and reader pair the deployment actually runs, straight from
  // /api/status. Empty until it answers, and after a failure — which the copy
  // reads as "name every processor", never as "name fewer" (@bw/ui-kit,
  // processors.ts).
  const [processors, setProcessors] = useState<Processors>({});
  const [unlocked, setUnlocked] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Two separate states for two separate layouts, deliberately not one.
  // `drawer` is the overlay below 1080px; `railCollapsed` is the missing grid
  // column above it. Sharing one flag meant a rail put away on a desktop came
  // back as a drawer sitting open over a phone screen.
  const [drawer, setDrawer] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(storedCollapsed);
  const railIsColumn = useRailIsColumn();
  // Crossing the breakpoint retires the drawer. `drawer` is inert while the
  // rail is a column, so a drawer opened on a phone survived a widen and then
  // reappeared — already open, over the reading area, unasked for — the moment
  // the window narrowed again. A tablet rotation was enough to trigger it.
  useEffect(() => {
    if (railIsColumn) setDrawer(false);
  }, [railIsColumn]);
  /** Is the rail on screen right now, whichever layout is in force? */
  const railShown = railIsColumn ? !railCollapsed : drawer;
  // Bumped on every mapping acceptance: the Registry is mutable, so trends
  // need an explicit signal to rebuild.
  const [registryVersion, setRegistryVersion] = useState(0);
  // Set when another tab asks to show a row in its source document. `seq`
  // makes a repeat jump to the same row a new event rather than a no-op.
  const [focus, setFocus] = useState<{ reportId: string; rawName: string; seq: number } | null>(
    null,
  );
  // The shipped demo set, kept so "clear everything" is undoable. Clearing is
  // how you get rid of the sample patient before loading your own PDF; making
  // that a one-way door would be a trap.
  const demoReports = useRef<LabReport[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const [rs, defs] = await Promise.all([
          fetch("/demo/reports.json").then((r) => r.json() as Promise<LabReport[]>),
          fetch("/demo/registry.json").then((r) => r.json() as Promise<AnalyteDef[]>),
        ]);
        setRegistry(new Registry(defs));
        demoReports.current = rs;
        setAdmission((s) => preload(s, rs));
      } catch {
        setLoadError("Ukázková data se nepodařilo načíst.");
      }
    })();
    getStatus()
      .then((s) => {
        setBudget(s.budget);
        setMaxPages(s.maxPages);
        setProcessors({ aiProvider: s.aiProvider, photoReaders: s.photoReaders });
      })
      .catch(() => {
        /* status is best-effort; the pre-baked demo works without it */
      });
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(RAIL_KEY, railCollapsed ? "collapsed" : "open");
    } catch {
      /* preference just won't survive the reload */
    }
  }, [railCollapsed]);

  // Escape closes the drawer — it covers most of a phone screen, so getting
  // out of it must not depend on hitting the sliver of scrim beside it.
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawer(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer]);

  /** Curated interval for an analyte, when the table covers it. */
  const curatedRange = useCallback(
    (cid: string | null) => {
      const r = cid && registry ? registry.get(cid)?.referenceRange : null;
      return r ? { low: r[0], high: r[1] } : null;
    },
    [registry],
  );

  const trends = useMemo(
    () =>
      registry
        ? buildTrends(
            reports,
            (cid) => registry.displayName(cid),
            // A reading believed wrong is held out of the series; one that is
            // merely unconfirmed is plotted and marked. Both come from the
            // same authority the verification table uses, so a doubt cannot be
            // shown on one screen and dropped on the other.
            (m) => {
              const r = reviewOf(m, curatedRange);
              return r.level === "withheld" ? r.reason : null;
            },
            (m) => {
              const r = reviewOf(m, curatedRange);
              return r.level === "unconfirmed" ? r.reason : null;
            },
          )
        : new Map(),
    [reports, registry, registryVersion, curatedRange],
  );

  const correct = useCallback(
    (reportId: string, index: number, next: Measurement) => {
      editReports((r) =>
        r.id !== reportId
          ? r
          : { ...r, measurements: r.measurements.map((m, i) => (i === index ? next : m)) },
      );
    },
    [editReports],
  );

  const acceptMapping = useCallback(
    (rawName: string, canonicalId: string) => {
      if (!registry) return;
      registry.addSynonym(canonicalId, rawName);
      editReports((r) => ({
        ...r,
        measurements: r.measurements.map((m) =>
          m.rawAnalyteName === rawName ? { ...m, canonicalId } : m,
        ),
      }));
      setRegistryVersion((v) => v + 1);
    },
    [registry, editReports],
  );

  /**
   * Withdraw a mapping just accepted.
   *
   * Symmetrical with acceptMapping: the synonym is unlearned and every
   * measurement carrying that raw name goes back to unmapped, so the analyte
   * reappears on this screen exactly as it was.
   */
  const undoMapping = useCallback(
    (rawName: string, canonicalId: string) => {
      if (!registry) return;
      registry.removeSynonym(canonicalId, rawName);
      editReports((r) => ({
        ...r,
        measurements: r.measurements.map((m) =>
          m.rawAnalyteName === rawName ? { ...m, canonicalId: null } : m,
        ),
      }));
      setRegistryVersion((v) => v + 1);
    },
    [registry, editReports],
  );

  /** Open the verification tab on a specific transcribed row. */
  const showSource = useCallback((reportId: string, rawName: string) => {
    setFocus({ reportId, rawName, seq: Date.now() });
    setTab("verify");
    setDrawer(false);
  }, []);

  /**
   * Jump from an analyte to the row it was read from — used by the summary,
   * where the reader's next question about a surprising number is "where does
   * that come from". Resolves to the most recent report that carries it.
   */
  const showAnalyteSource = useCallback(
    (canonicalId: string) => {
      const ordered = [...reports].sort((a, b) =>
        (b.reportDate ?? "").localeCompare(a.reportDate ?? ""),
      );
      for (const r of ordered) {
        const m = r.measurements.find((x) => x.canonicalId === canonicalId);
        if (m) return showSource(r.id, m.rawAnalyteName);
      }
    },
    [reports, showSource],
  );

  const chatContext = useMemo(() => buildChatContext(reports, trends), [reports, trends]);
  // Analytes excluded from every trend. Without saying so, "Všechny (20)" reads
  // as the complete picture while two measurements are quietly missing.
  const unmappedNames = useMemo(
    () => [
      ...new Set(
        reports.flatMap((r) =>
          r.measurements.filter((m) => m.canonicalId === null).map((m) => m.rawAnalyteName),
        ),
      ),
    ],
    [reports],
  );
  const frozen = budget?.frozen ?? false;
  // One report decides both fields. Looked up independently — the first
  // report with a name, the first with a rodné číslo — two loaded patients
  // could pair one's name with the other's number, and the bar is exactly what
  // a chart screenshotted for the record carries.
  const identities = useMemo(() => distinctIdentities(reports), [reports]);
  const patient = identities[0]?.name ?? undefined;
  const patientId = identities[0]?.id ?? undefined;
  const dateRange = useMemo(() => {
    const dates = reports.map((r) => r.reportDate).filter((d): d is string => !!d).sort();
    if (dates.length === 0) return null;
    const first = czDate(dates[0]);
    const last = czDate(dates[dates.length - 1]);
    return first === last ? first : `${first} – ${last}`;
  }, [reports]);

  /**
   * The one control for "is the rail on screen". Which state it moves depends
   * on the layout, and only on the layout — so neither can be left in a
   * position the other has to undo.
   */
  const toggleRail = useCallback(() => {
    if (railIsColumn) setRailCollapsed((c) => !c);
    else setDrawer((d) => !d);
  }, [railIsColumn]);

  const hasData = reports.length > 0;
  const demoLoaded =
    demoReports.current.length > 0 &&
    reports.some((r) => demoReports.current.some((d) => d.id === r.id));

  return (
    <div className="app">
      {/* Outside every panel and above the tab strip's stacking context. The
          question is about which patient the app is showing, so it has to be
          answerable whatever tab is open — and it must survive the upload
          panel unmounting when the demo budget runs out mid-file. */}
      {identityQuestion?.warning && (
        <IdentityGate
          // Keyed by report, so an answer given to one file cannot be
          // delivered to whichever file takes its place in the queue.
          key={identityQuestion.report.id}
          fileName={identityQuestion.report.sourceFile}
          warning={identityQuestion.warning}
          onReplace={() => {
            setAdmission((s) => answerIdentity(s, identityQuestion.report.id, "replace"));
            // The old patient's rows are gone; a verification pane still
            // pointing at one of them would be pointing at nothing.
            setFocus(null);
          }}
          onAdd={() => setAdmission((s) => answerIdentity(s, identityQuestion.report.id, "add"))}
          onDiscard={() =>
            setAdmission((s) => answerIdentity(s, identityQuestion.report.id, "discard"))
          }
        />
      )}
      <header className="topbar">
        <button
          className="drawer-toggle"
          aria-expanded={railShown}
          aria-controls="rail"
          title={railShown ? "Skrýt panel dokumentů" : "Otevřít panel dokumentů"}
          onClick={toggleRail}
        >
          {/* Decorative: the accessible name stays the visible "Dokumenty", and
              the open/closed state is carried by aria-expanded rather than by
              renaming the control, which is what a disclosure button should do. */}
          <span aria-hidden="true">☰</span> <span>Dokumenty</span>
        </button>
        <div className="brand">
          <span className="mark" aria-hidden="true">
            🩸
          </span>
          <span className="name">Vývoj krevních testů</span>
          <span className="sub">přepis · ověření · trend</span>
        </div>

        {/* Who this is, on every tab. With two patients' reports loaded,
            nothing on a trend screen otherwise says whose liver enzymes are
            shown — and a chart screenshotted for the record must carry it. */}
        <div className="patient-bar">
          {hasData ? (
            <>
              <span className="pname">{patient ?? "Neznámý pacient"}</span>
              {patientId && (
                <>
                  <span className="dot" aria-hidden="true">
                    ·
                  </span>
                  <span className="pid">{patientId}</span>
                </>
              )}
              {/* Said, not left to be inferred. Two patients in one set is
                  only reachable by answering "Přidat i tak" to the upload
                  guard, and once there, a single name at the top of every tab
                  would speak for numbers that are not that patient's. */}
              {identities.length > 1 && (
                <span className="pmulti">
                  {count(identities.length, "pacient", "pacienti", "pacientů")} v jednom grafu
                </span>
              )}
              {dateRange && <span className="prange">{dateRange}</span>}
            </>
          ) : (
            <span className="muted">Žádný pacient</span>
          )}
        </div>

        <ThemeSwitch />
      </header>

      <div className={`shell${railIsColumn && railCollapsed ? " rail-collapsed" : ""}`}>
        <button
          className={`scrim${drawer ? " open" : ""}`}
          aria-label="Zavřít panel dokumentů"
          tabIndex={drawer ? 0 : -1}
          onClick={() => setDrawer(false)}
        />
        <Sidebar
          id="rail"
          open={drawer}
          onClose={() => setDrawer(false)}
          reports={reports}
          registry={registry}
          frozen={frozen}
          budget={budget}
          maxPages={maxPages}
          processors={processors}
          demoLoaded={demoLoaded}
          canRestoreDemo={demoReports.current.length > 0}
          // Not a plain upsert any more. A report is published *while* it is
          // being read, once per page that lands, and `receive` both replaces
          // the previous partial and decides whether the document may join the
          // loaded set at all — see lib/admission.ts.
          onReport={(r, done) => setAdmission((s) => receive(s, r, done))}
          onBudget={setBudget}
          onUnlock={() => setUnlocked(true)}
          onRemove={(id) => setAdmission((s) => removeReport(s, id))}
          onClearAll={() => {
            setAdmission(clearAll);
            setFocus(null);
          }}
          onRestoreDemo={() => setAdmission((s) => preload(s, demoReports.current))}
          // Opening a report is not the same as pointing at a row in it: no
          // row name, so verification switches document and waits.
          onPickReport={(id) => showSource(id, "")}
        />

        <main className="main">
          {/* Above the tab strip, so it is read before a question is chosen.
              The app used to open on an empty Trends tab: the reader had to
              pick an analyte before it told them anything, and the only
              patient context was one line in the top bar. Outside the panels
              on purpose — it is true of every tab, and a chart screenshotted
              from any of them should have it above. */}
          {hasData && registry && <PatientCard reports={reports} trends={trends} />}

          {/* No tabs with nothing loaded: every one of them leads to an empty
              screen, and offering four ways to see nothing is not a choice. */}
          {hasData && (
          <div className="tabs-wrap">
            {/* A real tablist: left/right move between tabs, which is what a
                keyboard user expects the moment the strip announces itself as
                one. */}
            <nav
              className="tabs"
              role="tablist"
              onKeyDown={(e) => {
                const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                if (!step) return;
                e.preventDefault();
                const i = TABS.findIndex(([id]) => id === tab);
                const next = TABS[(i + step + TABS.length) % TABS.length][0];
                setTab(next);
                const el = e.currentTarget.querySelectorAll("button")[
                  (i + step + TABS.length) % TABS.length
                ] as HTMLButtonElement | undefined;
                el?.focus();
              }}
            >
              {TABS.map(([id, label]) => (
                <button
                  key={id}
                  role="tab"
                  id={`tab-${id}`}
                  aria-controls={`tabpanel-${id}`}
                  aria-selected={tab === id}
                  tabIndex={tab === id ? 0 : -1}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </nav>
          </div>
          )}

          {loadError && <div className="banner warn">{loadError}</div>}

          {frozen && (
            <div className="banner warn">
              Demo vyčerpalo svůj rozpočet na AI funkce ({budget?.budgetUsd} USD). Nahrávání
              a chat jsou vypnuté; ukázková data fungují dál.
            </div>
          )}

          {demoLoaded && (
            <div className="banner">
              <details>
                <summary>
                  Ukázková data — <strong>smyšlený pacient</strong>, žádné reálné
                  zdravotní údaje. Co se děje s vlastním PDF nebo fotkou?
                </summary>
                <p>
                  Vlastní PDF i fotka se čtou ve vašem prohlížeči a nikam se neukládají.{" "}
                  <strong>
                    Obrázky stránek — včetně hlavičky se jménem a rodným číslem — se ale
                    posílají ke zpracování {processorPhrase(processors)}
                  </strong>{" "}
                  a projdou serverem této ukázky. Zpracování běží v placeném režimu.{" "}
                  {retentionNote(processors)}{answerStorageNote(processors)} Po zavření stránky po nich tady nezůstane stopa.
                </p>
              </details>
            </div>
          )}

          {!registry ? (
            <p className="muted">Načítám…</p>
          ) : !hasData ? (
            <div className="empty">
              <div className="glyph" aria-hidden="true">
                🩸
              </div>
              <h2>Žádný načtený report</h2>
              <p>
                Nahrajte laboratorní PDF v levém panelu — přepíše se, ověří proti
                zdrojové stránce a vynese do grafu. Nebo se vraťte k ukázkovému
                pacientovi.
              </p>
              {demoReports.current.length > 0 && (
                <button
                  className="btn accent"
                  onClick={() => setAdmission((s) => preload(s, demoReports.current))}
                >
                  Načíst ukázková data
                </button>
              )}
              {/* Only when the rail is actually away. With it on screen this
                  pointed at something already visible, and above 1080px it
                  used to be present-but-display:none, which is the same
                  mistake spelled in CSS. */}
              {!railShown && (
                <button
                  className="btn drawer-toggle"
                  aria-expanded={railShown}
                  aria-controls="rail"
                  onClick={toggleRail}
                >
                  Otevřít panel dokumentů
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Every panel stays mounted and the inactive ones are hidden,
                  rather than `tab === x && <Panel/>`. Unmounting took the
                  panel's state with it: the charts you had opened, the chat you
                  were having, a correction typed but not yet saved. Nine pieces
                  of state across five tabs, all of it work the reader had done.
                  Hiding is also what the tablist already promises — switching
                  tabs is meant to change the view, not discard it. */}
              <Panel id="trends" active={tab}>
                <TrendsTab trends={trends} unmappedNames={unmappedNames} />
              </Panel>
              <Panel id="summary" active={tab}>
                <SummaryTab trends={trends} onShowSource={showAnalyteSource} />
              </Panel>
              <Panel id="verify" active={tab}>
                <VerifyTab
                  reports={reports}
                  onCorrect={correct}
                  focus={focus}
                  displayName={(cid) => registry.displayName(cid)}
                  curatedRange={curatedRange}
                />
              </Panel>
              <Panel id="mapping" active={tab}>
                <MappingTab
                  reports={reports}
                  registry={registry}
                  onMap={acceptMapping}
                  onUndoMap={undoMapping}
                  onShowSource={showSource}
                />
              </Panel>
              <Panel id="chat" active={tab}>
                <ChatPanel
                  dataContext={chatContext}
                  frozen={frozen}
                  unlocked={unlocked}
                  available={Boolean(import.meta.env.VITE_TURNSTILE_SITE_KEY)}
                  onBudget={setBudget}
                />
              </Panel>

              <p className="muted" style={{ marginTop: 18 }}>
                Hodnoty, jednotky i meze počítá deterministický kód, ne model. Model pouze
                přepisuje, co je vytištěno.
                {budget && !frozen && (
                  <>
                    {" "}
                    · Rozpočet dema: {budget.spentUsd.toFixed(2)} / {budget.budgetUsd} USD
                  </>
                )}
              </p>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
