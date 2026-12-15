/**
 * PHASE 2: Authentication Middleware
 * 
 * Separated auth middleware for mobile, partner, and admin audiences.
 * No shared middleware with role-based branching.
 * 
 * All middleware functions accept standard Express Request type for compatibility.
 * Use the exported interface types (AuthRequest, etc.) in route handlers for type-safe access.
 */

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../db';
import { employees, users, adminUsers, adminRoles, adminRoleCapabilities, ftthOperators } from '@shared/schema';
import { eq } from 'drizzle-orm';
import {
    SYSTEM_ROLES,
    superAdminCapabilities,
    expandCapabilities,
    CAPABILITY_AREA_BY_KEY,
    DEFAULT_ADMIN_CAPABILITIES,
    OPERATOR_CAPABILITIES,
    PARTNER_SCOPED_SLUGS,
} from '@shared/capabilities';
import logger from '../lib/logger';

if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET environment variable is required");
}
const JWT_SECRET: string = process.env.JWT_SECRET;

/**
 * App access tokens (customer, expert, partner owner) are issued for 15
 * minutes and renewed with a refresh token, which the server can revoke. The
 * retired password routes also handed out a 30-DAY access token with every
 * sign-in — nothing could end one early: not logout, not a password reset, not
 * the account's owner proving their number.
 *
 * None are issued any more, and this refuses any still in circulation: an app
 * token whose own lifetime (exp − iat) is longer than an hour is not one this
 * server mints. Answered like an expired token, so a genuine app simply
 * refreshes.
 */
const MAX_APP_TOKEN_LIFETIME_SECONDS = 60 * 60;
export function overlongAppToken(decoded: any): boolean {
    const iat = Number(decoded?.iat), exp = Number(decoded?.exp);
    if (!Number.isFinite(iat) || !Number.isFinite(exp)) return true; // no expiry at all
    return exp - iat > MAX_APP_TOKEN_LIFETIME_SECONDS;
}

// Extended Request types for each audience — use in route handlers for type-safe access
export interface AuthRequest extends Request {
    user?: {
        userId: number;
        role: string;
    };
}

export interface MobileRequest extends Request {
    user?: {
        userId: number;
        role: 'user';
        phone: string;
    };
}

export interface PartnerRequest extends Request {
    partner?: {
        userId: number;
        partnerId: number;
        role: 'serviceman';
        verificationStatus: string;
    };
}

export interface AdminRequest extends Request {
    admin?: {
        userId: number;
        role: 'admin' | 'super_admin';
        username: string;
    };
}

export interface OperatorRequest extends Request {
    operator?: {
        /** admin_users.id — the login. */
        adminUserId: number;
        /** ftth_operators.id — the tenant. Scope EVERY query by this. */
        operatorId: number;
        companyName: string;
        username: string;
    };
}



/**
 * Partner/Serviceman authentication middleware
 * Validates JWT token for service partner users.
 *
 * IMPORTANT: partnerId and verificationStatus are fetched live from DB, not from JWT.
 * This ensures an admin suspension takes effect immediately, not after token expiry.
 */
