/**
 * Reading on the web — for people without the app (iPhone today, computers).
 *
 *   useWebSignIn   whether sign-in is set up (Firebase web settings from the
 *                  server; off until FIREBASE_WEB_API_KEY is set on Render)
 *   session        the signed-in reader: the same tokens the app gets, kept in
 *                  this browser, refreshed when the 15-minute one runs out
 *   newsApi        calls as that reader
 *   SignInDialog   phone number → SMS code (Firebase, as in the app) →
 *                  name and email for a new account → signed in
 *   openEdition    counts the read and opens UniteFix's page-turn reader with
 *                  a signed link that expires — the same rules as the app
 *   WebAdBar       the paper's ad on the web reader
 *
 * Firebase is loaded from Google's own CDN, and only when someone signs in.
 */

import { useEffect, useRef, useState } from "react";

const FIREBASE = "https://www.gstatic.com/firebasejs/10.12.2";
const KEY = "uf-news-session";
const serif = { fontFamily: '"Noto Serif", "Noto Serif Kannada", "Noto Serif Devanagari", Georgia, serif' } as const;

type WebSignIn = { enabled: false } | { enabled: true; apiKey: string; authDomain: string; projectId: string; appId?: string };
type Session = { accessToken: string; refreshToken: string; phone: string; name: string | null };

// ── settings ──────────────────────────────────────────────────────────────

let settings: Promise<WebSignIn> | null = null;
const loadSettings = () => settings ??= fetch("/api/public/news/web-signin").then(r => r.json()).then(b => (b?.data ?? { enabled: false }) as WebSignIn).catch(() => ({ enabled: false }) as WebSignIn);

/** null while asking the server; then whether readers can sign in here. */
export function useWebSignIn() {
  const [s, setS] = useState<WebSignIn | null>(null);
  useEffect(() => { let on = true; void loadSettings().then(v => on && setS(v)); return () => { on = false; }; }, []);
  return s;
}

// ── session ───────────────────────────────────────────────────────────────

const listeners = new Set<() => void>();
export const session = {
  get(): Session | null { try { const v = localStorage.getItem(KEY); return v ? JSON.parse(v) : null; } catch { return null; } },
  set(s: Session | null) {
    try { if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY); } catch { /* private mode: this page only */ }
    memory = s; listeners.forEach(l => l());
  },
};
let memory: Session | null = null;
const current = () => session.get() ?? memory;

export function useSession() {
  const [s, setS] = useState<Session | null>(current);
  useEffect(() => { const l = () => setS(current()); listeners.add(l); return () => { listeners.delete(l); }; }, []);
  return s;
}

export class NeedsSignIn extends Error { constructor() { super("Sign in to continue."); } }
export class ApiError extends Error { constructor(message: string, public status: number) { super(message); } }

let refreshing: Promise<boolean> | null = null;
async function refresh(): Promise<boolean> {
  const s = current(); if (!s) return false;
  refreshing ??= (async () => {
    try {
      const r = await fetch("/api/auth/refresh", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: s.refreshToken }) });
      if (!r.ok) { if (r.status === 401 || r.status === 403) session.set(null); return false; }
      const b = await r.json();
      session.set({ ...s, accessToken: b.accessToken, refreshToken: b.refreshToken ?? s.refreshToken });
      return true;
    } catch { return false; } finally { setTimeout(() => { refreshing = null; }, 0); }
  })();
  return refreshing;
}

/** A call as the signed-in reader. Throws NeedsSignIn when there is no usable session. */
export async function newsApi<T>(path: string, body?: object): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = current(); if (!s) throw new NeedsSignIn();
    const r = await fetch(path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${s.accessToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const b = await r.json().catch(() => null);
    if (r.ok) return b?.data as T;
    if ((r.status === 401 || r.status === 403) && attempt === 0 && await refresh()) continue;
    if (r.status === 401 || r.status === 403) { session.set(null); throw new NeedsSignIn(); }
    throw new ApiError(b?.message ?? "Something went wrong. Try again.", r.status);
  }
  throw new NeedsSignIn();
}

// ── opening an edition ────────────────────────────────────────────────────

