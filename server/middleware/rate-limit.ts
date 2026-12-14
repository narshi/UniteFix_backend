import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import jwt from "jsonwebtoken";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import { RATE_LIMIT_CONFIG } from "../config/rate-limit-config";
import { clientIp } from "../lib/client-ip";
import logger from "../lib/logger";

/**
 * Local smoke suites log in many times a minute. RATE_LIMIT_DISABLED=1 lifts
 * the limits — never in production, whatever the variable says.
 */
const skipInLocalTests = () => process.env.RATE_LIMIT_DISABLED === '1' && process.env.NODE_ENV !== 'production';

// ── Who a request counts against ────────────────────────────────────────────
//
// Signed-in requests count against the ACCOUNT: many customers share one
// carrier address (Jio/Airtel CGNAT), so a per-address limit on app traffic
// would make strangers block each other. Anonymous requests (sign-in, public
// pages) count against the visitor's real address (see clientIp).
//
// The token is verified, not just decoded, so nobody can spread their requests
// over made-up accounts. An expired or bad token counts against the address.

function accountKey(req: Request): string | null {
    const h = req.headers.authorization;
    if (!h || !h.startsWith('Bearer ') || !process.env.JWT_SECRET) return null;
    try {
        const d: any = jwt.verify(h.slice(7), process.env.JWT_SECRET);
        if (!d || d.userId == null) return null;
        return `${d.kind === 'admin' ? 'admin' : String(d.role ?? 'user')}:${d.userId}`;
    } catch { return null; }
}
const addressKey = (req: Request) => `ip:${ipKeyGenerator(clientIp(req))}`;

// ── Watch or enforce ───────────────────────────────────────────────────────
//
// Until now the limits counted a rotating proxy address, so in practice they
// blocked almost nothing. Switching them on for real at once could lock out
// customers sharing a carrier address, so each limiter either ENFORCES or only
// WATCHES (logs and counts what it would have blocked, blocks nothing).
//
// RATE_LIMIT_ENFORCE: comma-separated limiter names, or "all" / "none".
// Default: the password-login limit and two low-volume, abuse-prone forms —
// they blocked before and keep blocking, now against the right key.
const DEFAULT_ENFORCED = 'auth,adminAuth,operatorApply,celebrationsSubmit';
export function isEnforced(name: string): boolean {
    const raw = (process.env.RATE_LIMIT_ENFORCE ?? DEFAULT_ENFORCED).trim().toLowerCase();
    if (raw === 'all') return true;
    if (raw === 'none' || raw === '') return false;
    return raw.split(',').map(s => s.trim()).includes(name.toLowerCase());
}

// ── What the limits are seeing (for setting them from real numbers) ────────

type Stat = {
    limit: number; windowMs: number; enforced: boolean;
    requests: number; overLimit: number; blocked: number;
    peak: number; peakKey: string | null;
    /** Keys that went over the limit, with their highest count in a window. */
    over: Map<string, number>;
};
const stats = new Map<string, Stat>();
const since = new Date();
const loggedOver = new Map<string, number>();   // "limiter|key" → window end, so each is logged once a window

function note(name: string, key: string, used: number, limit: number, windowMs: number) {
    let s = stats.get(name);
    if (!s) { s = { limit, windowMs, enforced: isEnforced(name), requests: 0, overLimit: 0, blocked: 0, peak: 0, peakKey: null, over: new Map() }; stats.set(name, s); }
    s.requests++;
    if (used > s.peak) { s.peak = used; s.peakKey = key; }
    if (used > limit) {
        s.overLimit++;
        if (s.over.size < 500 || s.over.has(key)) s.over.set(key, Math.max(s.over.get(key) ?? 0, used));
    }
}