export function authenticatePartner(req: Request, res: Response, next: NextFunction) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        return res.status(401).json({
            success: false,
            message: 'Access token required for partner'
        });
    }

    let decoded: any;
    try {
        decoded = jwt.verify(token, JWT_SECRET) as any;
    } catch (error) {
        return res.status(403).json({
            success: false,
            message: 'Invalid or expired token'
        });
    }

    if (decoded.role !== 'serviceman') {
        return res.status(403).json({
            success: false,
            message: 'This endpoint is restricted to service partner accounts'
        });
    }
    if (overlongAppToken(decoded)) {
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }

    // Live DB lookup — fetch partnerId and verificationStatus (cannot trust JWT for these)
    db.select({
        id: employees.id,
        verificationStatus: employees.documentVerificationStatus,
        isActive: employees.isActive,
        accountDeletedAt: users.deletedAt,
    })
    .from(employees)
    .leftJoin(users, eq(users.id, employees.userId))
    .where(eq(employees.userId, decoded.userId))
    .limit(1)
    .then(([provider]) => {
        if (!provider) {
            return res.status(403).json({
                success: false,
                message: 'Service provider account not found'
            });
        }

        // A closed account is signed out on its very next request, as on the
        // customer routes. Only the expert's verification status was read here,
        // so an expert whose account had been deleted kept working until their
        // token ran out.
        if (provider.accountDeletedAt) {
            return res.status(403).json({ success: false, message: 'This account has been closed.' });
        }

        // Block only genuine suspensions/rejections.
        //
        // `employees.isActive` is overloaded: it means "admin has approved" AND
        // "not suspended". Rejecting on isActive alone locked out every BRAND-NEW
        // partner, who is created with isActive:false while awaiting verification
        // — and told them they were "suspended". Worse, it also blocked
        // GET /api/partner/verification-status, the endpoint their pending screen
        // polls, so they could never see approval without logging out and back in.
        //
        // Gate on the verification status instead, which is the field that
        // actually distinguishes "not yet approved" from "access revoked".
        const revoked = provider.verificationStatus === 'suspended'
            || provider.verificationStatus === 'rejected';

        if (revoked) {
            return res.status(403).json({
                success: false,
                message: provider.verificationStatus === 'rejected'
                    ? 'Your partner application was not approved. Please contact support.'
                    : 'Your partner account has been suspended. Please contact support.',
            });
        }

        (req as any).partner = {
            userId: decoded.userId,
            partnerId: provider.id,           // ← live from DB (was always undefined from JWT)
            role: decoded.role,
            verificationStatus: provider.verificationStatus, // ← live from DB
            isActive: provider.isActive,
        };

        // Backward compat: set req.user as well
        (req as any).user = {
            userId: decoded.userId,
            role: decoded.role,
        };

        next();
    })
    .catch(() => {
        return res.status(500).json({
            success: false,
            message: 'Authentication lookup failed'
        });
    });
}

/**
 * Requires a partner whose documents have been VERIFIED by an admin.
 *
 * Runs after authenticatePartner. That middleware now only blocks suspended and
 * rejected accounts, so an unverified partner can read their own profile and
 * poll their verification status — but must not be able to take jobs, submit
 * bills, collect cash or withdraw money. This is that gate.
 */
export function requireVerifiedPartner(req: Request, res: Response, next: NextFunction) {
    const partner = (req as any).partner;

    if (!partner) {
        return res.status(401).json({ success: false, message: 'Partner authentication required' });
    }

    if (partner.verificationStatus !== 'verified') {
        return res.status(403).json({
            success: false,
            code: 'VERIFICATION_PENDING',
            message: 'Your account is pending verification. You can start working once an admin approves your documents.',
        });
    }

    next();
}

/**
 * Admin authentication middleware
 * Validates JWT token for admin dashboard users
 */
/** Roles the APP issues tokens for (users table). None of them is ever an admin. */
const APP_TOKEN_ROLES = new Set(['user', 'serviceman', 'business_partner']);

