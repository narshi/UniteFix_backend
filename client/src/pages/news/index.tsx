/**
 * Newspapers on the web.
 *
 *   /news/e/:token   a shared edition: the paper, the date and the top half of
 *                    page one, fading out — then "read the rest in the app"
 *                    on Android; on iPhone and computers, sign in with the
 *                    phone number and read it here (web-read.tsx)
 *   /news/p/:code    a paper's follow page (the link and QR code papers post)
 *   /news/read/:id   the full reader, opened with a signed, expiring link —
 *                    inside the app, or in the browser after signing in
 *
 * Newsprint rather than dashboard: warm paper, black ink, a serif masthead
 * face that also covers Kannada and Devanagari.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useWebSignIn, useSession, SignInDialog, SignedInLine, openEdition, newsApi, NeedsSignIn, WebAdBar } from "./web-read";

const PLAY = "https://play.google.com/store/apps/details?id=com.unitefix.app";
const serif = { fontFamily: '"Noto Serif", "Noto Serif Kannada", "Noto Serif Devanagari", Georgia, serif' } as const;
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const longDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export const isNewsPath = (p: string) => /^\/news\/(e|p|read)\//.test(p);

type SharedEdition = {
  id: number; paper: string; logoUrl: string | null; language: string; languageLabel: string; city: string | null; editionDate: string; title: string;
  headline: string | null; pageCount: number; previewUrl: string | null; available: boolean; paperCode: string;
};
type PublicPaper = {
  id: number; code: string | null; name: string; languageLabel: string; city: string | null; frequency: string; description: string | null; logoUrl: string | null; followers: number;
  keepsDays: number; editions: Array<{ id: number; editionDate: string; title: string; headline: string | null; pageCount: number; previewUrl: string | null; shareUrl: string }>;
};

const platform = () => {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return /android/i.test(ua) ? "android" : /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && "ontouchend" in document) ? "ios" : "desktop";
};
/** Opens the app at this place when it is installed; otherwise Android goes to the Play Store. */
const appLink = (path: string) => `intent://${path}#Intent;scheme=unitefix;package=com.unitefix.app;S.browser_fallback_url=${encodeURIComponent(PLAY)};end`;

function useNewsFonts() {
  useEffect(() => {
    if (document.getElementById("uf-news-font")) return;
    const l = document.createElement("link");
    l.id = "uf-news-font"; l.rel = "stylesheet";
    l.href = "https://fonts.googleapis.com/css2?family=Noto+Serif:wght@400;600;700&family=Noto+Serif+Kannada:wght@500;700&display=swap";
    document.head.appendChild(l);
  }, []);
}

function useJson<T>(url: string) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  useEffect(() => {
    let on = true;
    fetch(url).then(async r => {
      const b = await r.json().catch(() => null);
      if (!on) return;
      if (!r.ok) setState({ loading: false, error: b?.message ?? "Not found" }); else setState({ loading: false, data: b.data });
    }).catch(() => on && setState({ loading: false, error: "Could not load. Check your connection." }));
    return () => { on = false; };
  }, [url]);
  return state;
}

function Shell({ children }: { children: ReactNode }) {
  useNewsFonts();
  useEffect(() => { const prev = document.body.style.background; document.body.style.background = "#F5F1E8"; return () => { document.body.style.background = prev; }; }, []);
  return (
    <div className="min-h-screen bg-[#F5F1E8] text-[#16130F] antialiased">
      <header className="border-b-2 border-[#16130F]" style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}>
        <div className="mx-auto flex h-12 max-w-2xl items-center justify-between gap-3 px-4">
          <a href="https://unitefix.com" className="flex items-baseline gap-2"><span className="text-lg font-bold tracking-tight" style={serif}>UniteFix</span><span className="text-[11px] font-semibold uppercase tracking-[0.2em] text-[#A3271F]">News</span></a>
          <span className="text-xs text-[#6B6358]">Your local papers, free</span>
        </div>
      </header>
      <main className="mx-auto max-w-2xl px-4 pb-16">{children}</main>
    </div>
  );
}

