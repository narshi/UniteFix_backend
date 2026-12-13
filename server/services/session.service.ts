/**
 * Sign-in sessions — one row in auth_sessions per app login (users) or website
 * login (admin_users: staff, Partner Hub, operators).
 *
 * - App: the session is created with the refresh token and carried across
 *   every rotation (refresh_tokens.session_id). Tokens from before this change
 *   get a session at their next renewal.
 * - Website: the session id rides in the 8-hour token as `sid`.
 * - Either way the access token carries `sid`, and `sessionGuard` (mounted on
 *   /api) refuses a token whose session has ended — so "end session" takes
 *   effect on the next request, not when the token runs out — and keeps
 *   last_seen_at fresh (at most one write per session per 5 minutes).
 *
 * What is recorded: platform and app build (the app's own headers), browser
 * user agent, IP, and Cloudflare's country/city headers. No third-party lookup.
 */

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { and, eq, inArray, isNull, isNotNull, lt, desc, or } from 'drizzle-orm';
import { db } from '../db';
import { authSessions, refreshTokens } from '@shared/schema';
import { clientIp } from '../lib/client-ip';
import logger from '../lib/logger';

export const SESSION_RETENTION_DAYS = 90;
/** An app session with no renewal for this long is over (refresh tokens last 30 days). */
const APP_IDLE_DAYS = 31;
/** A website session lasts as long as its token: 8 hours. */
const WEB_LIFETIME_HOURS = 8;
const TOUCH_EVERY_MS = 5 * 60_000;
const ENDED_CACHE_MS = 30_000;

export type EndReason = 'signed_out' | 'ended_by_staff' | 'ended_by_user' | 'replaced' | 'expired';

function clip(v: unknown, n: number): string | null {
    if (typeof v !== 'string' || !v.trim()) return null;
    return v.trim().slice(0, n);
}

/** What this request says about the device and where it came from. */
export function describeRequest(req: Request | undefined, kind: 'app' | 'web') {
    if (!req) return { platform: kind === 'web' ? 'web' : 'unknown', appVersion: null, userAgent: null, ip: null, country: null, city: null };
    const h = req.headers;
    const declared = clip(h['x-app-platform'], 16)?.toLowerCase();
    const platform = declared && ['android', 'ios', 'web'].includes(declared) ? declared : (kind === 'web' ? 'web' : 'unknown');
    const country = clip(h['cf-ipcountry'], 8);
    return {
        platform,
        appVersion: clip(h['x-app-version-code'], 16),
        userAgent: clip(h['user-agent'], 300),
        ip: clip(clientIp(req), 64),
        // Cloudflare sends XX / T1 when it doesn't know or for Tor.
        country: country && !['XX', 'T1'].includes(country) ? country : null,
        city: clip(h['cf-ipcity'], 80),
    };
}

// Recently-checked sessions: id → { ended, checkedAt }. Small and short-lived;
// ending a session clears its entry here, so on this server the end is instant.
const endedCache = new Map<number, { ended: boolean; at: number }>();
const lastTouch = new Map<number, number>();

export class SessionService {
    static async start(who: { userId?: number; adminUserId?: number; role?: string | null }, kind: 'app' | 'web', req?: Request): Promise<number | null> {
        try {
            const now = new Date();
            const [row] = await db.insert(authSessions).values({
                userId: who.userId ?? null,
                adminUserId: who.adminUserId ?? null,
                kind,
                role: who.role ?? null,
                ...describeRequest(req, kind),
                createdAt: now,
                lastSeenAt: now,
            }).returning({ id: authSessions.id });
            lastTouch.set(row.id, now.getTime());
            return row.id;
        } catch (e: any) {
            // Recording a session must never stop someone signing in.
            logger.warn(`[SESSION] could not record a sign-in: ${e?.message}`);
            return null;
        }
    }

    /** At an app token renewal: is the session still live? Refreshes last-seen and the device details. */
    static async renewed(sessionId: number, req?: Request): Promise<boolean> {
        const [s] = await db.select({ endedAt: authSessions.endedAt }).from(authSessions).where(eq(authSessions.id, sessionId)).limit(1);
        if (!s || s.endedAt) return false;
        const d = describeRequest(req, 'app');
        const patch: Record<string, unknown> = { lastSeenAt: new Date() };
        if (d.ip) patch.ip = d.ip;
        // Place moves with the device; when Cloudflare doesn't say, keep the last known one.
        if (d.country) { patch.country = d.country; patch.city = d.city; }
        if (d.appVersion) patch.appVersion = d.appVersion;
        if (d.platform !== 'unknown') patch.platform = d.platform;
        await db.update(authSessions).set(patch).where(eq(authSessions.id, sessionId));
        lastTouch.set(sessionId, Date.now());
        return true;
    }

    static async isEnded(sessionId: number): Promise<boolean> {
        const c = endedCache.get(sessionId);
        if (c && Date.now() - c.at < ENDED_CACHE_MS) return c.ended;
        const [s] = await db.select({ endedAt: authSessions.endedAt }).from(authSessions).where(eq(authSessions.id, sessionId)).limit(1);
        // A missing row (purged after 90 days) counts as ended.
        const ended = !s || !!s.endedAt;
        endedCache.set(sessionId, { ended, at: Date.now() });
        if (endedCache.size > 50_000) endedCache.clear();
        return ended;
    }

    static touch(sessionId: number) {
        const now = Date.now();
        if (now - (lastTouch.get(sessionId) ?? 0) < TOUCH_EVERY_MS) return;
        lastTouch.set(sessionId, now);
        if (lastTouch.size > 50_000) lastTouch.clear();
        db.update(authSessions).set({ lastSeenAt: new Date(now) })
            .where(and(eq(authSessions.id, sessionId), isNull(authSessions.endedAt)))
            .catch((e: any) => logger.warn(`[SESSION] touch failed: ${e?.message}`));
    }