/** A summary for staff: per limiter, how close real use comes to the limit. */
export function rateLimitReport() {
    return {
        since: since.toISOString(),
        note: 'Counts since the server last started. "over" are accounts or addresses that went past the limit; in watch mode they were not blocked.',
        limiters: Array.from(stats.entries()).map(([name, s]) => ({
            name, limit: s.limit, windowSeconds: s.windowMs / 1000, mode: s.enforced ? 'enforce' : 'watch',
            requests: s.requests, overLimit: s.overLimit, blocked: s.blocked,
            peak: s.peak, peakKey: s.peakKey,
            topOver: Array.from(s.over.entries()).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([key, hits]) => ({ key, hits })),
        })).sort((a, b) => a.name.localeCompare(b.name)),
    };
}

// ── The factory ────────────────────────────────────────────────────────────

type Keying = 'account' | 'address';

function makeLimiter(name: keyof typeof RATE_LIMIT_CONFIG, keying: Keying, opts: { failedOnly?: boolean } = {}): RequestHandler {
    const cfg = RATE_LIMIT_CONFIG[name];
    const prop = `rateLimit_${name}`;
    const limiter = rateLimit({
        windowMs: cfg.windowMs,
        limit: cfg.max,
        // Count only answers of 400 and above (a wrong password or code), not successful steps.
        skipSuccessfulRequests: !!opts.failedOnly,
        standardHeaders: true,
        legacyHeaders: false,
        skip: skipInLocalTests,
        requestPropertyName: prop,
        keyGenerator: (req) => (keying === 'account' ? accountKey(req) : null) ?? addressKey(req),
        handler: (req, res, next, options) => {
            const info = (req as any)[prop];
            const key = info?.key ?? 'unknown';
            const enforce = isEnforced(name);
            const tag = `${name}|${key}`;
            const now = Date.now();
            if ((loggedOver.get(tag) ?? 0) < now) {
                loggedOver.set(tag, now + cfg.windowMs);
                if (loggedOver.size > 5000) loggedOver.forEach((until, k) => { if (until < now) loggedOver.delete(k); });
                logger.warn(`[RATE_LIMIT] ${enforce ? 'blocked' : 'would block (watch mode)'}`, { limiter: name, key, used: info?.used, limit: cfg.max, path: req.path });
            }
            if (!enforce) return next();
            const s = stats.get(name); if (s) s.blocked++;
            res.status(options.statusCode).json({ success: false, message: cfg.message });
        },
    });
    return (req: Request, res: Response, next: NextFunction) => {
        limiter(req, res, (err?: any) => {
            const info = (req as any)[prop];
            if (info) note(name, info.key ?? 'unknown', info.used, cfg.max, cfg.windowMs);
            next(err);
        });
    };
}

// Sign-in: anonymous by nature — counted per address.
export const authLimiter = makeLimiter('auth', 'address');
/** Staff / Partner Hub credential attempts: failed ones only, own count. See RATE_LIMIT_CONFIG.adminAuth. */
export const adminAuthLimiter = makeLimiter('adminAuth', 'address', { failedOnly: true });
/**
 * Phone/OTP identity verification. See RATE_LIMIT_CONFIG.identity for why this
 * is much looser than `authLimiter`.
 */
export const identityLimiter = makeLimiter('identity', 'address');
/** Token refresh and logout. See RATE_LIMIT_CONFIG.session. */
export const sessionLimiter = makeLimiter('session', 'address');

// Signed-in traffic: counted per account (per address when signed out).
export const mobileLimiter = makeLimiter('mobileApi', 'account');
export const partnerLimiter = makeLimiter('partnerApi', 'account');
export const adminLimiter = makeLimiter('adminApi', 'account');

/** FTTH operator applications. Separate bucket — see RATE_LIMIT_CONFIG.operatorApply. */
export const operatorApplyLimiter = makeLimiter('operatorApply', 'address');
export const celebrationsBrowseLimiter = makeLimiter('celebrationsBrowse', 'address');
export const celebrationsSubmitLimiter = makeLimiter('celebrationsSubmit', 'address');
export const publicLimiter = makeLimiter('public', 'address');
