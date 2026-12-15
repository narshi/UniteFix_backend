/**
 * Two-step login endpoints for website logins (staff, Partner Hub, operators).
 * All under /api/admin/auth, which the global admin check skips: each route
 * checks its own token — a full sign-in token, or the 10-minute half sign-in
 * token from the password step.
 *
 *   POST /api/admin/auth/mfa/verify          { mfaToken, code }   code (or backup code) → signed in
 *   POST /api/admin/auth/mfa/setup           [{ mfaToken }]       new QR code
 *   POST /api/admin/auth/mfa/setup/confirm   { code, mfaToken? }  switch on; backup codes (+ sign-in when mid-login)
 *   GET  /api/admin/auth/mfa/status
 *   POST /api/admin/auth/mfa/backup-codes    { code }             new set
 *   POST /api/admin/auth/mfa/disable         { code }             refused while required
 *   POST /api/admin/auth/mfa/step-up         { code }             before a sensitive action
 *   POST /api/admin/admins/:id/mfa/reset     super admin: lost phone
 */

import type { Express, Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { adminUsers } from '@shared/schema';
import { authenticateAdmin, requireSuperAdmin } from '../middleware/auth.middleware';
import { MfaService, isRequiredFor, withoutSecrets } from '../services/mfa.service';
import { SessionService } from '../services/session.service';
import { LoginGuard } from '../services/login-guard.service';
import { clientIp } from '../lib/client-ip';
import { isWebSignIn, setWebSession } from '../lib/web-session';

const JWT_SECRET = () => process.env.JWT_SECRET as string;

/** The last step of every website sign-in: session, token, response body. */
export async function finishWebSignIn(req: Request, admin: any, opts: { mfa: boolean; weak: boolean }) {
    await db.update(adminUsers).set({ lastLogin: new Date() }).where(eq(adminUsers.id, admin.id));
    // kind: 'admin' marks a token minted from an admin_users row; sid ties it to its session.
    const sid = await SessionService.start({ adminUserId: admin.id, role: admin.role }, 'web', req);
    if (opts.mfa) await MfaService.markSession(sid);
    const token = jwt.sign({ userId: admin.id, role: admin.role, kind: 'admin', ...(sid ? { sid } : {}) }, JWT_SECRET(), { expiresIn: '8h' });
    // The website keeps its sign-in in an HttpOnly cookie, out of page scripts' reach
    // (server/lib/web-session.ts); apps still get the token in the reply.
    if (isWebSignIn(req) && req.res) {
        setWebSession(req.res, token);
        return { success: true, message: 'Admin login successful', admin: withoutSecrets(admin), passwordIsWeak: opts.weak };
    }
    return { success: true, message: 'Admin login successful', admin: withoutSecrets(admin), token, passwordIsWeak: opts.weak };
}

/** A full website sign-in on this request → the admin id (and session), or null. */
function signedIn(req: Request): { adminUserId: number; sid?: number } | null {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return null;
    try {
        const d: any = jwt.verify(h.slice(7), JWT_SECRET());
        if (d?.kind !== 'admin' || !Number.isInteger(d.userId)) return null;
        return { adminUserId: d.userId, sid: Number.isInteger(d.sid) ? d.sid : undefined };
    } catch { return null; }
}

async function activeAdmin(id: number) {
    const [a] = await db.select().from(adminUsers).where(eq(adminUsers.id, id)).limit(1);
    return a && a.isActive && !a.deletedAt ? a : null;
}

const bad = (res: Response, status: number, message: string, code?: string) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });

/**
 * Check a code against the lock-out: counts as an attempt, every 5th wrong one
 * in a row locks the login like a wrong password does.
 */
async function guardedCheck(req: Request, admin: { id: number; username: string | null; role: string | null }, code: string) {
    const attempt = await LoginGuard.begin(admin.id);
    if (!attempt.ok) return { locked: LoginGuard.minutesLeft(attempt.lockedUntil) } as const;
    const r = await MfaService.check(admin.id, code);
    if (r.ok) { await LoginGuard.succeeded(admin.id); return { ...r, ok: true } as const; }
    await LoginGuard.failed(admin, attempt, clientIp(req));
    return { ok: false } as const;
}

const lockedMessage = (mins: number) => `Too many wrong codes. This login is paused for ${mins} minute${mins === 1 ? '' : 's'}. Ask your administrator if you need it sooner.`;