export function authenticateAdmin(req: Request, res: Response, next: NextFunction) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        return res.status(401).json({
            success: false,
            message: 'Admin access token required'
        });
    }

    let decoded: any;
    try {
        decoded = jwt.verify(token, JWT_SECRET) as any;
    } catch (error: any) {
        // 401, not 403, when the token has simply EXPIRED.
        //
        // 403 means "we know who you are and you may not do this", which is not
        // what an 8-hour-old admin token is. The dashboard only treats 401 as
        // "session over", so returning 403 left an expired admin looking at a
        // page of errors with a dead token still in localStorage, instead of
        // being sent to the login screen.
        //
        // Deliberately NOT changed for the customer/partner middleware: the
        // mobile client refreshes on 403, so moving those to 401 would break
        // token refresh entirely.
        if (error?.name === 'TokenExpiredError') {
            return res.status(401).json({
                success: false,
                message: 'Admin session expired. Please sign in again.',
                code: 'SESSION_EXPIRED',
            });
        }
        return res.status(403).json({
            success: false,
            message: 'Invalid or expired admin token'
        });
    }

    // Only a token from the admin login (stamped kind: 'admin') can be an admin.
    //
    // App tokens (customer, expert, partner owner) are signed with the same
    // secret and carry a users.id. Looking that id up in admin_users, as this
    // used to, made every app account whose users.id equalled an active admin's
    // id that admin — a customer with id 2 got super admin.
    // The token's role claim is only a cheap pre-filter — the ROW decides.
    // Partner Hub logins ('partner') are refused here exactly like operators.
    if (decoded.role === 'operator' || decoded.role === 'partner') {
        return res.status(403).json({ success: false, message: 'Admin access required' });
    }
    if (decoded.kind !== 'admin') {
        if (APP_TOKEN_ROLES.has(decoded.role)) {
            logger.warn('[AUTH] App token refused on an admin route', { claimedUserId: decoded.userId, claimedRole: decoded.role });
            return res.status(403).json({ success: false, message: 'Admin access required' });
        }
        // An admin token from before the stamp: sign in again (8-hour tokens, so at most once).
        return res.status(401).json({ success: false, code: 'SESSION_EXPIRED', message: 'Please sign in again.' });
    }

    // Defence in depth: confirm the token maps to a real, active row in
    // `adminUsers`. Previously the role claim alone was sufficient, so ANY token
    // carrying role:'admin' was accepted — which is what turned the signup
    // escalation into full admin access. Admin tokens are minted only by
    // /api/admin/auth/login, where userId is an adminUsers.id.
    resolveAdminIdentity(decoded.userId)
        .then((identity) => {
            if (!identity) {
                logger.warn('[AUTH] Admin token rejected — no matching admin account', {
                    claimedUserId: decoded.userId,
                    claimedRole: decoded.role,
                });
                return res.status(403).json({ success: false, message: 'Admin access required' });
            }

            if (identity.deletedAt) {
                return res.status(403).json({
                    success: false,
                    message: 'This account has been removed.',
                });
            }

            if (!identity.isActive) {
                return res.status(403).json({
                    success: false,
                    message: 'This admin account has been deactivated.',
                });
            }

            // The ROW's role and capabilities win, never the token claim. Tokens
            // are long-lived, so trusting the claim meant demoting a super_admin
            // changed nothing until their token expired — they kept Database
            // Console and delete access the whole time. Reading it here makes a
            // demotion, or an untick on the Roles screen, effective on the
            // admin's very next request.
            //
            // SCOPE is the hard boundary, checked before any capability: an
            // operator-scope role can never reach a staff route no matter what
            // its capabilities say.
            if (identity.scope !== 'staff') {
                logger.warn('[AUTH] Non-staff role rejected from a staff route', {
                    adminId: identity.userId, role: identity.role,
                });
                return res.status(403).json({ success: false, message: 'Admin access required' });
            }

            (req as any).admin = {
                userId: identity.userId,
                role: identity.role,
                roleId: identity.roleId,
                roleName: identity.roleName,
                username: identity.username ?? decoded.username,
                capabilities: identity.capabilities,
                isSuperAdmin: identity.role === SYSTEM_ROLES.SUPER_ADMIN,
            };

            next();
        })
        .catch((err: any) => {
            logger.error('[AUTH] Admin authentication lookup failed', { error: err?.message });
            return res.status(500).json({ success: false, message: 'Admin authentication lookup failed' });
        });
}

export interface AdminIdentity {
    userId: number;
    username: string | null;
    role: string;
    roleId: number | null;
    roleName: string | null;
    scope: 'staff' | 'operator';
    isActive: boolean;
    deletedAt: Date | null;
    /** Already expanded — `manage` implies `view`. */
    capabilities: Set<string>;
}

/**
 * Load an admin account with its role and effective capabilities.
 *
 * Two rows that would otherwise be a footgun:
 *   - super_admin's grants are COMPUTED, never read from the table. If they were
 *     editable somebody would eventually untick "Roles & Access" on the last
 *     super admin and lock the company out with no way back in.
 *   - an account with no role row falls back to its legacy `role` slug, so an
 *     install part-way through the migration still authenticates.
 */