    /** End sessions by id: mark them, delete their refresh tokens. Returns how many were live. */
    static async end(ids: number[], reason: EndReason, byAdminId?: number | null): Promise<number> {
        if (!ids.length) return 0;
        const ended = await db.update(authSessions)
            .set({ endedAt: new Date(), endedReason: reason, endedBy: byAdminId ?? null })
            .where(and(inArray(authSessions.id, ids), isNull(authSessions.endedAt)))
            .returning({ id: authSessions.id });
        await db.delete(refreshTokens).where(inArray(refreshTokens.sessionId, ids));
        for (const id of ids) endedCache.set(id, { ended: true, at: Date.now() });
        return ended.length;
    }

    /** Every live session of an app account (logout, account reclaimed) or a website login. */
    static async endAllFor(who: { userId?: number; adminUserId?: number }, reason: EndReason, byAdminId?: number | null): Promise<number> {
        const where = who.userId != null ? eq(authSessions.userId, who.userId) : eq(authSessions.adminUserId, who.adminUserId!);
        const live = await db.select({ id: authSessions.id }).from(authSessions).where(and(where, isNull(authSessions.endedAt)));
        return this.end(live.map(r => r.id), reason, byAdminId);
    }

    static async list(who: { userId?: number; adminUserId?: number }, limit = 50) {
        const where = who.userId != null ? eq(authSessions.userId, who.userId) : eq(authSessions.adminUserId, who.adminUserId!);
        const rows = await db.select().from(authSessions).where(where).orderBy(desc(authSessions.lastSeenAt)).limit(limit);
        return rows.map(r => ({
            id: r.id, kind: r.kind, role: r.role, platform: r.platform, appVersion: r.appVersion,
            device: summariseDevice(r.platform, r.userAgent, r.appVersion),
            ip: r.ip, location: [r.city, r.country].filter(Boolean).join(', ') || null,
            signedInAt: r.createdAt, lastActiveAt: r.lastSeenAt,
            active: !r.endedAt, endedAt: r.endedAt, endedReason: r.endedReason,
        }));
    }

    /**
     * Daily: close sessions that can no longer be used (app: no renewal for
     * 31 days; website: token past 8 hours), then delete sessions that ended
     * more than 90 days ago.
     */
    static async cleanup(now = new Date()): Promise<{ closed: number; purged: number }> {
        const appIdle = new Date(now.getTime() - APP_IDLE_DAYS * 86_400_000);
        const webOld = new Date(now.getTime() - WEB_LIFETIME_HOURS * 3_600_000);
        const closed = await db.update(authSessions).set({ endedAt: now, endedReason: 'expired' })
            .where(and(isNull(authSessions.endedAt), or(
                and(eq(authSessions.kind, 'app'), lt(authSessions.lastSeenAt, appIdle)),
                and(eq(authSessions.kind, 'web'), lt(authSessions.createdAt, webOld)),
            ))).returning({ id: authSessions.id });
        const cutoff = new Date(now.getTime() - SESSION_RETENTION_DAYS * 86_400_000);
        const purged = await db.delete(authSessions)
            .where(and(isNotNull(authSessions.endedAt), lt(authSessions.endedAt, cutoff)))
            .returning({ id: authSessions.id });
        return { closed: closed.length, purged: purged.length };
    }
}

/** "Android app (build 41)", "Chrome on Windows", … */
export function summariseDevice(platform: string | null, ua: string | null, appVersion: string | null): string {
    const build = appVersion ? ` (build ${appVersion})` : '';
    if (platform === 'android') return `Android app${build}`;
    if (platform === 'ios') return `iPhone app${build}`;
    if (!ua) return platform === 'web' ? 'Web browser' : 'Unknown device';
    if (/okhttp|Dalvik/i.test(ua)) return `Android app${build}`;
    if (/CFNetwork|Darwin/i.test(ua)) return `iPhone app${build}`;
    const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : null;
    return os ? `${browser} on ${os}` : browser;
}

/**
 * Mounted on /api before the routes: a token whose session was ended is
 * refused (SESSION_ENDED), and a live one marks the session active.
 * Tokens without `sid` (issued before sessions) pass untouched; invalid or
 * expired tokens are left for the route's own auth to answer.
 */
export function sessionGuard(req: Request, res: Response, next: NextFunction) {
    const h = req.headers.authorization;
    const secret = process.env.JWT_SECRET;
    if (!h?.startsWith('Bearer ') || !secret) return next();
    // Signing in (app or website) must work whatever old token the client still sends.
    if (/^\/(auth\/|admin\/auth\/(login|mfa\/verify)$)/.test(req.path)) return next();
    let sid: number | undefined;
    let web = false;
    try {
        const d: any = jwt.verify(h.slice(7), secret);
        sid = Number.isInteger(d?.sid) ? d.sid : undefined;
        web = d?.kind === 'admin';
    } catch { return next(); }
    if (!sid) return next();
    SessionService.isEnded(sid).then(ended => {
        if (ended) {
            // Website: 401 is what the dashboard treats as "signed out". App:
            // 403 makes current builds try a renewal, which fails (the session's
            // refresh tokens are gone) and signs the app out cleanly.
            return res.status(web ? 401 : 403).json({ success: false, code: 'SESSION_ENDED', message: 'This sign-in was ended. Please sign in again.' });
        }
        SessionService.touch(sid!);
        next();
    }).catch(() => next()); // a session lookup failure must not take the API down
}