export type WebAd = { id: number; title: string; advertiser: string | null; imageUrl: string | null; linkUrl: string | null; phone: string | null; whatsapp: string | null };

/** Counts the read and goes to the reader. The ad (if the paper runs one) travels with it. */
export async function openEdition(editionId: number) {
  const o = await newsApi<{ url: string; ad?: WebAd | null }>(`/api/news/editions/${editionId}/open`, {});
  try { if (o.ad) sessionStorage.setItem(`uf-news-ad-${editionId}`, JSON.stringify(o.ad)); else sessionStorage.removeItem(`uf-news-ad-${editionId}`); } catch { /* no ad then */ }
  window.location.assign(o.url);
}

// ── Firebase phone sign-in ────────────────────────────────────────────────

let fb: Promise<{ auth: any; m: any }> | null = null;
function firebase(cfg: Extract<WebSignIn, { enabled: true }>) {
  fb ??= (async () => {
    const app = await import(/* @vite-ignore */ `${FIREBASE}/firebase-app.js`);
    const m = await import(/* @vite-ignore */ `${FIREBASE}/firebase-auth.js`);
    const a = app.getApps().length ? app.getApp() : app.initializeApp({ apiKey: cfg.apiKey, authDomain: cfg.authDomain, projectId: cfg.projectId, ...(cfg.appId ? { appId: cfg.appId } : {}) });
    const auth = m.getAuth(a);
    auth.languageCode = "en";
    return { auth, m };
  })();
  fb.catch(() => { fb = null; });
  return fb;
}

function firebaseMessage(e: any): string {
  const code = String(e?.code ?? "");
  if (code.includes("invalid-phone-number")) return "That doesn't look like a mobile number. Check it and try again.";
  if (code.includes("too-many-requests")) return "Too many tries from this phone. Wait a while, then try again.";
  if (code.includes("quota-exceeded")) return "We can't send more codes right now. Please try again later.";
  if (code.includes("invalid-verification-code")) return "That code isn't right. Check the SMS and try again.";
  if (code.includes("code-expired") || code.includes("session-expired")) return "That code has expired. Send a new one.";
  if (code.includes("captcha-check-failed") || code.includes("unauthorized-domain") || code.includes("invalid-app-credential") || code.includes("api-key")) return "Sign-in isn't available on this website yet. Please try again later.";
  if (code.includes("network-request-failed")) return "No connection. Check your internet and try again.";
  return "Something went wrong. Please try again.";
}

type Step = "phone" | "code" | "profile";