export async function resolveAdminIdentity(userId: number): Promise<AdminIdentity | null> {
    const [row] = await db
        .select({
            id: adminUsers.id,
            username: adminUsers.username,
            legacyRole: adminUsers.role,
            roleId: adminUsers.roleId,
            isActive: adminUsers.isActive,
            deletedAt: adminUsers.deletedAt,
            roleSlug: adminRoles.slug,
            roleName: adminRoles.name,
            roleScope: adminRoles.scope,
        })
        .from(adminUsers)
        .leftJoin(adminRoles, eq(adminRoles.id, adminUsers.roleId))
        .where(eq(adminUsers.id, userId))
        .limit(1);

    if (!row) return null;

    const slug = row.roleSlug ?? row.legacyRole;
    // A partner-facing slug is operator-scoped even with no role row — a
    // 'partner' login falling back to 'staff' would reach staff routes.
    const scope: 'staff' | 'operator' = PARTNER_SCOPED_SLUGS.includes(slug)
        ? 'operator'
        : ((row.roleScope as 'staff' | 'operator' | null) ?? 'staff');

    let capabilities: Set<string>;
    if (slug === SYSTEM_ROLES.SUPER_ADMIN) {
        capabilities = new Set(superAdminCapabilities());
    } else if (row.roleId) {
        const granted = await db
            .select({ capability: adminRoleCapabilities.capability })
            .from(adminRoleCapabilities)
            .where(eq(adminRoleCapabilities.roleId, row.roleId));
        capabilities = expandCapabilities(granted.map(g => g.capability));
    } else {
        // No role row yet (pre-migration). Legacy 'admin' keeps the grants it
        // effectively had; anything unrecognised gets nothing rather than
        // everything.
        capabilities = expandCapabilities(
            slug === SYSTEM_ROLES.ADMIN ? DEFAULT_ADMIN_CAPABILITIES
                : slug === SYSTEM_ROLES.FTTH_OPERATOR ? OPERATOR_CAPABILITIES
                    : [],
        );
    }

    return {
        userId: row.id,
        username: row.username,
        role: slug,
        roleId: row.roleId,
        roleName: row.roleName ?? slug,
        scope,
        isActive: row.isActive !== false,
        deletedAt: row.deletedAt,
        capabilities,
    };
}

/**
 * Gate a route on a capability. Replaces the old `requireSuperAdmin` on
 * everything except the handful of actions that are structurally super-admin.
 *
 * Must run AFTER authenticateAdmin, which is what populates req.admin with
 * capabilities read from the database rather than the token.
 */
export function requireCapability(capability: string) {
    return (req: Request, res: Response, next: NextFunction) => {
        const admin = (req as any).admin as
            { userId: number; role: string; capabilities?: Set<string> } | undefined;

        if (!admin) {
            return res.status(401).json({ success: false, message: 'Admin authentication required' });
        }

        if (!admin.capabilities?.has(capability)) {
            logger.warn('[AUTH] Capability refused', {
                adminId: admin.userId, role: admin.role, capability, path: req.originalUrl,
            });
            const area = CAPABILITY_AREA_BY_KEY[capability.split(':')[0]];
            return res.status(403).json({
                success: false,
                code: 'CAPABILITY_REQUIRED',
                message: area
                    ? `Your role does not allow you to ${capability.endsWith(':manage') ? 'change' : 'view'} ${area.label}.`
                    : 'Your role does not allow this action.',
            });
        }

        next();
    };
}


/**
 * FTTH operator authentication.
 *
 * Mounted ONLY on /api/ftth/admin/*. `authenticateAdmin` is deliberately left
 * untouched: it already rejects every role that is not admin/super_admin, so an
 * operator token is refused by all ~90 existing /api/admin/* routes with no
 * route-by-route audit and no allowlist that can drift out of date. Relaxing the
 * shared middleware instead would have turned every staff route into something
 * that needs re-checking.
 *
 * Keeps the three properties authenticateAdmin earned the hard way:
 *   - an EXPIRED token is 401, not 403, so the dashboard signs the user out
 *     instead of showing a page of errors with a dead token in localStorage
 *   - the DATABASE ROW's role wins over the token claim, so a demotion or a
 *     suspension takes effect on the very next request rather than in 8 hours
 *   - the token must map to a real, active row — a role claim alone is never enough
 *
 * Additionally resolves the tenant: `req.operator.operatorId` is the ONLY
 * operator id a handler may trust. Never read one from the request body.
 */
