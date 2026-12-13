/**
 * Staff security tools: what the rate limits are seeing, and (in later steps)
 * login locks and sign-in sessions. Mounted under /api/admin, so the global
 * authenticateAdmin + capability guard ('accounts') already ran.
 */

import type { Express, Request, Response, NextFunction } from 'express';
import { authenticateAdmin, requireSuperAdmin } from '../middleware/auth.middleware';
import { rateLimitReport } from '../middleware/rate-limit';

export function registerAdminSecurityRoutes(app: Express) {
    /** GET /api/admin/security/rate-limits — per limiter: limit, mode, peak use, who went over. */
    app.get('/api/admin/security/rate-limits', authenticateAdmin, requireSuperAdmin, (_req: Request, res: Response, next: NextFunction) => {
        try { res.json({ success: true, data: rateLimitReport() }); } catch (e) { next(e); }
    });
}
