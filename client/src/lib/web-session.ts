/**
 * The website's sign-in (staff dashboard, Partner Hub, operator portal).
 *
 * The sign-in token lives in an HttpOnly cookie the server sets: no script on
 * the page can read it (security 3.4). Calls prove they come from this page
 * with the X-CSRF-Token header, copied from the readable uf_csrf cookie; the
 * server uses the session only when the two match (server/lib/web-session.ts).
 *
 * Use sessionHeaders() wherever a call used to send
 * `Authorization: Bearer <localStorage adminToken>`.
 */

const CSRF_COOKIE = "uf_csrf";

function readCookie(name: string): string | null {
    for (const part of document.cookie.split(";")) {
        const i = part.indexOf("=");
        if (i > 0 && part.slice(0, i).trim() === name) {
            try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
        }
    }
    return null;
}

/** Headers that sign a call in (empty when signed out). */
export function sessionHeaders(): Record<string, string> {
    const csrf = readCookie(CSRF_COOKIE);
    return csrf ? { "X-CSRF-Token": csrf } : {};
}

/** Is there a website sign-in in this browser? (The server still decides; a 401 ends it.) */
export function hasWebSession(): boolean {
    return !!readCookie(CSRF_COOKIE);
}

/** Marks a sign-in request as the website's: the server answers with cookies, not a token. */
export const WEB_SIGN_IN_HEADER = { "X-UniteFix-Web": "1" } as const;

/**
 * Tokens from before the cookie (until 17 Dec 2026 they were kept in
 * localStorage). Never used again; removed so nothing can read them.
 */
export function forgetStoredToken(): void {
    try { localStorage.removeItem("adminToken"); } catch { /* storage unavailable */ }
}