export function registerAdminMfaRoutes(app: Express) {
    app.post('/api/admin/auth/mfa/verify', async (req: Request, res: Response, next: NextFunction) => {
        try {
            const half = MfaService.readHalfToken(req.body?.mfaToken);
            if (!half || half.purpose !== 'verify') return bad(res, 401, 'Sign-in timed out. Enter your password again.', 'MFA_EXPIRED');
            const admin = await activeAdmin(half.adminUserId);
            if (!admin) return bad(res, 401, 'Invalid admin credentials');
            const r = await guardedCheck(req, admin, String(req.body?.code ?? ''));
            if ('locked' in r) return res.status(429).json({ success: false, code: 'LOGIN_LOCKED', retryAfterMinutes: r.locked, message: lockedMessage(r.locked!) });
            if (!r.ok) return bad(res, 401, 'That code is not right. Enter the code showing now in your authenticator app, or a backup code.', 'MFA_WRONG');
            const body = await finishWebSignIn(req, admin, { mfa: true, weak: half.weak });
            res.json({ ...body, ...(r.usedBackup ? { backupCodesLeft: r.backupCodesLeft } : {}) });
        } catch (e) { next(e); }
    });

    /** Who is setting up: mid-login (half token, purpose 'setup') or already signed in. */
    const setupWho = (req: Request) => {
        const half = MfaService.readHalfToken(req.body?.mfaToken);
        if (half?.purpose === 'setup') return { adminUserId: half.adminUserId, midLogin: true, weak: half.weak };
        const s = signedIn(req);
        return s ? { adminUserId: s.adminUserId, midLogin: false, weak: false, sid: s.sid } : null;
    };

    app.post('/api/admin/auth/mfa/setup', async (req: Request, res: Response, next: NextFunction) => {
        try {
            const who = setupWho(req);
            if (!who || !(await activeAdmin(who.adminUserId))) return bad(res, 401, 'Sign in first.');
            if (!who.midLogin && await MfaService.isEnabled(who.adminUserId)) return bad(res, 409, 'Two-step login is already on. Switch it off first to move it to a new phone.');
            const s = await MfaService.beginSetup(who.adminUserId);
            res.json({ success: true, data: s });
        } catch (e) { next(e); }
    });

    app.post('/api/admin/auth/mfa/setup/confirm', async (req: Request, res: Response, next: NextFunction) => {
        try {
            const who = setupWho(req);
            const admin = who ? await activeAdmin(who.adminUserId) : null;
            if (!who || !admin) return bad(res, 401, 'Sign in first.');
            if (!who.midLogin && admin.mfaEnabledAt) return bad(res, 409, 'Two-step login is already on.');
            const r = await MfaService.confirmSetup(admin.id, String(req.body?.code ?? ''));
            if (!r.ok) return bad(res, 400, r.message, 'MFA_WRONG');
            if (who.midLogin) {
                const fresh = (await activeAdmin(admin.id))!;
                return res.json({ ...(await finishWebSignIn(req, fresh, { mfa: true, weak: who.weak })), backupCodes: r.backupCodes });
            }
            await MfaService.markSession(who.sid);
            res.json({ success: true, message: 'Two-step login is on.', backupCodes: r.backupCodes });
        } catch (e) { next(e); }
    });

    app.get('/api/admin/auth/mfa/status', async (req: Request, res: Response, next: NextFunction) => {
        try {
            const s = signedIn(req);
            if (!s) return bad(res, 401, 'Sign in first.');
            res.json({ success: true, data: await MfaService.status(s.adminUserId) });
        } catch (e) { next(e); }
    });

    /** For the rest: signed in, two-step on, and a current code. */
    const withCode = async (req: Request, res: Response) => {
        const s = signedIn(req);
        const admin = s ? await activeAdmin(s.adminUserId) : null;
        if (!s || !admin) { bad(res, 401, 'Sign in first.'); return null; }
        if (!admin.mfaEnabledAt) { bad(res, 409, 'Two-step login is not on for this account.', 'MFA_NOT_ENABLED'); return null; }
        const r = await guardedCheck(req, admin, String(req.body?.code ?? ''));
        if ('locked' in r) { res.status(429).json({ success: false, code: 'LOGIN_LOCKED', retryAfterMinutes: r.locked, message: lockedMessage(r.locked!) }); return null; }
        if (!r.ok) { bad(res, 401, 'That code is not right.', 'MFA_WRONG'); return null; }
        return { admin, sid: s.sid };
    };

    app.post('/api/admin/auth/mfa/step-up', async (req: Request, res: Response, next: NextFunction) => {
        try {
            const ok = await withCode(req, res);
            if (!ok) return;
            await MfaService.markSession(ok.sid);
            res.json({ success: true, message: 'Confirmed.' });
        } catch (e) { next(e); }
    });

    app.post('/api/admin/auth/mfa/backup-codes', async (req: Request, res: Response, next: NextFunction) => {
        try {
            const ok = await withCode(req, res);
            if (!ok) return;
            res.json({ success: true, backupCodes: await MfaService.newBackupCodes(ok.admin.id) });
        } catch (e) { next(e); }
    });

    app.post('/api/admin/auth/mfa/disable', async (req: Request, res: Response, next: NextFunction) => {
        try {
            const s = signedIn(req);
            if (s && await isRequiredFor(s.adminUserId)) return bad(res, 403, 'Two-step login is required for your account, so it can\'t be switched off. To move it to a new phone, ask a super admin to reset it.', 'MFA_REQUIRED');
            const ok = await withCode(req, res);
            if (!ok) return;
            await MfaService.disable(ok.admin.id, ok.admin.id, 'mfa_disabled');
            res.json({ success: true, message: 'Two-step login is off.' });
        } catch (e) { next(e); }
    });

    app.post('/api/admin/admins/:id/mfa/reset', authenticateAdmin, requireSuperAdmin, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const id = Number(req.params.id);
            const admin = Number.isInteger(id) ? (await db.select({ id: adminUsers.id, username: adminUsers.username }).from(adminUsers).where(eq(adminUsers.id, id)).limit(1))[0] : null;
            if (!admin) return bad(res, 404, 'Account not found');
            const by = (req as any).admin.userId;
            await MfaService.disable(id, by, 'mfa_reset');
            // A lost phone may be in someone else's hands with a live sign-in: end them all.
            await SessionService.endAllFor({ adminUserId: id }, 'ended_by_staff', by);
            res.json({ success: true, message: `Two-step login reset for ${admin.username}. They've been signed out everywhere and can set it up again on their new phone.` });
        } catch (e) { next(e); }
    });
}
