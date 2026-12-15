/**
 * Calls for two-step login. Plain fetch, not apiRequest: a wrong code answers
 * 401, which apiRequest would read as "session over" and sign the person out.
 */

import { sessionHeaders, forgetStoredToken, WEB_SIGN_IN_HEADER } from "./web-session";

export interface TwoStepResult { ok: boolean; status: number; body: any }

export async function twoStepCall(path: string, body: Record<string, unknown> = {}, method: "POST" | "GET" = "POST"): Promise<TwoStepResult> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      // A finished sign-in comes back as cookies, not a token (server/lib/web-session.ts).
      ...WEB_SIGN_IN_HEADER,
      // Mid-login calls carry the half sign-in token in the body instead, and the
      // password step carries none: an ended sign-in would be refused before the
      // login is even looked at.
      ...(!("mfaToken" in body) && !path.endsWith("/auth/login") ? sessionHeaders() : {}),
    },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { ok: res.ok, status: res.status, body: json };
}

/**
 * Save a successful sign-in. The token itself is in the HttpOnly cookie the
 * server set; only the profile (name, role — nothing secret) is kept here.
 */
export function storeSignIn(data: { admin: any; passwordIsWeak?: boolean }) {
  forgetStoredToken();
  localStorage.setItem("adminUser", JSON.stringify(data.admin));
  try { if (data.passwordIsWeak) localStorage.setItem("adminPasswordWeak", "1"); else localStorage.removeItem("adminPasswordWeak"); } catch { /* storage blocked */ }
}

// ── Step-up: a sensitive action answered 403 MFA_STEP_UP ──
// The dialog (TwoStepPrompt, mounted once) registers itself here; apiRequest
// asks it for a code, confirms it, and retries the action once.

type Asker = () => Promise<boolean>;
let asker: Asker | null = null;
export function registerStepUpAsker(fn: Asker | null) { asker = fn; }
export async function askForStepUp(): Promise<boolean> {
  return asker ? asker() : false;
}

/** fetch() for screens that can't use apiRequest (uploads, special answers): same ask-and-retry. */
export async function fetchWithStepUp(input: string, init: RequestInit): Promise<Response> {
  const res = await fetch(input, init);
  if (res.status === 403) {
    const text = await res.clone().text().catch(() => "");
    if (text.includes('"MFA_STEP_UP"') && await askForStepUp()) return fetch(input, init);
  }
  return res;
}