export function authenticateOperator(req: Request, res: Response, next: NextFunction) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        return res.status(401).json({
            success: false,
            message: 'Operator access token required',
        });
    }

    let decoded: any;
    try {
        decoded = jwt.verify(token, JWT_SECRET) as any;
    } catch (error: any) {
        if (error?.name === 'TokenExpiredError') {
            return res.status(401).json({
                success: false,
                message: 'Session expired. Please sign in again.',
                code: 'SESSION_EXPIRED',
            });
        }
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }

    if (decoded.role !== 'operator' && decoded.role !== 'partner') {
        return res.status(403).json({ success: false, message: 'Operator access required' });
    }

    db.select({
        adminId: adminUsers.id,
        username: adminUsers.username,
        role: adminUsers.role,
        roleScope: adminRoles.scope,
        isActive: adminUsers.isActive,
        deletedAt: adminUsers.deletedAt,
        operatorId: ftthOperators.id,
        companyName: ftthOperators.companyName,
        operatorStatus: ftthOperators.status,
    })
        .from(adminUsers)
        .leftJoin(adminRoles, eq(adminRoles.id, adminUsers.roleId))
        .leftJoin(ftthOperators, eq(ftthOperators.adminUserId, adminUsers.id))
        .where(eq(adminUsers.id, decoded.userId))
        .limit(1)
        .then(async ([row]) => {
            if (!row) {
                logger.warn('[AUTH] Operator token rejected — no matching account', {
                    claimedUserId: decoded.userId,
                });
                return res.status(403).json({ success: false, message: 'Operator access required' });
            }

            // Partner Hub: a team member (or a self-applied ISP owner) has no
            // ftth_operators row of their own — their business does. Resolve the
            // operator through partner_users → business partner.
            if (!row.operatorId) {
                const viaHub = await operatorViaPartnerMembership(row.adminId);
                if (viaHub) Object.assign(row, viaHub);
            }

            if (row.deletedAt) {
                return res.status(403).json({ success: false, message: 'This account has been removed.' });
            }

            // Row wins over claim, same as the admin middleware. Scope is the
            // authority once a role row exists; the slug is the fallback for an
            // install part-way through the migration.
            const scope = PARTNER_SCOPED_SLUGS.includes(row.role) ? 'operator' : (row.roleScope ?? 'staff');
            if (scope !== 'operator') {
                logger.warn('[AUTH] Operator token rejected — role is not operator-scoped', {
                    adminId: row.adminId, role: row.role,
                });
                return res.status(403).json({ success: false, message: 'Operator access required' });
            }

            // An operator login with no profile is a broken account, not a
            // half-privileged one. Refuse rather than guess a tenant — a handler
            // that fell through with operatorId undefined would scope its query
            // to nothing, or worse, to everything.
            if (!row.operatorId) {
                logger.error('[AUTH] Operator login has no ftth_operators profile', {
                    adminId: row.adminId, username: row.username,
                });
                return res.status(403).json({
                    success: false,
                    message: 'This operator account is not fully set up. Please contact UniteFix support.',
                });
            }

            // Suspension is ONE condition with two columns behind it: pausing an
            // operator flips ftth_operators.status AND admin_users.is_active
            // together (see PATCH /api/admin/ftth/operators/:id/status). Checking
            // them separately meant whichever ran first won the message — the
            // is_active branch fired for a paused operator and answered with the
            // generic "deactivated" text and no code, so the portal could not
            // tell "you are paused" from "your session died" and would have shown
            // a login screen, i.e. told them their password was wrong.
            //
            // Covers pending_approval, paused and disabled, and takes effect on
            // the operator's very next request rather than at token expiry.
            if (row.operatorStatus !== 'active' || !row.isActive) {
                return res.status(403).json({
                    success: false,
                    code: 'OPERATOR_NOT_ACTIVE',
                    message: row.operatorStatus === 'pending_approval'
                        ? 'Your application is still under review.'
                        : 'This operator account is currently suspended. Please contact UniteFix.',
                });
            }

            (req as any).operator = {
                adminUserId: row.adminId,
                operatorId: row.operatorId,
                companyName: row.companyName ?? '',
                username: row.username ?? decoded.username,
            };

            next();
        })
        .catch((err: any) => {
            logger.error('[AUTH] Operator authentication lookup failed', { error: err?.message });
            return res.status(500).json({ success: false, message: 'Operator authentication lookup failed' });
        });
}

/**
 * A BUSINESS PARTNER — a company that does commerce with UniteFix — through
 * either of its two doors:
 *
 *   - the web portal: an admin_users JWT with role 'operator' (today's ISP login)
 *   - the mobile app: a users JWT with role 'business_partner'
 *
 * Resolves the business_partners row, requires it to be active, and attaches
 * `req.businessPartner = { id, partnerCode, displayName, status, verticals[], ... }`.
 *
 * Deliberately INDEPENDENT of authenticateOperator. That middleware guards
 * every FTTH route and has a hard-won set of refusals (no profile, paused,
 * pending) that FTTH depends on; wrapping or rewriting it for a new feature
 * would put live recharge traffic behind untested code. New /api/b2b routes
 * use this; FTTH routes keep what they have. The two can converge later.
 *
 * "partner" elsewhere in this file means a TECHNICIAN. Not this.
 */
