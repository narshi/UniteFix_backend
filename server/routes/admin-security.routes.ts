/**
 * Security tools.
 *
 * Staff (under /api/admin, so the global authenticateAdmin + capability guard
 * already ran — 'accounts' area: view to look, manage to act):
 *   GET  /api/admin/security/rate-limits           super admin: what the limits are seeing
 *   GET  /api/admin/security/pii-status            super admin: encrypted copies of ID and bank numbers (counts)
 *   GET  /api/admin/security/wallet-recon          super admin: wallets that disagree with their ledger (?partnerId=)
 *   POST /api/admin/admins/:id/unlock              end a login lock-out early
 *   GET  /api/admin/security/sessions              ?userId= | ?adminUserId= | ?phone=
 *   POST /api/admin/security/sessions/:id/end      sign one device out
 *   POST /api/admin/security/sessions/end-all      { userId } | { adminUserId }: sign out everywhere
 *
 * The person themselves (app; for the 1.0.41 "Where you're signed in" screen):
 *   GET  /api/client/sessions
 *   POST /api/client/sessions/:id/end
 */

import type { Express, Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { and, eq, or } from 'drizzle-orm';
import { db } from '../db';
import { authSessions, users } from '@shared/schema';
import { authenticateAdmin, authenticateAny, requireSuperAdmin } from '../middleware/auth.middleware';
import { rateLimitReport } from '../middleware/rate-limit';
import { LoginGuard } from '../services/login-guard.service';
import { SessionService } from '../services/session.service';
import { recordAudit } from '../lib/audit';

function sidOf(req: Request): number | null {
    try {
        const h = req.headers.authorization;
        const d: any = h?.startsWith('Bearer ') ? jwt.verify(h.slice(7), process.env.JWT_SECRET as string) : null;
        return Number.isInteger(d?.sid) ? d.sid : null;
    } catch { return null; }
}

function intOrNull(v: unknown): number | null {
    const n = Number(v);
    return v != null && v !== '' && Number.isInteger(n) && n > 0 ? n : null;
}

export function registerAdminSecurityRoutes(app: Express) {
    app.get('/api/admin/security/rate-limits', authenticateAdmin, requireSuperAdmin, (_req: Request, res: Response, next: NextFunction) => {
        try { res.json({ success: true, data: rateLimitReport() }); } catch (e) { next(e); }
    });

    // Read-only: every wallet that disagrees with its ledger, with each issue in
    // full (entry numbers, dates, amounts). ?partnerId= for one wallet.
    app.get('/api/admin/security/wallet-recon', authenticateAdmin, requireSuperAdmin, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { reconcileWallets } = await import('../services/wallet-reconciliation.service');
            const pid = Number(req.query.partnerId);
            res.json({ success: true, data: await reconcileWallets(Number.isInteger(pid) && pid > 0 ? pid : undefined) });
        } catch (e) { next(e); }
    });

    // Read-only: one partner's wallet and every row of both ledgers, oldest
    // first, to explain what wallet-recon flags. Names only: no phone, bank
    // details or metadata. ?partnerId= required.
    app.get('/api/admin/security/wallet-ledger', authenticateAdmin, requireSuperAdmin, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const pid = Number(req.query.partnerId);
            if (!Number.isInteger(pid) || pid <= 0) return res.status(400).json({ success: false, message: 'partnerId required' });
            const { db } = await import('../db');
            const { sql } = await import('drizzle-orm');
            const rows = (r: any) => r?.rows ?? r;
            const [wallet] = rows(await db.execute(sql`
                SELECT w.partner_id, e.full_name, w.balance_available, w.balance_hold, w.total_earned, w.updated_at
                  FROM partner_wallets w LEFT JOIN employees e ON e.id = w.partner_id
                 WHERE w.partner_id = ${pid}`));
            if (!wallet) return res.status(404).json({ success: false, message: 'No wallet for this partner' });
            const v2 = rows(await db.execute(sql`
                SELECT id, transaction_type AS type, amount, service_request_id AS sr,
                       balance_available_before AS avail_before, balance_available_after AS avail_after,
                       balance_hold_before AS hold_before, balance_hold_after AS hold_after,
                       release_date, is_released, released_at, parent_transaction_id AS parent, description, created_at
                  FROM wallet_transactions_v2 WHERE partner_id = ${pid} ORDER BY id`));
            const v1 = rows(await db.execute(sql`
                SELECT id, type, amount, service_request_id AS sr, balance_before, balance_after, description, created_at
                  FROM wallet_transactions WHERE provider_id = ${pid} ORDER BY id`));
            res.json({ success: true, data: { wallet, v2, v1 } });
        } catch (e) { next(e); }
    });

    // Security 3.1: are the encrypted copies complete and correct? Counts only, never a value.
    app.get('/api/admin/security/pii-status', authenticateAdmin, requireSuperAdmin, async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const { PiiSeal } = await import('../services/pii-seal.service');
            res.json({ success: true, data: await PiiSeal.verify() });
        } catch (e) { next(e); }
    });

    app.post('/api/admin/admins/:id/unlock', authenticateAdmin, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const id = intOrNull(req.params.id);
            if (!id) return res.status(400).json({ success: false, message: 'Invalid account id' });
            const row = await LoginGuard.unlock(id, (req as any).admin.userId);
            if (!row) return res.status(404).json({ success: false, message: 'Account not found' });
            res.json({ success: true, message: `${row.username} can sign in again.` });
        } catch (e) { next(e); }
    });

    // ── Staff: sessions ──

    app.get('/api/admin/security/sessions', authenticateAdmin, async (req: Request, res: Response, next: NextFunction) => {
        try {
            let userId = intOrNull(req.query.userId);
            const adminUserId = intOrNull(req.query.adminUserId);
            const phone = typeof req.query.phone === 'string' ? req.query.phone.replace(/\D/g, '').slice(-10) : '';
            if (!userId && !adminUserId && phone.length === 10) {
                const [u] = await db.select({ id: users.id }).from(users)
                    .where(or(eq(users.phone, phone), eq(users.phone, `+91${phone}`), eq(users.phone, `91${phone}`))).limit(1);
                if (!u) return res.status(404).json({ success: false, message: 'No account with that phone number.' });
                userId = u.id;
            }
            if (!userId && !adminUserId) return res.status(400).json({ success: false, message: 'Give a userId, adminUserId or phone.' });
            const data = await SessionService.list(userId ? { userId } : { adminUserId: adminUserId! }, 100);
            res.json({ success: true, data, account: userId ? { userId } : { adminUserId } });
        } catch (e) { next(e); }
    });

    app.post('/api/admin/security/sessions/end-all', authenticateAdmin, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const userId = intOrNull(req.body?.userId);
            const adminUserId = intOrNull(req.body?.adminUserId);
            if (!userId && !adminUserId) return res.status(400).json({ success: false, message: 'Give a userId or adminUserId.' });
            const by = (req as any).admin.userId;
            const n = await SessionService.endAllFor(userId ? { userId } : { adminUserId: adminUserId! }, 'ended_by_staff', by);
            await recordAudit({ entityType: userId ? 'user' : 'admin_user', entityId: (userId ?? adminUserId)!, action: 'sessions_ended_all', changedBy: by, metadata: { count: n } });
            res.json({ success: true, ended: n, message: n ? `Signed out of ${n} device${n === 1 ? '' : 's'}.` : 'No active sign-ins.' });
        } catch (e) { next(e); }
    });

    app.post('/api/admin/security/sessions/:id/end', authenticateAdmin, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const id = intOrNull(req.params.id);
            if (!id) return res.status(400).json({ success: false, message: 'Invalid session id' });
            const [s] = await db.select({ userId: authSessions.userId, adminUserId: authSessions.adminUserId, endedAt: authSessions.endedAt })
                .from(authSessions).where(eq(authSessions.id, id)).limit(1);
            if (!s) return res.status(404).json({ success: false, message: 'Session not found' });
            if (s.endedAt) return res.json({ success: true, ended: 0, message: 'Already signed out.' });
            const by = (req as any).admin.userId;
            const n = await SessionService.end([id], 'ended_by_staff', by);
            await recordAudit({ entityType: s.userId ? 'user' : 'admin_user', entityId: (s.userId ?? s.adminUserId)!, action: 'session_ended', changedBy: by, metadata: { sessionId: id } });
            res.json({ success: true, ended: n, message: 'Signed out of that device.' });
        } catch (e) { next(e); }
    });

    // ── The person: their own app sessions ──

    app.get('/api/client/sessions', authenticateAny, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const userId = (req as any).user.userId;
            const current = sidOf(req);
            const rows = await SessionService.list({ userId }, 30);
            const data = rows.filter(r => r.active).map(({ ip, ...r }) => ({ ...r, current: r.id === current }));
            res.json({ success: true, data });
        } catch (e) { next(e); }
    });

    app.post('/api/client/sessions/:id/end', authenticateAny, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const userId = (req as any).user.userId;
            const id = intOrNull(req.params.id);
            if (!id) return res.status(400).json({ success: false, message: 'Invalid session id' });
            const [own] = await db.select({ id: authSessions.id }).from(authSessions)
                .where(and(eq(authSessions.id, id), eq(authSessions.userId, userId))).limit(1);
            // Someone else's session reads as not found, not forbidden.
            if (!own) return res.status(404).json({ success: false, message: 'Not found' });
            const n = await SessionService.end([id], 'ended_by_user');
            res.json({ success: true, ended: n, message: n ? 'Signed out of that device.' : 'Already signed out.' });
        } catch (e) { next(e); }
    });
}