export function SignInDialog({ open, cfg, reason, onClose, onDone }: { open: boolean; cfg: WebSignIn | null; reason: string; onClose: () => void; onDone: () => void }) {
  const [step, setStep] = useState<Step>("phone");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wait, setWait] = useState(0);
  const confirmation = useRef<any>(null);
  const verifier = useRef<any>(null);
  const idToken = useRef<string | null>(null);

  useEffect(() => { if (!open) { setStep("phone"); setCode(""); setError(null); setBusy(false); } }, [open]);
  useEffect(() => { if (wait <= 0) return; const t = setTimeout(() => setWait(w => w - 1), 1000); return () => clearTimeout(t); }, [wait]);
  useEffect(() => { if (!open) return; const k = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose(); window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [open, busy, onClose]);
  if (!open || !cfg?.enabled) return null;

  const digits = phone.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
  const e164 = `+91${digits}`;

  const send = async () => {
    if (!/^[6-9]\d{9}$/.test(digits)) { setError("Enter your 10-digit mobile number."); return; }
    setBusy(true); setError(null);
    try {
      const { auth, m } = await firebase(cfg);
      try { verifier.current?.clear(); } catch { /* already gone */ }
      verifier.current = new m.RecaptchaVerifier(auth, "uf-recaptcha", { size: "invisible" });
      confirmation.current = await m.signInWithPhoneNumber(auth, e164, verifier.current);
      setStep("code"); setWait(30); setCode("");
    } catch (e: any) {
      setError(e?.code ? firebaseMessage(e) : "Sign-in could not load. Check your connection and try again.");
      try { verifier.current?.clear(); } catch { /* ignore */ } verifier.current = null;
    } finally { setBusy(false); }
  };

  const finish = async (profile?: { firstName: string; email: string }) => {
    const r = await fetch("/api/auth/fallback/firebase-verify", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: idToken.current, phone: e164, role: "user", mode: "signup", ...(profile ?? {}) }),
    });
    const b = await r.json().catch(() => null);
    if (!r.ok || !b?.success) throw new Error(b?.message ?? "Sign-in failed. Please try again.");
    if (b.requiresProfile) { setStep("profile"); return; }
    session.set({ accessToken: b.accessToken, refreshToken: b.refreshToken, phone: e164, name: b.user?.username ?? b.profile?.fullName ?? null });
    try { const { auth, m } = await firebase(cfg); await m.signOut(auth); } catch { /* our session is what counts */ }
    onDone();
  };

  const verify = async () => {
    if (!/^\d{6}$/.test(code)) { setError("Enter the 6-digit code from the SMS."); return; }
    setBusy(true); setError(null);
    try {
      const cred = await confirmation.current.confirm(code);
      idToken.current = await cred.user.getIdToken();
      await finish();
    } catch (e: any) { setError(e?.code ? firebaseMessage(e) : e?.message ?? "Sign-in failed."); } finally { setBusy(false); }
  };

  const saveProfile = async () => {
    if (name.trim().length < 2) { setError("Enter your name."); return; }
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) { setError("Enter a valid email address."); return; }
    setBusy(true); setError(null);
    try { await finish({ firstName: name.trim(), email: email.trim().toLowerCase() }); }
    catch (e: any) { setError(e?.message ?? "Could not create your account."); } finally { setBusy(false); }
  };

  const input = "mt-1 block h-12 w-full rounded-lg border border-[#16130F]/25 bg-white px-3 text-base text-[#16130F] outline-none focus:border-[#A3271F] focus:ring-2 focus:ring-[#A3271F]/20";
  const primary = "mt-4 inline-flex h-12 w-full items-center justify-center rounded-lg bg-[#A3271F] px-5 text-base font-semibold text-white disabled:opacity-60";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center" role="dialog" aria-modal="true" aria-labelledby="uf-signin-title"
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="w-full max-w-md rounded-t-2xl bg-[#FBF8F1] p-5 text-[#16130F] shadow-xl sm:rounded-2xl" style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 20px)" }}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="uf-signin-title" className="text-xl font-bold leading-snug" style={serif}>{step === "profile" ? "Welcome to UniteFix" : "Sign in to read"}</h2>
            <p className="mt-1 text-sm text-[#3D372F]">{step === "phone" ? reason : step === "code" ? <>We sent a 6-digit code to <b className="whitespace-nowrap">+91 {digits.slice(0, 5)} {digits.slice(5)}</b>.</> : "One last step: your name and email for your new account."}</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="-mr-1 -mt-1 grid h-10 w-10 shrink-0 place-items-center rounded-full text-2xl leading-none text-[#6B6358] hover:bg-black/5">×</button>
        </div>

        {step === "phone" && (
          <form onSubmit={e => { e.preventDefault(); void send(); }} className="mt-4">
            <label className="block text-sm font-medium" htmlFor="uf-phone">Mobile number</label>
            <div className="relative">
              <span className="pointer-events-none absolute left-3 top-1/2 mt-0.5 -translate-y-1/2 text-base text-[#6B6358]">+91</span>
              <input id="uf-phone" className={`${input} pl-12`} inputMode="numeric" autoComplete="tel-national" maxLength={14} placeholder="98765 43210" value={phone} onChange={e => setPhone(e.target.value)} autoFocus />
            </div>
            <button type="submit" className={primary} disabled={busy}>{busy ? "Sending…" : "Send code"}</button>
            <p className="mt-3 text-xs text-[#6B6358]">The same account as the UniteFix app. Free — no payment needed to read.</p>
          </form>
        )}

        {step === "code" && (
          <form onSubmit={e => { e.preventDefault(); void verify(); }} className="mt-4">
            <label className="block text-sm font-medium" htmlFor="uf-code">Code from the SMS</label>
            <input id="uf-code" className={`${input} text-center text-xl tracking-[0.4em]`} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ""))} autoFocus />
            <button type="submit" className={primary} disabled={busy}>{busy ? "Checking…" : "Sign in"}</button>
            <div className="mt-3 flex items-center justify-between text-sm">
              <button type="button" className="text-[#A3271F] underline-offset-2 hover:underline" onClick={() => { setStep("phone"); setError(null); }} disabled={busy}>Change number</button>
              <button type="button" className="text-[#A3271F] underline-offset-2 hover:underline disabled:text-[#6B6358] disabled:no-underline" onClick={() => void send()} disabled={busy || wait > 0}>{wait > 0 ? `Resend in ${wait}s` : "Resend code"}</button>
            </div>
          </form>
        )}

        {step === "profile" && (
          <form onSubmit={e => { e.preventDefault(); void saveProfile(); }} className="mt-4 space-y-3">
            <div><label className="block text-sm font-medium" htmlFor="uf-name">Your name</label><input id="uf-name" className={input} autoComplete="name" value={name} onChange={e => setName(e.target.value)} autoFocus /></div>
            <div><label className="block text-sm font-medium" htmlFor="uf-email">Email</label><input id="uf-email" className={input} type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} /></div>
            <button type="submit" className={primary} disabled={busy}>{busy ? "Creating…" : "Continue"}</button>
          </form>
        )}

        {error && <p role="alert" className="mt-3 rounded-lg bg-[#A3271F]/10 px-3 py-2 text-sm text-[#7A1D17]">{error}</p>}
        <div id="uf-recaptcha" />
      </div>
    </div>
  );
}