export function authenticateBusinessPartner(req: Request, res: Response, next: NextFunction) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) {
        return res.status(401).json({ success: false, message: 'Business partner access token required' });
    }

    let decoded: any;
    try {
        decoded = jwt.verify(token, JWT_SECRET) as any;
    } catch (error: any) {
        if (error?.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: 'Session expired. Please sign in again.', code: 'SESSION_EXPIRED' });
        }
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }

    const viaPortal = decoded.role === 'operator' || decoded.role === 'partner';
    const viaMobile = decoded.role === 'business_partner';
    if (!viaPortal && !viaMobile) {
        return res.status(403).json({ success: false, message: 'Business partner access required' });
    }
    // The app door only: portal logins are 8-hour dashboard tokens by design.
    if (viaMobile && overlongAppToken(decoded)) {
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }

    import('../services/business-partner.service')
        .then(async ({ BusinessPartnerService }) => {
            // Portal door: resolve through Hub team membership, so every team
            // member acts for the business (not only the owner login).
            const bp = viaPortal
                ? (await (await import('../services/partner-hub.service')).PartnerHubService.resolve(decoded.userId))?.bp
                    ?? await BusinessPartnerService.byAdminUserId(decoded.userId)
                : await BusinessPartnerService.byUserId(decoded.userId);

            if (!bp) {
                logger.warn('[AUTH] Business partner token has no business_partners row', {
                    door: viaPortal ? 'portal' : 'mobile', claimedUserId: decoded.userId,
                });
                return res.status(403).json({
                    success: false,
                    message: 'This account is not linked to a business partner. Please contact UniteFix support.',
                });
            }

            // The portal door must still be a live login. Only the operator
            // middleware (FTTH routes) checked this, so an owner login staff had
            // switched off or removed kept placing B2B orders here until its
            // 8-hour token ran out.
            if (viaPortal) {
                const [login] = await db.select({ isActive: adminUsers.isActive, deletedAt: adminUsers.deletedAt, mfaEnabledAt: adminUsers.mfaEnabledAt }).from(adminUsers)
                    .where(eq(adminUsers.id, decoded.userId)).limit(1);
                if (!login || login.isActive === false || login.deletedAt) {
                    return res.status(403).json({ success: false, code: 'LOGIN_DISABLED', message: 'This login has been switched off. Contact UniteFix.' });
                }
                // Same rule as the Hub: two-step required and not set up → set it up first.
                const { hubNeedsTwoStep } = await import('../services/mfa.service');
                if (await hubNeedsTwoStep(decoded.userId, !!login.mfaEnabledAt)) {
                    return res.status(403).json({ success: false, code: 'MFA_SETUP_REQUIRED', message: 'Two-step login is now required for your Partner Hub login. Set it up to continue: it takes 2 minutes.' });
                }
            }
            // The mobile door must also still be a live user.
            if (viaMobile) {
                const [u] = await db.select({ isActive: users.isActive }).from(users)
                    .where(eq(users.id, decoded.userId)).limit(1);
                if (!u || u.isActive === false) {
                    return res.status(403).json({ success: false, message: 'This account has been deactivated.' });
                }
            }

            if (bp.status !== 'active') {
                return res.status(403).json({
                    success: false,
                    code: 'BUSINESS_PARTNER_NOT_ACTIVE',
                    message: bp.status === 'pending_approval'
                        ? 'Your application is still under review.'
                        : 'This business partner account is currently suspended. Please contact UniteFix.',
                });
            }

            (req as any).businessPartner = await BusinessPartnerService.context(bp);
            next();
        })
        .catch((err: any) => {
            logger.error('[AUTH] Business partner authentication lookup failed', { error: err?.message });
            return res.status(500).json({ success: false, message: 'Authentication lookup failed' });
        });
}

/**
 * Dual authentication middleware accepting EITHER an active FTTH operator token OR a staff admin token.
 */