function Masthead({ name, logoUrl, line }: { name: string; logoUrl: string | null; line: ReactNode }) {
  return (
    <div className="border-b border-[#16130F]/20 py-5 text-center">
      {logoUrl ? <img src={logoUrl} alt={name} className="mx-auto max-h-20 max-w-full object-contain" /> : null}
      <h1 className={`${logoUrl ? "mt-2 text-lg" : "text-3xl"} font-bold leading-tight`} style={{ ...serif, textWrap: "balance" as any }}>{name}</h1>
      <p className="mt-1 text-xs uppercase tracking-[0.16em] text-[#6B6358]">{line}</p>
    </div>
  );
}

function InstallCard({ title, body, path }: { title: string; body: ReactNode; path: string }) {
  const os = platform();
  return (
    <section className="rounded-xl border-2 border-[#16130F] bg-white p-5 shadow-[4px_4px_0_#16130F]">
      <h2 className="text-xl font-bold leading-snug" style={serif}>{title}</h2>
      <div className="mt-2 text-sm leading-relaxed text-[#3D372F]">{body}</div>
      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        {os === "android"
          ? <a href={appLink(path)} className="inline-flex min-h-[48px] items-center justify-center rounded-lg bg-[#A3271F] px-5 text-base font-semibold text-white">Open in the UniteFix app</a>
          : os === "ios"
            // No iPhone app yet: say so rather than send them to a store they cannot use.
            ? <a href={PLAY} target="_blank" rel="noreferrer" className="inline-flex min-h-[48px] items-center justify-center rounded-lg border border-[#16130F]/30 px-5 text-sm font-medium">Android phone? Get it on Google Play</a>
            : <a href={PLAY} target="_blank" rel="noreferrer" className="inline-flex min-h-[48px] items-center justify-center rounded-lg bg-[#A3271F] px-5 text-base font-semibold text-white">Install the UniteFix app</a>}
        {os === "android" && <a href={PLAY} className="inline-flex min-h-[48px] items-center justify-center rounded-lg border border-[#16130F]/30 px-5 text-sm font-medium">Get it on Google Play</a>}
      </div>
      <p className="mt-3 text-xs text-[#6B6358]">
        {os === "ios" ? "The UniteFix app is on Android today; the iPhone app is on its way." : "Free to read. Sign in with your phone number."}
      </p>
    </section>
  );
}

/** Readers without the app (iPhone, computer): sign in with the phone number and act here. */
function WebCard({ title, body, action, busyLabel, done, onAct, error }: { title: string; body: ReactNode; action: string; busyLabel: string; done?: ReactNode; onAct: () => Promise<void>; error: string | null }) {
  const os = platform();
  const [busy, setBusy] = useState(false);
  return (
    <section className="rounded-xl border-2 border-[#16130F] bg-white p-5 shadow-[4px_4px_0_#16130F]">
      <h2 className="text-xl font-bold leading-snug" style={serif}>{title}</h2>
      <div className="mt-2 text-sm leading-relaxed text-[#3D372F]">{body}</div>
      <div className="mt-4">
        {done ?? (
          <button type="button" disabled={busy} onClick={async () => { setBusy(true); try { await onAct(); } finally { setBusy(false); } }}
            className="inline-flex min-h-[48px] w-full items-center justify-center rounded-lg bg-[#A3271F] px-5 text-base font-semibold text-white disabled:opacity-60 sm:w-auto">
            {busy ? busyLabel : action}
          </button>
        )}
      </div>
      {error && <p role="alert" className="mt-3 rounded-lg bg-[#A3271F]/10 px-3 py-2 text-sm text-[#7A1D17]">{error}</p>}
      <SignedInLine />
      <p className="mt-3 text-xs text-[#6B6358]">
        {os === "ios" ? "The UniteFix iPhone app is on its way — your account and papers will be there when it arrives." : <>On an Android phone? <a href={PLAY} target="_blank" rel="noreferrer" className="text-[#A3271F] underline">Get the UniteFix app</a> for new-edition alerts.</>}
      </p>
    </section>
  );
}

