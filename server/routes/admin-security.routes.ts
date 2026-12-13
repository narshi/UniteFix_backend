/**
 * Staff security tools: what the rate limits are seeing, login locks, and (in
 * a later step) sign-in sessions. Mounted under /api/admin, so the global
 * authenticateAdmin + capability guard already ran ('accounts' area).
 */

import type { Express, Request, Response, NextFunction } from 'express';
import { authenticateAdmin, requireSuperAdmin } from '../middleware/auth.middleware';
import { rateLimitReport } from '../middleware/rate-limit';
import { LoginGuard } from '../services/login-guard.service';

export function registerAdminSecurityRoutes(app: Express) {
    /** GET /api/admin/security/rate-limits — per limiter: limit, mode, peak use, who went over. */
    app.get('/api/admin/security/rate-limits', authenticateAdmin, requireSuperAdmin, (_req: Request, res: Response, next: NextFunction) => {
        try { res.json({ success: true, data: rateLimitReport() }); } catch (e) { next(e); }
    });

    /** POST /api/admin/admins/:id/unlock — end a login lock-out early (accounts:manage). */
    app.post('/api/admin/admins/:id/unlock', authenticateAdmin, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const id = Number(req.params.id);
            if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Invalid account id' });
            const row = await LoginGuard.unlock(id, (req as any).admin.userId);
            if (!row) return res.status(404).json({ success: false, message: 'Account not found' });
            res.json({ success: true, message: `${row.username} can sign in again.` });
        } catch (e) { next(e); }
    });
}