export function authenticateOperatorOrAdmin(req: Request, res: Response, next: NextFunction) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        return res.status(401).json({
            success: false,
            message: 'Authentication token required',
        });
    }

    let decoded: any;
    try {
        decoded = jwt.verify(token, JWT_SECRET) as any;
    } catch (error: any) {
        if (error?.name === 'TokenExpiredError') {
            return res.status(401).json({
                success: false,
                message: 'Session expired. Please sign in again.',
                code: 'SESSION_EXPIRED',
            });
        }
        return res.status(401).json({ success: false, message: 'Invalid or expired token' });
    }

    if (decoded.role === 'operator') {
        return authenticateOperator(req, res, next);
    } else {
        return authenticateAdmin(req, res, next);
    }
}


/**
 * Refuse anything that needs an address until the account actually has one.
 *
 * WHY THIS EXISTS
 * Onboarding collects the address and pin code, but that was enforced ONLY by
 * the mobile navigator: the server reported `pendingOnboardingSteps` in the
 * auth response and then trusted the client to honour it. A rule the client
 * enforces is not a rule — anyone on an app build from before the onboarding
 * stack existed, or any client that ignores the field, signed up and went
 * straight past it. That is why accounts with no address exist.
 *
 * Deliberately applied ONLY to endpoints where acting without an address is
 * meaningless — placing a booking, placing an order. It must never cover auth,
 * profile read/update or config, or the user would be locked out of the very
 * screens that fix the problem.
 *
 * Answers with a specific code so the app can send them to the right screen
 * rather than showing a generic failure.
 */
export async function requireCompleteProfile(req: Request, res: Response, next: NextFunction) {
    const userId = (req as any).user?.userId ?? (req as any).partner?.userId;
    if (!userId) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    try {
        const [row] = await db
            .select({ homeAddress: users.homeAddress, pinCode: users.pinCode })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);

        const missingAddress = !row?.homeAddress || !String(row.homeAddress).trim();
        const missingPinCode = !row?.pinCode || !String(row.pinCode).trim();

        if (missingAddress || missingPinCode) {
            // A service expert's address is their BASE LOCATION - where they
            // work from - so it is named that way for them, matching the app.
            const isExpert = ((req as any).user?.role ?? (req as any).partner?.role) === 'serviceman';
            const missing = [
                missingAddress ? (isExpert ? 'address (base location)' : 'address') : null,
                missingPinCode ? 'pin code' : null,
            ].filter(Boolean).join(' and ');

            logger.info('[PROFILE_GATE] Blocked request from an incomplete profile', {
                userId, path: req.path, missingAddress, missingPinCode,
            });

            // 422, not 403. The mobile client treats a 403 as "the access token
            // may have expired" and fires a token refresh before retrying — which
            // would rotate a refresh token on every blocked booking, for a
            // condition that has nothing to do with authentication. 422 says
            // "you are who you say you are, but the account is not in a state
            // that allows this", which is exactly the situation.
            return res.status(422).json({
                success: false,
                code: 'PROFILE_INCOMPLETE',
                message: `Please add your ${missing} to your profile before continuing.`,
                missing: { address: missingAddress, pinCode: missingPinCode },
            });
        }

        return next();
    } catch (error: any) {
        logger.error('[PROFILE_GATE] Lookup failed', { userId, error: error.message });
        // Fail CLOSED here, unlike most guards: letting a booking through on a
        // database hiccup is what produced the unaddressed accounts to begin with.
        return res.status(503).json({
            success: false,
            message: 'Could not verify your profile just now. Please try again.',
        });
    }
}

/**
 * Restrict a route to super_admins. Must run AFTER authenticateAdmin, which is
 * what populates `req.admin` with the role read from the database.
 *
 * Gates the capabilities that can destroy data or expose everything: the raw SQL
 * console, the audit trail, and permanent account deletion.
 */
export function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
    const admin = (req as any).admin as { userId: number; role: string; username?: string } | undefined;

    if (!admin) {
        return res.status(401).json({ success: false, message: 'Admin authentication required' });
    }

    // Kept for the few actions that are structurally super-admin rather than
    // capability-gated — chiefly anything that could hand out privilege. Most
    // routes now use requireCapability instead, so a custom role can be given
    // exactly what it needs.
    if (admin.role !== SYSTEM_ROLES.SUPER_ADMIN) {
        logger.warn('[AUTH] super_admin route refused', {
            adminId: admin.userId,
            role: admin.role,
            path: req.originalUrl,
        });
        return res.status(403).json({
            success: false,
            message: 'This action requires a super_admin account.',
        });
    }

    next();
}

