/**
 * Calls for two-step login. Plain fetch, not apiRequest: a wrong code answers
 * 401, which apiRequest would read as "session over" and sign the person out.
 */

export interface TwoStepResult { ok: boolean; status: number; body: any }

export async function twoStepCall(path: string, body: Record<string, unknown> = {}, method: "POST" | "GET" = "POST"): Promise<TwoStepResult> {
  const token = localStorage.getItem("adminToken");
  const res = await fetch(path, {
    method,
    headers: {
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      // Mid-login calls carry the half sign-in token in the body instead, and the
      // password step carries none: an old saved token from an ended sign-in
      // would be refused before the login is even looked at.
      ...(token && !("mfaToken" in body) && !path.endsWith("/auth/login") ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { ok: res.ok, status: res.status, body: json };
}

/** Save a successful sign-in the way the login page always has. */
export function storeSignIn(data: { token: string; admin: any; passwordIsWeak?: boolean }) {
  localStorage.setItem("adminToken", data.token);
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