/** Runs an action as the signed-in reader, asking them to sign in first when needed. */
function useSignedIn(reason: string) {
  const cfg = useWebSignIn();
  const [pending, setPending] = useState<null | (() => Promise<void>)>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (act: () => Promise<void>) => {
    setError(null);
    try { await act(); }
    catch (e: any) {
      if (e instanceof NeedsSignIn) setPending(() => act);
      else setError(e?.message ?? "Something went wrong. Try again.");
    }
  };
  const dialog = (
    <SignInDialog open={!!pending} cfg={cfg} reason={reason} onClose={() => setPending(null)}
      onDone={() => { const act = pending; setPending(null); if (act) void run(act); }} />
  );
  // Android keeps the app flow; iPhone and computers read here once sign-in is set up.
  const web = platform() !== "android" && !!cfg?.enabled;
  return { web, ready: cfg !== null, run, error, dialog };
}

function Missing({ text }: { text: string }) {
  return <div className="py-20 text-center"><p className="text-lg" style={serif}>{text}</p><a href={PLAY} className="mt-4 inline-block text-sm text-[#A3271F] underline">Get the UniteFix app</a></div>;
}

// ── a shared edition ──────────────────────────────────────────────────────

function SharedEditionPage({ token }: { token: string }) {
  const { data: e, error, loading } = useJson<SharedEdition>(`/api/public/news/e/${encodeURIComponent(token)}`);
  useEffect(() => { if (e) document.title = `${e.paper} — ${longDay(e.editionDate)}`; }, [e]);
  const reader = useSignedIn("Sign in with your mobile number to read the whole paper, free.");
  if (loading || (e?.available && !reader.ready)) return <Shell><p className="py-20 text-center text-[#6B6358]">Loading…</p></Shell>;
  if (error || !e) return <Shell><Missing text="This link is not valid any more." /></Shell>;
  const rest = Math.max(0, e.pageCount - 1);
  return (
    <Shell>
      <Masthead name={e.paper} logoUrl={e.logoUrl} line={<>{longDay(e.editionDate)}{e.title !== "Main edition" ? ` · ${e.title}` : ""}{e.city ? ` · ${e.city}` : ""}</>} />
      {e.headline && <p className="pt-4 text-center text-lg font-semibold leading-snug" style={{ ...serif, textWrap: "balance" as any }}>{e.headline}</p>}
      {e.available && e.previewUrl ? (
        <div className="relative mt-4 overflow-hidden rounded-sm bg-white shadow-sm ring-1 ring-black/10">
          <img src={e.previewUrl} alt={`The top half of page one of ${e.paper}`} className="block w-full select-none" draggable={false} onContextMenu={ev => ev.preventDefault()} />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-3/5 bg-gradient-to-b from-transparent via-[#F5F1E8]/85 to-[#F5F1E8]" />
        </div>
      ) : (
        <p className="mt-6 rounded-lg border border-[#16130F]/15 bg-white p-4 text-sm text-[#3D372F]">
          {e.available ? "This edition is ready to read in the app." : `This edition is no longer kept. The latest ${e.paper} is in the UniteFix app.`}
        </p>
      )}
      <div className="relative -mt-16">
        {e.available && reader.web ? (
          <WebCard
            title={`Read all ${e.pageCount} page${e.pageCount === 1 ? "" : "s"} free`}
            body={<>{rest > 0 ? <>You are seeing half of the front page. </> : null}Sign in with your mobile number to read the whole of <b>{e.paper}</b> here — page by page, like the printed paper.</>}
            action="Read the full paper" busyLabel="Opening…" error={reader.error}
            onAct={() => reader.run(() => openEdition(e.id))}
          />
        ) : <InstallCard
          title={e.available ? `Read all ${e.pageCount} page${e.pageCount === 1 ? "" : "s"} free on UniteFix` : `Read today's ${e.paper} on UniteFix`}
          path={e.available ? `news/e/${token}` : `news/p/${e.paperCode}`}
          body={<>{e.available && rest > 0 ? <>You are seeing half of the front page. </> : null}Install the UniteFix app to read the whole paper, follow <b>{e.paper}</b> and get every new edition the moment it comes out.</>}
        />}
      </div>
      {reader.dialog}
      <p className="mt-6 text-center text-xs text-[#6B6358]">Published by {e.paper} · {e.languageLabel}. UniteFix carries it with the publisher's permission.</p>
    </Shell>
  );
}

// ── a paper's follow page ─────────────────────────────────────────────────

function PaperPage({ code }: { code: string }) {
  const { data: p, error, loading } = useJson<PublicPaper>(`/api/public/news/p/${encodeURIComponent(code)}`);
  useEffect(() => { if (p) document.title = `${p.name} on UniteFix`; }, [p]);
  const reader = useSignedIn("Sign in with your mobile number to follow this paper and read every edition, free.");
  const signedIn = useSession();
  const [following, setFollowing] = useState<boolean | null>(null);
  useEffect(() => {
    setFollowing(null);
    if (!p || !signedIn || !reader.web) return;
    let on = true;
    newsApi<{ following: boolean }>(`/api/news/papers/${p.id}`).then(v => on && setFollowing(!!v?.following)).catch(() => null);
    return () => { on = false; };
  }, [p?.id, signedIn?.phone, reader.web]); // eslint-disable-line react-hooks/exhaustive-deps
  if (loading || !reader.ready) return <Shell><p className="py-20 text-center text-[#6B6358]">Loading…</p></Shell>;
  if (error || !p) return <Shell><Missing text="This paper is not on UniteFix." /></Shell>;
  const latest = p.editions[0];
  return (
    <Shell>
      <Masthead name={p.name} logoUrl={p.logoUrl} line={<>{p.languageLabel}{p.city ? ` · ${p.city}` : ""} · {p.frequency}</>} />
      {p.description && <p className="pt-4 text-center leading-relaxed text-[#3D372F]" style={{ textWrap: "pretty" as any }}>{p.description}</p>}
      {latest?.previewUrl && (
        <a href={latest.shareUrl} className="relative mt-5 block overflow-hidden rounded-sm bg-white shadow-sm ring-1 ring-black/10">
          <img src={latest.previewUrl} alt={`Front page, ${longDay(latest.editionDate)}`} className="block max-h-80 w-full object-cover object-top" />
          <span className="absolute left-2 top-2 rounded bg-[#16130F] px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-white">{latest.editionDate === istToday() ? "Today" : longDay(latest.editionDate)}</span>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-b from-transparent to-[#F5F1E8]" />
        </a>
      )}
      <div className="mt-5">
        {reader.web ? (
          <WebCard
            title={`Follow ${p.name}`}
            body={<>Every edition free, kept in your UniteFix account. {p.followers >= 25 ? <>{p.followers.toLocaleString("en-IN")} readers already follow.</> : null}</>}
            action="Follow" busyLabel="Following…" error={reader.error}
            done={following ? <p className="inline-flex min-h-[48px] items-center gap-2 rounded-lg bg-[#16130F]/5 px-4 text-base font-semibold">✓ You follow {p.name}</p> : undefined}
            onAct={() => reader.run(async () => { const r = await newsApi<{ following: boolean }>(`/api/news/papers/${p.id}/follow`, { on: true, source: "web" }); setFollowing(!!r?.following); })}
          />
        ) : <InstallCard title={`Follow ${p.name} on UniteFix`} path={`news/p/${code}`}
          body={<>Every edition in the app, free — with a notification the moment it comes out. {p.followers >= 25 ? <>{p.followers.toLocaleString("en-IN")} readers already follow.</> : null}</>} />}
      </div>
      {reader.web && p.editions.length > 0 && (
        <section className="mt-8">
          <h2 className="border-b border-[#16130F]/20 pb-2 text-xs font-semibold uppercase tracking-[0.16em] text-[#6B6358]">Recent editions</h2>
          <ul className="divide-y divide-[#16130F]/10">
            {p.editions.slice(0, 10).map(ed => (
              <li key={ed.id}>
                <a href={ed.shareUrl} className="flex min-h-[56px] items-center justify-between gap-3 py-3">
                  <span className="min-w-0">
                    <span className="block font-semibold" style={serif}>{ed.editionDate === istToday() ? "Today" : longDay(ed.editionDate)}{ed.title !== "Main edition" ? ` · ${ed.title}` : ""}</span>
                    {ed.headline && <span className="block truncate text-sm text-[#3D372F]">{ed.headline}</span>}
                  </span>
                  <span className="shrink-0 text-sm font-semibold text-[#A3271F]">Read ›</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {reader.dialog}
    </Shell>
  );
}

// ── the full reader (inside the app) ──────────────────────────────────────

function ReaderPage({ id }: { id: string }) {
  const qs = new URLSearchParams(window.location.search);
  const src = `/api/public/news/file/${encodeURIComponent(id)}?exp=${encodeURIComponent(qs.get("exp") ?? "")}&sig=${encodeURIComponent(qs.get("sig") ?? "")}`;
  const [doc, setDoc] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [page, setPage] = useState(1);
  // Like a printed paper: pages turn. "Scroll" keeps the long view with zoom.
  const [mode, setModeState] = useState<"book" | "scroll">(() => { try { return localStorage.getItem("uf-reader-mode") === "scroll" ? "scroll" : "book"; } catch { return "book"; } });
  const setMode = (m: "book" | "scroll") => { setModeState(m); try { localStorage.setItem("uf-reader-mode", m); } catch { /* private mode */ } };
  const inApp = typeof window !== "undefined" && !!(window as any).ReactNativeWebView;
  useEffect(() => {
    document.body.style.background = "#3A3631";
    let gone = false, d: any = null;
    (async () => {
      try {
        const { pdfjs, PDF_OPTIONS } = await import("@/lib/pdf");
        const lib = await pdfjs();
        const task = lib.getDocument({ url: src, ...PDF_OPTIONS, disableRange: true });
        task.onProgress = (p: { loaded: number; total: number }) => p.total && setProgress(Math.round((p.loaded / p.total) * 100));
        d = await task.promise;
        if (gone) { void d.destroy(); return; }
        setDoc(d);
      } catch (e: any) {
        if (gone) return;
        setError(e?.status === 403 ? "This reading link has expired. Go back and open the edition again."
          : e?.status === 410 || e?.status === 404 ? "This edition is no longer available."
          : `The edition could not be opened. Check your connection and try again.${e?.status ? ` (error ${e.status})` : e?.name ? ` (${e.name})` : ""}`);
      }
    })();
    return () => { gone = true; if (d) void d.destroy(); };
  }, [src]);
  const post = (msg: object) => { try { (window as any).ReactNativeWebView?.postMessage(JSON.stringify(msg)); } catch { /* not in the app */ } };
  useEffect(() => { if (doc) post({ type: "pages", pages: doc.numPages }); }, [doc]);
  useEffect(() => { if (doc) post({ type: "page", page }); }, [page, doc]);
  if (error) return <div className="grid min-h-screen place-items-center bg-[#3A3631] p-6 text-center text-white"><p className="max-w-xs">{error}</p></div>;
  if (!doc) return (
    <div className="grid min-h-screen place-items-center bg-[#3A3631] p-6 text-center text-white">
      <div><p>Opening the paper…</p><div className="mx-auto mt-3 h-1.5 w-48 overflow-hidden rounded bg-white/20"><div className="h-full bg-white transition-all" style={{ width: `${Math.max(5, progress)}%` }} /></div></div>
    </div>
  );
  const modeButton = (
    <button type="button" onClick={() => setMode(mode === "book" ? "scroll" : "book")} className="h-10 rounded-full bg-black/60 px-4 text-sm text-white">
      {mode === "book" ? "Scroll & zoom" : "Turn pages"}
    </button>
  );
  const top = inApp ? null : (
    <div className="fixed inset-x-0 top-0 z-20 flex h-14 items-center gap-2 bg-[#2A2622]/95 px-2" style={{ paddingTop: "env(safe-area-inset-top, 0px)", height: "calc(env(safe-area-inset-top, 0px) + 56px)" }}>
      <button type="button" onClick={() => (history.length > 1 ? history.back() : window.location.assign("https://unitefix.com"))} aria-label="Back"
        className="inline-flex h-10 shrink-0 items-center gap-1 rounded-full px-3 text-sm font-medium text-white hover:bg-white/10">‹ <span className="hidden sm:inline">Back</span></button>
      <WebAdBar editionId={id} />
    </div>
  );
  if (mode === "book") return <>{top}<BookView doc={doc} startPage={page} onPage={setPage} modeButton={modeButton} showPage={!inApp} top={inApp ? 0 : 56} /></>;
  return (
    <div className="min-h-screen bg-[#3A3631] pb-24" style={inApp ? undefined : { paddingTop: "calc(env(safe-area-inset-top, 0px) + 56px)" }}>
      {top}
      <div className={zoom > 1 ? "overflow-x-auto" : ""}>
        <div className="mx-auto flex flex-col items-center gap-3 py-3" style={{ width: `${zoom * 100}%`, maxWidth: zoom > 1 ? "none" : 1100 }}>
          {Array.from({ length: doc.numPages }, (_, i) => <ReaderPageCanvas key={i} doc={doc} n={i + 1} zoom={zoom} onSeen={setPage} />)}
        </div>
      </div>
      <div className="fixed inset-x-0 bottom-0 z-10 flex items-center justify-center gap-2 bg-gradient-to-t from-black/70 to-transparent px-4 pt-6" style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 12px)" }}>
        {!inApp && <span className="rounded-full bg-black/60 px-3 py-1.5 text-sm tabular-nums text-white">Page {page} of {doc.numPages}</span>}
        <button type="button" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => setZoom(z => Math.max(1, z - 0.5))} className="grid h-10 w-10 place-items-center rounded-full bg-black/60 text-xl text-white disabled:opacity-40">−</button>
        <button type="button" aria-label="Zoom in" disabled={zoom >= 3} onClick={() => setZoom(z => Math.min(3, z + 0.5))} className="grid h-10 w-10 place-items-center rounded-full bg-black/60 text-xl text-white disabled:opacity-40">+</button>
        {modeButton}
      </div>
    </div>
  );
}

/**
 * The paper as a book: each page turns with a paper curl (swipe, tap the edge,
 * or the arrows). One page at a time on a phone held upright, two side by
 * side on a wide screen. Pages are drawn to pictures starting from the one
 * open, then its neighbours, then the rest — never while a page is turning
 * (drawing competes with the animation), and each picture is decoded before
 * it is shown, so nothing pops in mid-turn.
 */
function BookView({ doc, startPage, onPage, modeButton, showPage, top = 0 }: { doc: any; startPage: number; onPage: (n: number) => void; modeButton: ReactNode; showPage: boolean; top?: number }) {
  const host = useRef<HTMLDivElement>(null);
  const flip = useRef<any>(null);
  const [current, setCurrent] = useState(startPage);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const el = host.current; if (!el) return;
    let gone = false;
    const urls: string[] = [];
    (async () => {
      const first = await doc.getPage(1);
      const v = first.getViewport({ scale: 1 });
      const ratio = v.height / v.width;
      // page-flip moves these elements itself, so they are made outside React.
      const book = document.createElement("div");
      el.appendChild(book);
      const pages: HTMLDivElement[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const d = document.createElement("div");
        d.style.cssText = "background:#fff;overflow:hidden;";
        const img = document.createElement("img");
        img.alt = `Page ${i}`; img.draggable = false;
        img.decoding = "async";
        img.style.cssText = "width:100%;height:100%;object-fit:contain;display:block;visibility:hidden;backface-visibility:hidden";
        const ph = document.createElement("span");
        ph.textContent = `Page ${i}`;
        ph.style.cssText = "position:absolute;inset:0;display:grid;place-items:center;color:#94a3b8;font:14px system-ui";
        d.appendChild(ph); d.appendChild(img);
        book.appendChild(d); pages.push(d);
      }
      const W = el.clientWidth, H = el.clientHeight;
      const pw = Math.max(200, Math.min(W, H / ratio)), ph = pw * ratio;
      const { PageFlip } = await import("page-flip");
      if (gone) return;
      const pf = new PageFlip(book, {
        width: Math.round(pw), height: Math.round(ph), size: "stretch", minWidth: 200, maxWidth: 2400, minHeight: 280, maxHeight: 3600,
        usePortrait: true, showCover: false, drawShadow: true, maxShadowOpacity: 0.3, flippingTime: 650, mobileScrollSupport: false,
        autoSize: true, showPageCorners: false, startPage: Math.max(0, Math.min(doc.numPages, startPage) - 1), swipeDistance: 20,
      });
      pf.loadFromHTML(pages);
      // While a page is being dragged or turning, background drawing waits.
      let turning = false;
      pf.on("changeState", (e) => { turning = e.data !== "read"; el.dataset.turning = turning ? "1" : "0"; });
      pf.on("flip", (e) => { const n = Number(e.data) + 1; setCurrent(n); onPage(n); });
      flip.current = pf; setReady(true);
      const start = Math.max(1, Math.min(doc.numPages, startPage));
      const order = [start, start + 1, start - 1, start + 2, ...Array.from({ length: doc.numPages }, (_, i) => i + 1)]
        .filter((n, i, a) => n >= 1 && n <= doc.numPages && a.indexOf(n) === i);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
      const idle = () => new Promise<void>(r => { const ric = (window as any).requestIdleCallback; if (ric) ric(() => r(), { timeout: 400 }); else setTimeout(r, 60); });
      const calm = async () => { while (turning && !gone) await sleep(120); await idle(); };
      for (let i = 0; i < order.length; i++) {
        const n = order[i];
        if (gone) return;
        if (i > 0) await calm();
        try {
          const p = await doc.getPage(n);
          const base = p.getViewport({ scale: 1 });
          const vp = p.getViewport({ scale: Math.min(1800, Math.round(pw * dpr)) / base.width });
          const c = document.createElement("canvas");
          c.width = Math.round(vp.width); c.height = Math.round(vp.height);
          const task = p.render({ canvasContext: c.getContext("2d")!, viewport: vp });
          // pdf.js draws in small slices; a slice that would land during a page turn waits for it to finish.
          (task as any).onContinue = (cont: () => void) => { const go = () => (turning && !gone ? setTimeout(go, 60) : cont()); go(); };
          await task.promise;
          const blob: Blob | null = await new Promise(r => c.toBlob(r, "image/jpeg", 0.86));
          c.width = 0; c.height = 0;
          if (!blob || gone) continue;
          const url = URL.createObjectURL(blob); urls.push(url);
          const img = pages[n - 1].querySelector("img")!;
          img.src = url;
          // Decoded off the main thread first; swapped in between turns, all at once.
          try { await img.decode(); } catch { /* shown as it loads */ }
          if (i > 0) await calm();
          img.style.visibility = "visible";
          const ph = pages[n - 1].querySelector("span"); if (ph) ph.style.display = "none";
        } catch { /* a page that cannot be drawn keeps its placeholder */ }
      }
    })();
    return () => { gone = true; try { flip.current?.destroy(); } catch { /* already gone */ } flip.current = null; urls.forEach(u => URL.revokeObjectURL(u)); if (el) el.innerHTML = ""; };
    // The book is built once per document; startPage only sets where it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc]);
  return (
    <div className="flex min-h-screen flex-col bg-[#3A3631]">
      <div ref={host} className="mx-auto w-full flex-1 overflow-hidden px-2 pt-2" style={top ? { height: `calc(100vh - 76px - ${top}px - env(safe-area-inset-top, 0px))`, marginTop: `calc(${top}px + env(safe-area-inset-top, 0px))`, maxWidth: 1400 } : { height: "calc(100vh - 76px)", maxWidth: 1400 }} aria-label="Newspaper pages, swipe to turn" />
      <div className="fixed inset-x-0 bottom-0 z-10 flex items-center justify-center gap-2 bg-gradient-to-t from-black/70 to-transparent px-4 pt-6" style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 12px)" }}>
        <button type="button" aria-label="Previous page" disabled={!ready || current <= 1} onClick={() => flip.current?.flipPrev()} className="grid h-10 w-10 place-items-center rounded-full bg-black/60 text-xl text-white disabled:opacity-40">‹</button>
        {showPage && <span className="rounded-full bg-black/60 px-3 py-1.5 text-sm tabular-nums text-white">Page {current} of {doc.numPages}</span>}
        <button type="button" aria-label="Next page" disabled={!ready || current >= doc.numPages} onClick={() => flip.current?.flipNext()} className="grid h-10 w-10 place-items-center rounded-full bg-black/60 text-xl text-white disabled:opacity-40">›</button>
        {modeButton}
      </div>
    </div>
  );
}

/** One page: drawn when it comes near the screen, released when it is far away, so a 20-page paper fits in a phone's memory. */
function ReaderPageCanvas({ doc, n, zoom, onSeen }: { doc: any; n: number; zoom: number; onSeen: (n: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(1.75);
  const [near, setNear] = useState(n <= 2);
  const drawn = useRef<string | null>(null);
  const [shown, setShown] = useState(false);
  const task = useRef<any>(null);
  useEffect(() => { doc.getPage(n).then((p: any) => { const v = p.getViewport({ scale: 1 }); setRatio(v.height / v.width); }); }, [doc, n]);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const near = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { rootMargin: "150% 0px" });
    const seen = new IntersectionObserver(([e]) => { if (e.isIntersecting) onSeen(n); }, { threshold: 0.35 });
    near.observe(el); seen.observe(el);
    return () => { near.disconnect(); seen.disconnect(); };
  }, [n, onSeen]);
  const draw = useCallback(async () => {
    const el = box.current, c = canvas.current; if (!el || !c) return;
    const width = el.clientWidth;
    const key = `${width}:${zoom}`;
    if (drawn.current === key) return;
    task.current?.cancel?.();
    const p = await doc.getPage(n);
    const base = p.getViewport({ scale: 1 });
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const vp = p.getViewport({ scale: Math.min((width / base.width) * dpr, 2400 / base.width) });
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    try { task.current = p.render({ canvasContext: c.getContext("2d")!, viewport: vp }); await task.current.promise; drawn.current = key; setShown(true); }
    catch { /* cancelled by a newer draw */ }
  }, [doc, n, zoom]);
  useEffect(() => {
    if (near) void draw();
    else if (canvas.current && drawn.current) { task.current?.cancel?.(); canvas.current.width = 0; canvas.current.height = 0; drawn.current = null; setShown(false); }
  }, [near, draw]);
  return (
    <div ref={box} className="relative w-full bg-white shadow-lg" style={{ aspectRatio: `1 / ${ratio}` }}>
      {!shown && <span className="absolute inset-0 grid place-items-center text-sm text-slate-400">Page {n}</span>}
      <canvas ref={canvas} className="absolute inset-0 h-full w-full" aria-label={`Page ${n}`} />
    </div>
  );
}

export default function NewsRouter() {
  const path = window.location.pathname;
  let m: RegExpMatchArray | null;
  if ((m = path.match(/^\/news\/e\/([^/]+)/))) return <SharedEditionPage token={decodeURIComponent(m[1])} />;
  if ((m = path.match(/^\/news\/p\/([^/]+)/))) return <PaperPage code={decodeURIComponent(m[1])} />;
  if ((m = path.match(/^\/news\/read\/(\d+)/))) return <ReaderPage id={m[1]} />;
  return <Shell><Missing text="Page not found." /></Shell>;
}