/**
 * Mobile client authentication middleware
 * @deprecated authenticateToken now enforces role='user' — use that instead.
 * Kept here only so any lingering imports don't cause compile errors.
 */
export function authenticateMobile(req: Request, res: Response, next: NextFunction) {
    return authenticateToken(req, res, next);
}

/**
 * General purpose customer auth middleware.
 * Accepts ONLY role='user' tokens.
 * Returns 403 if token belongs to a serviceman, admin, or super_admin.
 * Returns 403 if the user account has been deactivated.
 */
export function authenticateToken(req: Request, res: Response, next: NextFunction) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        return res.status(401).json({ success: false, message: 'Access token required' });
    }

    let decoded: any;
    try {
        decoded = jwt.verify(token, JWT_SECRET) as any;
    } catch (error) {
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }

    // Enforce customer-only: block serviceman and admin tokens from customer routes
    if (decoded.role !== 'user') {
        return res.status(403).json({
            success: false,
            message: 'This endpoint is restricted to customer accounts',
        });
    }
    if (overlongAppToken(decoded)) {
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }

    // Live DB check: verify account is still active
    db.select({ isActive: users.isActive, deletedAt: users.deletedAt })
        .from(users)
        .where(eq(users.id, decoded.userId))
        .limit(1)
        .then(([user]) => {
            if (!user || !user.isActive || user.deletedAt) {
                return res.status(403).json({
                    success: false,
                    message: 'Account is deactivated. Please contact support.',
                });
            }
            (req as any).user = {
                userId: decoded.userId,
                role: decoded.role,
            };
            next();
        })
        .catch(() => {
            return res.status(500).json({ success: false, message: 'Authentication check failed' });
        });
}

/**
 * Multi-role auth middleware — accepts BOTH customer ('user') and partner ('serviceman') tokens.
 * Use for shared endpoints accessed by both roles (e.g., billing preview).
 * Sets req.user with { userId, role } regardless of role.
 */
export function authenticateAny(req: Request, res: Response, next: NextFunction) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        return res.status(401).json({ success: false, message: 'Access token required' });
    }

    let decoded: any;
    try {
        decoded = jwt.verify(token, JWT_SECRET) as any;
    } catch (error) {
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }

    // Accept every mobile role — customer, technician, business partner —
    // and block admin tokens. Shared endpoints (push registration, uploads,
    // notifications) are for anyone signed into the app.
    if (decoded.role !== 'user' && decoded.role !== 'serviceman' && decoded.role !== 'business_partner') {
        return res.status(403).json({
            success: false,
            message: 'This endpoint requires a customer or partner account',
        });
    }
    if (overlongAppToken(decoded)) {
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }

    // A closed (deleted) account is signed out on its very next request, here as
    // on the customer routes — its token may otherwise live for weeks. Only
    // deletion is checked: an expert awaiting verification is inactive but
    // still needs these shared endpoints (uploads, push registration).
    db.select({ deletedAt: users.deletedAt })
        .from(users)
        .where(eq(users.id, decoded.userId))
        .limit(1)
        .then(([row]) => {
            if (row?.deletedAt) {
                return res.status(403).json({ success: false, message: 'This account has been closed.' });
            }
            (req as any).user = {
                userId: decoded.userId,
                role: decoded.role,
            };
            next();
        })
        .catch(next);
}


/**
 * The FTTH operator a Hub login acts for, when the login itself is not the
 * operator's owner account: an active partner_users membership whose
 * business partner is linked to an ftth_operators row.
 */
async function operatorViaPartnerMembership(adminUserId: number): Promise<{ operatorId: number; companyName: string; operatorStatus: string } | null> {
    const { partnerUsers } = await import('@shared/schema');
    const [m] = await db.select({ bpId: partnerUsers.businessPartnerId, status: partnerUsers.status })
        .from(partnerUsers).where(eq(partnerUsers.adminUserId, adminUserId)).limit(1);
    if (!m || m.status !== 'active') return null;
    const [op] = await db.select({ id: ftthOperators.id, companyName: ftthOperators.companyName, status: ftthOperators.status })
        .from(ftthOperators).where(eq(ftthOperators.businessPartnerId, m.bpId)).limit(1);
    return op ? { operatorId: op.id, companyName: op.companyName, operatorStatus: op.status } : null;
}
