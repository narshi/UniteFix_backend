/**
 * Website sign-in in a cookie (security 3.4, L8).
 *
 * The staff dashboard, Partner Hub and operator portal used to keep their
 * sign-in token in localStorage, where any script running on the page could
 * read it — one injected script would have been enough to walk off with a
 * session. Now, for the website:
 *
 *   uf_s     the sign-in token. HttpOnly (page scripts can't read it),
 *            Secure (HTTPS only, in production), SameSite=Strict (never sent
 *            on requests started from another site). 8 hours, like the token.
 *   uf_csrf  a random value the page CAN read and must echo in the
 *            X-CSRF-Token header. A request uses the session only when that
 *            header is present and matches: another site can neither read
 *            the cookie nor send our custom header, so it can't make the
 *            browser act for the person (CSRF).
 *
 * The header is also how the page says "this call is mine": the cookie is
 * NOT applied to every request, so customer routes that accept an optional
 * sign-in never mistake a staff id for a customer id.
 *
 * Mobile apps (and anything else sending its own Authorization header) are
 * unchanged: they keep their tokens, and a request that brings its own
 * Authorization header is never touched here.
 *
 * A website sign-in is recognised by the X-UniteFix-Web: 1 header on the
 * sign-in request: it gets the cookies and no token in the reply.
 */

import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

export const SESSION_COOKIE = 'uf_s';
export const CSRF_COOKIE = 'uf_csrf';
const MAX_AGE_SECONDS = 8 * 60 * 60;   // the token's own lifetime

const secure = () => process.env.NODE_ENV === 'production';

/** Cookies on this request (no library: one header, simple format). */
export function readCookies(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    const raw = req.headers.cookie;
    if (!raw) return out;
    for (const part of raw.split(';')) {
        const i = part.indexOf('=');
        if (i < 1) continue;
        const k = part.slice(0, i).trim();
        if (!k || k in out) continue;
        try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* malformed: skip */ }
    }
    return out;
}

function cookie(name: string, value: string, opts: { httpOnly: boolean; maxAge: number }) {
    return [
        `${name}=${encodeURIComponent(value)}`,
        'Path=/',
        `Max-Age=${opts.maxAge}`,
        'SameSite=Strict',
        ...(opts.httpOnly ? ['HttpOnly'] : []),
        ...(secure() ? ['Secure'] : []),
    ].join('; ');
}

function appendSetCookie(res: Response, values: string[]) {
    const prev = res.getHeader('Set-Cookie');
    const list = Array.isArray(prev) ? prev.map(String) : prev ? [String(prev)] : [];
    res.setHeader('Set-Cookie', [...list.filter(c => !values.some(v => c.startsWith(v.split('=')[0] + '='))), ...values]);
}

/** Did the website (not an app) ask for this sign-in? */
export const isWebSignIn = (req: Request) => req.get('x-unitefix-web') === '1';

/** Start the website session: both cookies. */
export function setWebSession(res: Response, token: string) {
    const csrf = crypto.randomBytes(24).toString('base64url');
    appendSetCookie(res, [
        cookie(SESSION_COOKIE, token, { httpOnly: true, maxAge: MAX_AGE_SECONDS }),
        cookie(CSRF_COOKIE, csrf, { httpOnly: false, maxAge: MAX_AGE_SECONDS }),
    ]);
}

/** End it (sign-out, or a session the server no longer accepts). */
export function clearWebSession(res: Response) {
    appendSetCookie(res, [
        cookie(SESSION_COOKIE, '', { httpOnly: true, maxAge: 0 }),
        cookie(CSRF_COOKIE, '', { httpOnly: false, maxAge: 0 }),
    ]);
}

const sameSecret = (a: string, b: string) => {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Early middleware: a website call that sends X-CSRF-Token matching its
 * uf_csrf cookie is signed in with its uf_s cookie, as if it had sent
 * "Authorization: Bearer <token>" — so every existing check (staff, Partner
 * Hub, operators, two-step, rate limits) works unchanged.
 */
export function webSessionFromCookie() {
    return (req: Request, res: Response, next: NextFunction) => {
        const given = req.get('x-csrf-token');
        if (!given || req.headers.authorization || !req.path.startsWith('/api/')) return next();
        const jar = readCookies(req);
        const token = jar[SESSION_COOKIE], csrf = jar[CSRF_COOKIE];
        if (!token || !csrf) return next();   // no session: the route answers 401 as usual
        if (!sameSecret(given, csrf)) {
            return res.status(403).json({ success: false, code: 'CSRF', message: 'This page is out of date. Reload it and try again.' });
        }
        req.headers.authorization = `Bearer ${token}`;
        next();
    };
}