/** "Signed in as +91 98765 ••210 · Sign out" */
export function SignedInLine() {
  const s = useSession();
  if (!s) return null;
  const d = s.phone.replace(/^\+91/, "");
  return (
    <p className="mt-3 text-xs text-[#6B6358]">
      Signed in as {s.name ? <b>{s.name}</b> : null}{s.name ? " · " : ""}+91 {d.slice(0, 5)} ••{d.slice(-3)} · <button type="button" className="text-[#A3271F] underline" onClick={() => session.set(null)}>Sign out</button>
    </p>
  );
}

// ── the ad on the web reader ──────────────────────────────────────────────

export function WebAdBar({ editionId }: { editionId: string }) {
  const [ad, setAd] = useState<WebAd | null>(() => { try { const v = sessionStorage.getItem(`uf-news-ad-${editionId}`); return v ? JSON.parse(v) : null; } catch { return null; } });
  useEffect(() => { if (ad) void newsApi(`/api/news/ads/${ad.id}/event`, { kind: "view" }).catch(() => null); }, [ad?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!ad) return null;
  const href = ad.linkUrl && /^https?:\/\//i.test(ad.linkUrl) ? ad.linkUrl : ad.whatsapp ? `https://wa.me/${ad.whatsapp.replace(/\D/g, "").replace(/^(?=\d{10}$)/, "91")}` : ad.phone ? `tel:${ad.phone}` : null;
  const kind = ad.linkUrl || ad.whatsapp ? "tap" : "call";
  const cta = ad.linkUrl ? "Visit" : ad.whatsapp ? "WhatsApp" : ad.phone ? "Call" : null;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-white/95 px-2 py-1.5 text-[#16130F]">
      {ad.imageUrl && <img src={ad.imageUrl} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />}
      <div className="min-w-0 flex-1 leading-tight">
        <p className="truncate text-sm font-semibold">{ad.title}</p>
        <p className="truncate text-[11px] text-[#6B6358]">Sponsored{ad.advertiser ? ` · ${ad.advertiser}` : ""}</p>
      </div>
      {href && cta && <a href={href} target="_blank" rel="noopener noreferrer nofollow sponsored" onClick={() => void newsApi(`/api/news/ads/${ad.id}/event`, { kind }).catch(() => null)} className="shrink-0 rounded-md bg-[#A3271F] px-3 py-1.5 text-xs font-semibold text-white">{cta}</a>}
      <button type="button" aria-label="Hide the ad" onClick={() => setAd(null)} className="grid h-8 w-6 shrink-0 place-items-center text-lg leading-none text-[#6B6358]">×</button>
    </div>
  );
}
