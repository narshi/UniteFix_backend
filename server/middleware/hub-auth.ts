/**
 * Partner Hub authentication.
 *
 * Accepts a dashboard token whose role is 'partner' (Hub login) or 'operator'
 * (an FTTH operator's original owner login), checks the login is live, and
 * resolves the business, team role, modules and plan into `req.hub`.
 *
 * A business still under review may sign in — it has to, to upload documents
 * and accept the agreement — but only routes registered with `allowPending`
 * answer it. Everything else waits for approval.
 */

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { adminUsers, users } from '@shared/schema';
import { PartnerHubService, HubContext, HubError } from '../services/partner-hub.service';
import type { HubPermission, HubModule } from '@shared/hub';
import logger from '../lib/logger';
import { overlongAppToken } from './auth.middleware';

const JWT_SECRET = process.env.JWT_SECRET as string;

export interface HubRequest extends Request { hub?: HubContext }

/** What a login on a temporary password may still reach. */
const PASSWORD_CHANGE_PATHS = new Set(['/api/hub/me', '/api/hub/password']);

export function authenticateHub(opts: { allowPending?: boolean } = {}) {
    return async (req: Request, res: Response, next: NextFunction) => {
        const token = req.headers['authorization']?.split(' ')[1];
        if (!token) return res.status(401).json({ success: false, message: 'Sign in to the Partner Hub.' });

        let decoded: any;
        try {
            decoded = jwt.verify(token, JWT_SECRET);
        } catch (error: any) {
            return res.status(401).json({
                success: false, code: 'SESSION_EXPIRED',
                message: error?.name === 'TokenExpiredError' ? 'Session expired. Please sign in again.' : 'Invalid session. Please sign in again.',
            });
        }
        // The owner in the UniteFix app: a users login with role business_partner.
        if (decoded.role === 'business_partner') {
            // An app token is 15 minutes; a longer one is not one this server issues.
            if (overlongAppToken(decoded)) {
                return res.status(401).json({ success: false, code: 'SESSION_EXPIRED', message: 'Session expired. Please sign in again.' });
            }
            try {
                const [u] = await db.select({ isActive: users.isActive, deletedAt: users.deletedAt }).from(users).where(eq(users.id, decoded.userId)).limit(1);
                if (!u || u.deletedAt || u.isActive === false) {
                    return res.status(403).json({ success: false, code: 'LOGIN_DISABLED', message: 'This account has been switched off. Contact UniteFix.' });
                }
                const { BusinessPartnerService } = await import('../services/business-partner.service');
                const bp = await BusinessPartnerService.byUserId(decoded.userId);
                if (!bp) return res.status(403).json({ success: false, message: 'This login is not linked to a partner business. Contact UniteFix.' });
                const ctx = await PartnerHubService.contextForApp(bp, decoded.userId);
                if (ctx.status !== 'active' && !opts.allowPending) {
                    return res.status(403).json({ success: false, code: 'PARTNER_NOT_ACTIVE', message: ctx.status === 'pending_approval' ? 'Your application is under review. This opens once UniteFix approves it.' : ctx.status === 'disabled' ? 'Your partner account has been disabled. Contact UniteFix to have it enabled again.' : 'Your partner account is paused. Contact UniteFix.' });
                }
                (req as HubRequest).hub = ctx;
                return next();
            } catch (err: any) {
                logger.error('[HUB] App login lookup failed', { error: err?.message });
                return res.status(500).json({ success: false, message: 'Authentication lookup failed' });
            }
        }
        if (decoded.role !== 'partner' && decoded.role !== 'operator') {
            return res.status(403).json({ success: false, message: 'Partner Hub access required' });
        }

        try {
            const [login] = await db.select({ isActive: adminUsers.isActive, deletedAt: adminUsers.deletedAt, username: adminUsers.username, mustChangePassword: adminUsers.mustChangePassword, mfaEnabledAt: adminUsers.mfaEnabledAt })
                .from(adminUsers).where(eq(adminUsers.id, decoded.userId)).limit(1);
            if (!login || login.deletedAt || login.isActive === false) {
                return res.status(403).json({ success: false, code: 'LOGIN_DISABLED', message: 'This login has been switched off. Ask the business owner.' });
            }
            // Still on a temporary password (someone else knows it): only "who am I" and "set my password" until they choose their own.
            if (login.mustChangePassword && !PASSWORD_CHANGE_PATHS.has(req.path)) {
                return res.status(403).json({ success: false, code: 'PASSWORD_CHANGE_REQUIRED', message: 'Choose your own password first: you signed in with a temporary one.' });
            }

            const ctx = await PartnerHubService.context(decoded.userId, login.username);
            if (!ctx) {
                return res.status(403).json({ success: false, message: 'This login is not linked to a partner business. Contact UniteFix.' });
            }
            // Two-step required for this login (PARTNER_MFA_FROM / MFA_REQUIRED)
            // and not set up: only "who am I", so the Hub can show the setup
            // screen. Covers logins that signed in before it became required.
            if (req.path !== '/api/hub/me') {
                const { hubNeedsTwoStep } = await import('../services/mfa.service');
                if (await hubNeedsTwoStep(decoded.userId, !!login.mfaEnabledAt)) {
                    return res.status(403).json({ success: false, code: 'MFA_SETUP_REQUIRED', message: 'Two-step login is now required for your Partner Hub login. Set it up to continue: it takes 2 minutes.' });
                }
            }
            if (ctx.status !== 'active' && !opts.allowPending) {
                return res.status(403).json({
                    success: false, code: 'PARTNER_NOT_ACTIVE',
                    message: ctx.status === 'pending_approval'
                        ? 'Your application is under review. This opens once UniteFix approves it.'
                        : ctx.status === 'disabled' ? 'Your partner account has been disabled. Contact UniteFix to have it enabled again.' : 'Your partner account is paused. Contact UniteFix.',
                });
            }
            (req as HubRequest).hub = ctx;
            next();
        } catch (err: any) {
            logger.error('[HUB] Authentication lookup failed', { error: err?.message });
            res.status(500).json({ success: false, message: 'Authentication lookup failed' });
        }
    };
}

/** Role gate for a route. */
export function hubCan(perm: HubPermission) {
    return (req: Request, res: Response, next: NextFunction) => {
        const ctx = (req as HubRequest).hub!;
        try { PartnerHubService.require(ctx, perm); next(); }
        catch (e) { const h = e as HubError; res.status(h.status).json({ success: false, code: h.code, message: h.message }); }
    };
}

/** Module gate for a route. */
export function hubModule(mod: HubModule) {
    return (req: Request, res: Response, next: NextFunction) => {
        const ctx = (req as HubRequest).hub!;
        try { PartnerHubService.requireModule(ctx, mod); next(); }
        catch (e) { const h = e as HubError; res.status(h.status).json({ success: false, code: h.code, message: h.message }); }
    };
}

/** Turn a HubError into its response; anything else to the error handler. */
export function hubError(error: any, res: Response, next: NextFunction) {
    if (error instanceof HubError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    next(error);
}
