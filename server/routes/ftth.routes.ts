/**
 * FTTH — Phase 0: operator onboarding and identity.
 *
 * An ISP applies through a public form, a super_admin approves, and approval is
 * what mints the `admin_users` login. Nobody edits the database by hand to add
 * an operator, which is the whole point — at fifteen operators, manual account
 * creation is the bottleneck.
 *
 * TENANCY RULE, enforced in every operator handler below:
 *   the ONLY operator id a handler may trust is `req.operator.operatorId`,
 *   which `authenticateOperator` resolved from the token's account row.
 *   An `operatorId` arriving in a body or query string is ignored, always.
 *   This is what stops operator A reading operator B's customers.
 *
 * Phases 1-4 (plans, coverage editing, leads, connections, recharges) extend
 * this file — see FTTH_IMPLEMENTATION_PLAN.md.
 */

import type { Express, Request, Response, NextFunction } from "express";
import bcrypt from "bcrypt";
import crypto from "crypto";
import { z } from "zod";
import { eq, and, or, desc, asc, inArray, notInArray, sql, isNull, lte, gte, ne } from "drizzle-orm";
import { db } from "../db";
import {
    ftthOperators,
    ftthOperatorPincodes,
    ftthPlans,
    ftthPlanAddons,
    ftthAddonCatalog,
    ftthConnections,
    ftthIdRequests,
    ftthLeads,
    ftthRecharges,
    ftthOperatorLedger,
    serviceablePincodes,
    businessPartners,
    adminUsers,
    users,
} from "@shared/schema";
import {
    authenticateAdmin,
    authenticateOperator,
    authenticateOperatorOrAdmin,
    authenticateToken,
    requireSuperAdmin,
} from "../middleware/auth.middleware";
import { validateBody } from "../middleware/validate";
import { withTransaction } from "../lib/transaction";
import { recordAudit } from "../lib/audit";
import { FtthPhoneService, PhoneChangeError } from "../services/ftth-phones.service";
import { nowFilledMs } from "../lib/db-time";
import { operatorApplyLimiter, mobileLimiter } from "../middleware/rate-limit";
import { FtthService, paiseToRupees, resolveAddon, AddonSelectionError } from "../services/ftth.service";
import { configService } from "../services/config.service";
import { NotificationService } from "../services/notification.service";
import logger from "../lib/logger";
import { durationKey, durationLabel, monthsForDays, approxDays, MAX_PLAN_DAYS, daysLeftIst } from "@shared/ftth-duration";

/**
 * Public application form.
 *
 * Note what is NOT here: status, adminUserId, leadFeePaise, convenienceFeePaise.
 * An applicant must not be able to approve themselves or set their own
 * commercial terms by posting extra fields, and a `.strict()` object would only
 * error on them — leaving them out of the schema drops them silently, which is
 * the behaviour we want on a public endpoint.
 */
const applySchema = z.object({
    companyName: z.string().trim().min(2).max(120),
    legalName: z.string().trim().max(160).optional(),
    gstin: z.string().trim().regex(/^[0-9A-Z]{15}$/, "GSTIN must be 15 characters").optional(),
    contactName: z.string().trim().min(2).max(120).optional(),
    contactEmail: z.string().trim().email().max(160),
    contactPhone: z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a 10-digit Indian mobile number"),
    // Coverage is collected up front so an approved operator is immediately
    // discoverable. Editable later from the operator portal (Phase 1).
    pincodes: z.array(z.string().trim().regex(/^\d{6}$/)).min(1).max(200),
});

const approveSchema = z.object({
    username: z.string().trim().min(3).max(60).regex(/^[a-zA-Z0-9._-]+$/,
        "Username may contain letters, numbers, dot, underscore and hyphen only"),
    // Optional: a generated password is returned once if this is omitted.
    password: z.string().min(8).max(128).optional(),
    leadFeePaise: z.number().int().min(0).max(10_000_00).optional(),
    convenienceFeePaise: z.number().int().min(0).max(1_000_00).optional(),
});

const rejectSchema = z.object({
    reason: z.string().trim().min(3).max(500),
});

const statusSchema = z.object({
    status: z.enum(['active', 'paused', 'disabled']),
    reason: z.string().trim().max(500).optional(),
});

// --- plans ------------------------------------------------------------------
//
// speedMbps and durationMonths are FREE INTEGERS. There is deliberately no
// enum, no allowed-values list, and no ladder anywhere in this file: operator A
// sells 30/50/100 and operator B sells 40/60/200, and onboarding a third with
// 25/75 must not need a deploy. Prices arrive in RUPEES from the UI and are
// converted to paise here, once.
// A plan is sold in months OR in days: send durationDays for a days plan (it
// ends 11:59 PM IST on the last day), durationMonths otherwise.
const planFields = z.object({
    name: z.string().trim().min(2).max(120),
    speedMbps: z.number().int().min(1).max(10_000),
    durationMonths: z.number().int().min(1).max(60).optional(),
    durationDays: z.number().int().min(1).max(MAX_PLAN_DAYS).nullable().optional(),
    priceRupees: z.number().min(0).max(1_000_000),
    discountRupees: z.number().min(0).max(1_000_000).optional().default(0),
    dataLimitGb: z.number().int().min(0).max(1_000_000).nullable().optional(),
    benefits: z.array(z.string().trim().max(80)).max(12).optional(),
    isRecommended: z.boolean().optional(),
    badgeText: z.string().trim().max(80).nullable().optional(),
    sortOrder: z.number().int().min(0).max(9999).optional(),
    isActive: z.boolean().optional(),
});
const planSchema = planFields.refine(p => !!p.durationDays || !!p.durationMonths, {
    message: 'Give the plan a duration: months or days', path: ['durationMonths'],
});

/** The two duration columns for a plan body: days wins when both are sent. */
function planDuration(b: { durationMonths?: number; durationDays?: number | null }) {
    return b.durationDays
        ? { durationMonths: monthsForDays(b.durationDays), durationDays: b.durationDays }
        : { durationMonths: b.durationMonths!, durationDays: null };
}

const planBulkSchema = z.object({
    plans: z.array(planSchema).min(1).max(200),
});

const ADDON_KINDS = ['telephone', 'ott', 'iptv', 'static_ip', 'installation', 'other'] as const;

const catalogItemSchema = z.object({
    name: z.string().trim().min(2).max(80),
    kind: z.enum(ADDON_KINDS).optional().default('other'),
    description: z.string().trim().max(200).nullable().optional(),
    pricingBasis: z.enum(['flat', 'per_month']).optional().default('flat'),
    defaultPriceRupees: z.number().min(0).max(1_000_000),
    defaultOptional: z.boolean().optional().default(true),
    exclusiveGroup: z.string().trim().max(40).nullable().optional(),
    sortOrder: z.number().int().min(0).max(9999).optional(),
    isActive: z.boolean().optional(),
});
const attachSchema = z.object({
    planIds: z.array(z.number().int().positive()).max(200).optional(),
    speedMbps: z.number().int().positive().optional(),
    all: z.boolean().optional(),
    isOptional: z.boolean().optional(),
});
/** Attach a catalogue item to one plan, with an optional per-plan override. */
const linkSchema = z.object({
    catalogId: z.number().int().positive(),
    priceOverrideRupees: z.number().min(0).max(1_000_000).nullable().optional(),
    isOptional: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(9999).optional(),
});
const linkPatchSchema = z.object({
    priceOverrideRupees: z.number().min(0).max(1_000_000).nullable().optional(),
    isOptional: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(9999).optional(),
    isActive: z.boolean().optional(),
});

const addonSchema = z.object({
    label: z.string().trim().min(2).max(80),
    kind: z.enum(ADDON_KINDS).optional().default('other'),
    // Rupees at the boundary, paise inside — same convention as planSchema.
    amountRupees: z.number().min(0).max(1_000_000),
    isOptional: z.boolean().optional().default(false),
    description: z.string().trim().max(200).nullable().optional(),
    sortOrder: z.number().int().min(0).max(9999).optional(),
    isActive: z.boolean().optional(),
});

const coverageSchema = z.object({
    pincodes: z.array(z.string().trim().regex(/^\d{6}$/)).max(500),
});

// --- customer-facing --------------------------------------------------------
const leadSchema = z.object({
    operatorId: z.number().int().positive(),
    name: z.string().trim().min(2).max(120),
    phone: z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a 10-digit Indian mobile number"),
    address: z.string().trim().min(5).max(500),
    pincode: z.string().trim().regex(/^\d{6}$/),
    notes: z.string().trim().max(500).optional(),
});

const idRequestSchema = z.object({
    operatorId: z.number().int().positive(),
    claimedName: z.string().trim().min(2).max(120),
    claimedPhone: z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a 10-digit Indian mobile number"),
    claimedAddress: z.string().trim().max(500).optional(),
    claimedIspId: z.string().trim().max(80).optional(),
});

const customerLookupSchema = z.object({
    operatorId: z.number().int().positive(),
    query: z.string().trim().min(1).max(120),
});

const bulkImportCustomersSchema = z.object({
    operatorId: z.number().int().positive().optional(),
    mappings: z.object({
        ispConnectionId: z.string().min(1),
        customerName: z.string().min(1),
        customerPhone: z.string().min(1),
        customerEmail: z.string().optional().nullable(),
        installationAddress: z.string().optional().nullable(),
        validTill: z.string().optional().nullable(),
    }),
    rows: z.array(z.record(z.string(), z.any())).min(1).max(10000),
});

/** One customer, typed in by the operator. Mirrors a bulk-import row. */
const connectionUpsertSchema = z.object({
    ispConnectionId: z.string().trim().min(1).max(80),
    customerName: z.string().trim().min(1).max(120),
    customerPhone: z.string().trim().max(20).optional().nullable(),
    customerEmail: z.string().trim().email().max(120).optional().nullable().or(z.literal('')),
    installationAddress: z.string().trim().max(500).optional().nullable(),
    validTill: z.string().optional().nullable(),
    currentPlanId: z.number().int().positive().optional().nullable(),
});

const initiateSchema = z.object({
    connectionId: z.number().int().positive(),
    planId: z.number().int().positive(),
    // Which OPTIONAL add-ons were opted into. Ids only — every amount is priced
    // server-side from the plan's own add-on rows, so this can name a choice but
    // never a price.
    addonIds: z.array(z.number().int().positive()).max(20).optional().default([]),
});

const verifySchema = z.union([
    z.object({ cf_order_id: z.string().regex(/^app_[a-z]+_[a-z0-9]+$/) }),
    z.object({
        razorpay_order_id: z.string().trim().min(4),
        razorpay_payment_id: z.string().trim().min(4),
        razorpay_signature: z.string().trim().min(4),
    }),
]);

const assignIdSchema = z.object({
    ispConnectionId: z.string().trim().min(1).max(80),
});

const rejectIdSchema = z.object({
    reason: z.string().trim().min(3).max(500),
});

const leadStatusSchema = z.object({
    status: z.enum(['new', 'contacted', 'closed']),
    notes: z.string().trim().max(500).optional(),
});

const convertLeadSchema = z.object({
    ispConnectionId: z.string().trim().max(80).optional(),
});

const connectionStatusSchema = z.object({
    action: z.enum(['suspend', 'reactivate', 'reopen']),
    reason: z.string().trim().max(500).optional(),
});

const settlementSchema = z.object({
    amountRupees: z.number().positive().max(10_000_000),
    reference: z.string().trim().min(2).max(120),
    note: z.string().trim().max(500).optional(),
});

// --- staff oversight --------------------------------------------------------
//
// Commercial terms are editable AFTER approval, not frozen at it. Terms get
// renegotiated, and "create a second operator row" is not an acceptable answer
// to "we agreed a lower lead fee in March".
const operatorEditSchema = z.object({
    companyName: z.string().trim().min(2).max(120).optional(),
    legalName: z.string().trim().max(160).nullable().optional(),
    gstin: z.string().trim().regex(/^[0-9A-Z]{15}$/, "GSTIN must be 15 characters").nullable().optional(),
    contactName: z.string().trim().max(120).nullable().optional(),
    contactEmail: z.string().trim().email().max(160).optional(),
    contactPhone: z.string().trim().regex(/^[6-9]\d{9}$/).optional(),
    logoUrl: z.string().trim().url().max(500).nullable().optional(),
    brandColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    // null explicitly means "fall back to the platform default", which is a
    // different intent from "leave unchanged" (omitting the field).
    leadFeeRupees: z.number().min(0).max(100_000).nullable().optional(),
    convenienceFeeRupees: z.number().min(0).max(10_000).nullable().optional(),
});

const resetPasswordSchema = z.object({
    password: z.string().min(8).max(128).optional(),
});

const rupeesToPaise = (rupees: number) => Math.round(rupees * 100);

/** Rupee view of a paise column, for a dashboard that should never show paise. */
const toRupees = (paise: number | null | undefined) =>
    paise === null || paise === undefined ? null : paise / 100;

export function registerFtthRoutes(app: Express) {

    // ==================== PUBLIC: APPLY ====================

    /**
     * POST /api/ftth/operators/apply
     *
     * Creates a `pending_approval` operator with NO login.
     *
     * Rate-limited on its OWN bucket, not `authLimiter`. express-rate-limit
     * counts per limiter instance, so sharing the auth limiter would let a
     * handful of applications from one office IP consume the five-per-15-minutes
     * budget that /api/admin/auth/login uses — an ISP filling in a form would
     * lock staff out of the dashboard.
     */
    app.post(
        "/api/ftth/operators/apply",
        operatorApplyLimiter,
        validateBody(applySchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const body = req.body as z.infer<typeof applySchema>;
                const pincodes = Array.from(new Set(body.pincodes));

                // Only pincodes UniteFix already serves. An operator covering an
                // area we do not operate in has nobody to sell to, and accepting
                // free-text pincodes would quietly poison the serviceability join.
                const known = await db
                    .select({ pincode: serviceablePincodes.pincode })
                    .from(serviceablePincodes)
                    .where(inArray(serviceablePincodes.pincode, pincodes));

                const knownSet = new Set(known.map(k => k.pincode));
                const unknown = pincodes.filter(p => !knownSet.has(p));
                if (unknown.length > 0) {
                    return res.status(400).json({
                        success: false,
                        message: `UniteFix does not currently operate in: ${unknown.join(', ')}`,
                        unserviceablePincodes: unknown,
                    });
                }

                // One live application or account per company+phone. Without this
                // an impatient applicant who submits three times becomes three
                // rows a super_admin has to reconcile by hand.
                const [existing] = await db
                    .select({ id: ftthOperators.id, status: ftthOperators.status })
                    .from(ftthOperators)
                    .where(and(
                        eq(ftthOperators.contactPhone, body.contactPhone),
                        inArray(ftthOperators.status, ['pending_approval', 'active', 'paused']),
                    ))
                    .limit(1);

                if (existing) {
                    return res.status(409).json({
                        success: false,
                        message: existing.status === 'pending_approval'
                            ? 'An application from this number is already under review.'
                            : 'An operator account already exists for this number.',
                    });
                }

                const operator = await withTransaction(async (tx) => {
                    const [row] = await tx.insert(ftthOperators).values({
                        companyName: body.companyName,
                        legalName: body.legalName ?? null,
                        gstin: body.gstin ?? null,
                        contactName: body.contactName ?? null,
                        contactEmail: body.contactEmail,
                        contactPhone: body.contactPhone,
                        status: 'pending_approval',
                    }).returning();

                    await tx.insert(ftthOperatorPincodes).values(
                        pincodes.map(pincode => ({ operatorId: row.id, pincode })),
                    );

                    return row;
                });

                await recordAudit({
                    entityType: 'ftth_operator',
                    entityId: operator.id,
                    action: 'ftth_operator_applied',
                    toState: 'pending_approval',
                    changedBy: null, // public form — nobody is signed in
                    metadata: { companyName: operator.companyName, pincodes },
                });

                logger.info('[FTTH] Operator application received', {
                    operatorId: operator.id, companyName: operator.companyName,
                });

                // Deliberately thin: the response confirms receipt and nothing
                // about internal state.
                res.status(201).json({
                    success: true,
                    message: 'Application received. UniteFix will be in touch after review.',
                    data: { applicationId: operator.id },
                });
            } catch (error) {
                next(error);
            }
        },
    );

    // ==================== SUPER_ADMIN: REVIEW ====================

    /**
     * GET /api/admin/ftth/operators?status=pending_approval
     * Staff-side list of applications and live operators.
     */
    app.get(
        "/api/admin/ftth/operators",
        authenticateAdmin,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const status = typeof req.query.status === 'string' ? req.query.status : undefined;
                const allowed = ['pending_approval', 'active', 'paused', 'disabled'] as const;
                const filter = allowed.includes(status as any) ? (status as typeof allowed[number]) : undefined;

                const rows = await db
                    .select({
                        id: ftthOperators.id,
                        companyName: ftthOperators.companyName,
                        legalName: ftthOperators.legalName,
                        gstin: ftthOperators.gstin,
                        contactName: ftthOperators.contactName,
                        contactEmail: ftthOperators.contactEmail,
                        contactPhone: ftthOperators.contactPhone,
                        status: ftthOperators.status,
                        leadFeePaise: ftthOperators.leadFeePaise,
                        convenienceFeePaise: ftthOperators.convenienceFeePaise,
                        adminUserId: ftthOperators.adminUserId,
                        username: adminUsers.username,
                        loginActive: adminUsers.isActive,
                        approvedAt: ftthOperators.approvedAt,
                        rejectionReason: ftthOperators.rejectionReason,
                        createdAt: ftthOperators.createdAt,
                        pincodeCount: sql<number>`(
                            SELECT COUNT(*)::int FROM ${ftthOperatorPincodes}
                            WHERE ${ftthOperatorPincodes.operatorId} = ${ftthOperators.id}
                        )`,
                    })
                    .from(ftthOperators)
                    .leftJoin(adminUsers, eq(adminUsers.id, ftthOperators.adminUserId))
                    .where(filter ? eq(ftthOperators.status, filter) : undefined)
                    .orderBy(desc(ftthOperators.createdAt));

                res.json({
                    success: true,
                    data: rows.map(r => ({
                        ...r,
                        leadFee: toRupees(r.leadFeePaise),
                        convenienceFee: toRupees(r.convenienceFeePaise),
                    })),
                });
            } catch (error) {
                next(error);
            }
        },
    );

    /**
     * GET /api/admin/ftth/operators/:id — full detail, including coverage.
     */
    app.get(
        "/api/admin/ftth/operators/:id",
        authenticateAdmin,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                if (!Number.isInteger(id)) {
                    return res.status(400).json({ success: false, message: 'Invalid operator id' });
                }

                const [operator] = await db.select().from(ftthOperators)
                    .where(eq(ftthOperators.id, id)).limit(1);

                if (!operator) {
                    return res.status(404).json({ success: false, message: 'Operator not found' });
                }

                const pincodes = await db
                    .select({ pincode: ftthOperatorPincodes.pincode, isActive: ftthOperatorPincodes.isActive })
                    .from(ftthOperatorPincodes)
                    .where(eq(ftthOperatorPincodes.operatorId, id));

                res.json({
                    success: true,
                    data: {
                        ...operator,
                        leadFee: toRupees(operator.leadFeePaise),
                        convenienceFee: toRupees(operator.convenienceFeePaise),
                        pincodes,
                    },
                });
            } catch (error) {
                next(error);
            }
        },
    );

    /**
     * POST /api/admin/ftth/operators/:id/approve
     *
     * super_admin ONLY — this mints a dashboard login, which is exactly the
     * class of action `requireSuperAdmin` exists to gate.
     *
     * Creates the `admin_users` row with role 'operator' and links it, in one
     * transaction. A half-applied approval (login created, operator not linked)
     * would produce an account that can sign in but resolves to no tenant, which
     * `authenticateOperator` refuses — recoverable, but confusing at 2am.
     */
    app.post(
        "/api/admin/ftth/operators/:id/approve",
        authenticateAdmin,
        requireSuperAdmin,
        validateBody(approveSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                if (!Number.isInteger(id)) {
                    return res.status(400).json({ success: false, message: 'Invalid operator id' });
                }

                const actor = (req as any).admin as { userId: number; username: string };
                const body = req.body as z.infer<typeof approveSchema>;

                const [operator] = await db.select().from(ftthOperators)
                    .where(eq(ftthOperators.id, id)).limit(1);

                if (!operator) {
                    return res.status(404).json({ success: false, message: 'Operator not found' });
                }
                if (operator.adminUserId) {
                    return res.status(409).json({
                        success: false,
                        message: 'This operator already has a login. Use the status controls instead.',
                    });
                }
                if (operator.status !== 'pending_approval') {
                    return res.status(409).json({
                        success: false,
                        message: `Only a pending application can be approved (this one is ${operator.status}).`,
                    });
                }

                // Username and email are unique across ALL admin accounts, staff
                // included, so collisions are checked before we start writing.
                const [clashUser] = await db.select({ id: adminUsers.id })
                    .from(adminUsers).where(eq(adminUsers.username, body.username)).limit(1);
                if (clashUser) {
                    return res.status(409).json({ success: false, message: 'That username is already taken.' });
                }
                const [clashEmail] = await db.select({ id: adminUsers.id })
                    .from(adminUsers).where(eq(adminUsers.email, operator.contactEmail)).limit(1);
                if (clashEmail) {
                    return res.status(409).json({
                        success: false,
                        message: 'An admin account already uses this operator\'s email address.',
                    });
                }

                // A generated password is shown to the approving super_admin ONCE
                // and never stored in plaintext. base64url of 12 random bytes —
                // readable enough to relay over a phone call.
                const generated = body.password
                    ? null
                    : crypto.randomBytes(12).toString('base64url');
                const plainPassword = body.password ?? generated!;
                const hashed = await bcrypt.hash(plainPassword, 10);

                const updated = await withTransaction(async (tx) => {
                    const [login] = await tx.insert(adminUsers).values({
                        username: body.username,
                        email: operator.contactEmail,
                        password: hashed,
                        role: 'operator',
                        isActive: true,
                    }).returning();

                    const [row] = await tx.update(ftthOperators)
                        .set({
                            adminUserId: login.id,
                            status: 'active',
                            leadFeePaise: body.leadFeePaise ?? operator.leadFeePaise,
                            convenienceFeePaise: body.convenienceFeePaise ?? operator.convenienceFeePaise,
                            approvedByAdminId: actor.userId,
                            approvedAt: new Date(),
                            rejectionReason: null,
                            updatedAt: new Date(),
                        })
                        .where(eq(ftthOperators.id, id))
                        .returning();

                    return row;
                });

                await recordAudit({
                    entityType: 'ftth_operator',
                    entityId: id,
                    action: 'ftth_operator_approved',
                    fromState: 'pending_approval',
                    toState: 'active',
                    changedBy: actor.userId,
                    metadata: {
                        companyName: operator.companyName,
                        username: body.username,
                        adminUserId: updated.adminUserId,
                        passwordGenerated: generated !== null,
                    },
                });

                logger.info('[FTTH] Operator approved', {
                    operatorId: id, companyName: operator.companyName, by: actor.username,
                });

                res.json({
                    success: true,
                    message: `${operator.companyName} can now sign in.`,
                    data: {
                        operatorId: id,
                        username: body.username,
                        // Present only when we generated it. Shown once.
                        temporaryPassword: generated,
                    },
                });
            } catch (error) {
                next(error);
            }
        },
    );

    /**
     * POST /api/admin/ftth/operators/:id/reject
     */
    app.post(
        "/api/admin/ftth/operators/:id/reject",
        authenticateAdmin,
        requireSuperAdmin,
        validateBody(rejectSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                if (!Number.isInteger(id)) {
                    return res.status(400).json({ success: false, message: 'Invalid operator id' });
                }

                const actor = (req as any).admin as { userId: number; username: string };
                const { reason } = req.body as z.infer<typeof rejectSchema>;

                const [operator] = await db.select().from(ftthOperators)
                    .where(eq(ftthOperators.id, id)).limit(1);

                if (!operator) {
                    return res.status(404).json({ success: false, message: 'Operator not found' });
                }
                if (operator.status !== 'pending_approval') {
                    return res.status(409).json({
                        success: false,
                        message: 'Only a pending application can be rejected.',
                    });
                }

                await db.update(ftthOperators)
                    .set({ status: 'disabled', rejectionReason: reason, updatedAt: new Date() })
                    .where(eq(ftthOperators.id, id));

                await recordAudit({
                    entityType: 'ftth_operator',
                    entityId: id,
                    action: 'ftth_operator_rejected',
                    fromState: 'pending_approval',
                    toState: 'disabled',
                    changedBy: actor.userId,
                    metadata: { companyName: operator.companyName, reason },
                });

                res.json({ success: true, message: 'Application rejected.' });
            } catch (error) {
                next(error);
            }
        },
    );

    /**
     * PATCH /api/admin/ftth/operators/:id/status  — pause / resume / disable.
     *
     * Operator status and the login's `isActive` flag are set TOGETHER. They are
     * two switches for one thing, and letting them disagree produces the worst
     * kind of bug: an operator who can sign in but whose every request 403s, or
     * one marked disabled who still holds a working session. This endpoint is
     * the single place either is changed — which is also why
     * /api/admin/admins/:id/status refuses to touch operator rows.
     */
    app.patch(
        "/api/admin/ftth/operators/:id/status",
        authenticateAdmin,
        requireSuperAdmin,
        validateBody(statusSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                if (!Number.isInteger(id)) {
                    return res.status(400).json({ success: false, message: 'Invalid operator id' });
                }

                const actor = (req as any).admin as { userId: number; username: string };
                const { status, reason } = req.body as z.infer<typeof statusSchema>;

                const [operator] = await db.select().from(ftthOperators)
                    .where(eq(ftthOperators.id, id)).limit(1);

                if (!operator) {
                    return res.status(404).json({ success: false, message: 'Operator not found' });
                }
                if (operator.status === 'pending_approval') {
                    return res.status(409).json({
                        success: false,
                        message: 'Approve or reject this application first.',
                    });
                }
                if (status === 'active' && !operator.adminUserId) {
                    return res.status(409).json({
                        success: false,
                        message: 'This operator has no login. Approve the application first.',
                    });
                }

                await withTransaction(async (tx) => {
                    await tx.update(ftthOperators)
                        .set({ status, updatedAt: new Date() })
                        .where(eq(ftthOperators.id, id));

                    if (operator.adminUserId) {
                        await tx.update(adminUsers)
                            .set({ isActive: status === 'active', updatedAt: new Date() })
                            .where(eq(adminUsers.id, operator.adminUserId));
                    }
                });

                await recordAudit({
                    entityType: 'ftth_operator',
                    entityId: id,
                    action: 'ftth_operator_status_changed',
                    fromState: operator.status,
                    toState: status,
                    changedBy: actor.userId,
                    metadata: { companyName: operator.companyName, reason: reason ?? null },
                });

                logger.info('[FTTH] Operator status changed', {
                    operatorId: id, from: operator.status, to: status, by: actor.username,
                });

                res.json({ success: true, message: `${operator.companyName} is now ${status}.` });
            } catch (error) {
                next(error);
            }
        },
    );

    // ==================== OPERATOR PORTAL ====================

    /**
     * GET /api/ftth/admin/me
     *
     * The signed-in operator's own profile. Everything is scoped by
     * `req.operator.operatorId` — the id from the token's account row, never
     * from the request.
     */
    app.get(
        "/api/ftth/admin/me",
        authenticateOperator,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId, username } = (req as any).operator;

                const [operator] = await db.select().from(ftthOperators)
                    .where(eq(ftthOperators.id, operatorId)).limit(1);

                if (!operator) {
                    // authenticateOperator resolved it a moment ago, so this means
                    // it was deleted mid-request.
                    return res.status(404).json({ success: false, message: 'Operator profile not found' });
                }

                const pincodes = await db
                    .select({ pincode: ftthOperatorPincodes.pincode })
                    .from(ftthOperatorPincodes)
                    .where(and(
                        eq(ftthOperatorPincodes.operatorId, operatorId),
                        eq(ftthOperatorPincodes.isActive, true),
                    ));

                res.json({
                    success: true,
                    data: {
                        id: operator.id,
                        username,
                        companyName: operator.companyName,
                        legalName: operator.legalName,
                        gstin: operator.gstin,
                        contactName: operator.contactName,
                        contactEmail: operator.contactEmail,
                        contactPhone: operator.contactPhone,
                        logoUrl: operator.logoUrl,
                        brandColor: operator.brandColor,
                        status: operator.status,
                        // Commercial terms are read-only to the operator: they are
                        // negotiated with UniteFix, not self-served.
                        convenienceFee: toRupees(operator.convenienceFeePaise),
                        pincodes: pincodes.map(p => p.pincode),
                    },
                });
            } catch (error) {
                next(error);
            }
        },
    );

    /** GET /api/ftth/admin/plans — this operator's catalogue. */
    app.get("/api/ftth/admin/plans", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const rows = await db.select().from(ftthPlans)
                .where(and(eq(ftthPlans.operatorId, operatorId), isNull(ftthPlans.deletedAt)))
                .orderBy(asc(ftthPlans.speedMbps), asc(ftthPlans.durationMonths), asc(ftthPlans.durationDays));
            res.json({ success: true, data: rows.map(planView) });
        } catch (error) { next(error); }
    });

    /**
     * POST /api/ftth/admin/plans
     *
     * The operator id comes from the TOKEN, never the body. A duplicate active
     * (speed, duration) is rejected in the handler rather than by a unique index:
     * an index would also block re-creating a plan that was previously
     * deactivated, and plans are soft-deleted because recharges FK to them.
     */
    app.post("/api/ftth/admin/plans", authenticateOperator, validateBody(planSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const body = req.body as z.infer<typeof planSchema>;

                const dur = planDuration(body);
                const clash = await findActivePlanClash(operatorId, body.speedMbps, dur, null);
                if (clash) {
                    return res.status(409).json({
                        success: false,
                        message: `You already sell ${body.speedMbps} Mbps for ${durationLabel(dur)}.`,
                    });
                }

                const [row] = await db.insert(ftthPlans).values({
                    operatorId,
                    name: body.name,
                    speedMbps: body.speedMbps,
                    ...dur,
                    listPricePaise: rupeesToPaise(body.priceRupees),
                    discountPaise: rupeesToPaise(body.discountRupees ?? 0),
                    dataLimitGb: body.dataLimitGb ?? null,
                    benefits: (body.benefits ?? null) as any,
                    isRecommended: body.isRecommended ?? false,
                    badgeText: body.badgeText ?? null,
                    sortOrder: body.sortOrder ?? 0,
                    isActive: body.isActive ?? true,
                }).returning();

                res.status(201).json({ success: true, data: planView(row) });
            } catch (error) { next(error); }
        });

    /** PATCH /api/ftth/admin/plans/:id */
    app.patch("/api/ftth/admin/plans/:id", authenticateOperator, validateBody(planFields.partial()),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const id = Number(req.params.id);
                if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Invalid plan id' });

                // Scoped by operatorId — an operator cannot edit another's plan by
                // guessing an id.
                const [plan] = await db.select().from(ftthPlans)
                    .where(and(eq(ftthPlans.id, id), eq(ftthPlans.operatorId, operatorId))).limit(1);
                if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });

                const body = req.body as Partial<z.infer<typeof planFields>>;
                const nextSpeed = body.speedMbps ?? plan.speedMbps;
                // Sending either duration field sets the plan's duration (days wins);
                // sending neither keeps it as it is.
                const durationSent = !!body.durationDays || body.durationMonths !== undefined;
                const nextDuration = durationSent
                    ? planDuration(body)
                    : { durationMonths: plan.durationMonths, durationDays: plan.durationDays ?? null };

                if (body.isActive !== false) {
                    const clash = await findActivePlanClash(operatorId, nextSpeed, nextDuration, id);
                    if (clash) {
                        return res.status(409).json({
                            success: false,
                            message: `You already sell ${nextSpeed} Mbps for ${durationLabel(nextDuration)}.`,
                        });
                    }
                }

                const [row] = await db.update(ftthPlans).set({
                    ...(body.name !== undefined ? { name: body.name } : {}),
                    ...(body.speedMbps !== undefined ? { speedMbps: body.speedMbps } : {}),
                    ...(durationSent ? nextDuration : {}),
                    ...(body.priceRupees !== undefined ? { listPricePaise: rupeesToPaise(body.priceRupees) } : {}),
                    ...(body.discountRupees !== undefined ? { discountPaise: rupeesToPaise(body.discountRupees) } : {}),
                    ...(body.dataLimitGb !== undefined ? { dataLimitGb: body.dataLimitGb } : {}),
                    ...(body.benefits !== undefined ? { benefits: body.benefits as any } : {}),
                    ...(body.isRecommended !== undefined ? { isRecommended: body.isRecommended } : {}),
                    ...(body.badgeText !== undefined ? { badgeText: body.badgeText } : {}),
                    ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
                    ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
                    updatedAt: new Date(),
                }).where(eq(ftthPlans.id, id)).returning();

                res.json({ success: true, data: planView(row) });
            } catch (error) { next(error); }
        });

    // ── Add-on catalogue ────────────────────────────────────────────────────
    //
    // Priced ONCE per operator. A plan links to an item and derives its own
    // figure through the pricing basis (Rs.118 per month × 12 on an annual
    // plan), unless the link carries an override. Change the catalogue and
    // every plan without an override follows.

    /** The catalogue with usage: how many plans link to each item, how many override. */
    app.get("/api/ftth/admin/addons", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const items = await db.select().from(ftthAddonCatalog)
                .where(eq(ftthAddonCatalog.operatorId, operatorId))
                .orderBy(asc(ftthAddonCatalog.sortOrder), asc(ftthAddonCatalog.name));
            const ids = items.map(i => i.id);
            const links = ids.length
                ? await db.select({ catalogId: ftthPlanAddons.catalogId, override: ftthPlanAddons.priceOverridePaise, isActive: ftthPlanAddons.isActive })
                    .from(ftthPlanAddons).where(inArray(ftthPlanAddons.catalogId, ids))
                : [];
            res.json({
                success: true,
                data: items.map(i => ({
                    ...catalogView(i),
                    usedByPlans: links.filter(l => l.catalogId === i.id && l.isActive).length,
                    overriddenOn: links.filter(l => l.catalogId === i.id && l.isActive && l.override !== null).length,
                })),
            });
        } catch (error) { next(error); }
    });

    app.post("/api/ftth/admin/addons", authenticateOperator, validateBody(catalogItemSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const b = req.body as z.infer<typeof catalogItemSchema>;
                const [row] = await db.insert(ftthAddonCatalog).values({
                    operatorId, name: b.name, kind: b.kind as any, description: b.description ?? null,
                    pricingBasis: b.pricingBasis as any, defaultPricePaise: rupeesToPaise(b.defaultPriceRupees),
                    defaultOptional: b.defaultOptional ?? true, exclusiveGroup: b.exclusiveGroup?.trim() || null,
                    sortOrder: b.sortOrder ?? 0, ...(b.isActive !== undefined ? { isActive: b.isActive } : {}),
                }).onConflictDoNothing().returning();
                if (!row) return res.status(409).json({ success: false, message: `You already have an add-on called "${b.name}".` });
                res.status(201).json({ success: true, data: catalogView(row) });
            } catch (error) { next(error); }
        });

    /**
     * Edit an item. The response says how many plans the change reaches and how
     * many it does NOT (they carry an override) — the blast radius, so the
     * operator sees what a price change does before their customers do.
     */
    app.patch("/api/ftth/admin/addons/:id", authenticateOperator, validateBody(catalogItemSchema.partial()),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const id = Number(req.params.id);
                const [existing] = await db.select().from(ftthAddonCatalog)
                    .where(and(eq(ftthAddonCatalog.id, id), eq(ftthAddonCatalog.operatorId, operatorId))).limit(1);
                if (!existing) return res.status(404).json({ success: false, message: 'Add-on not found' });
                const b = req.body as Partial<z.infer<typeof catalogItemSchema>>;
                const [row] = await db.update(ftthAddonCatalog).set({
                    ...(b.name !== undefined ? { name: b.name } : {}),
                    ...(b.kind !== undefined ? { kind: b.kind as any } : {}),
                    ...(b.description !== undefined ? { description: b.description } : {}),
                    ...(b.pricingBasis !== undefined ? { pricingBasis: b.pricingBasis as any } : {}),
                    ...(b.defaultPriceRupees !== undefined ? { defaultPricePaise: rupeesToPaise(b.defaultPriceRupees) } : {}),
                    ...(b.defaultOptional !== undefined ? { defaultOptional: b.defaultOptional } : {}),
                    ...(b.exclusiveGroup !== undefined ? { exclusiveGroup: b.exclusiveGroup?.trim() || null } : {}),
                    ...(b.sortOrder !== undefined ? { sortOrder: b.sortOrder } : {}),
                    ...(b.isActive !== undefined ? { isActive: b.isActive } : {}),
                    updatedAt: new Date(),
                }).where(eq(ftthAddonCatalog.id, id)).returning();
                const links = await db.select({ override: ftthPlanAddons.priceOverridePaise })
                    .from(ftthPlanAddons).where(and(eq(ftthPlanAddons.catalogId, id), eq(ftthPlanAddons.isActive, true)));
                const follows = links.filter(l => l.override === null).length;
                const pinned = links.length - follows;
                res.json({
                    success: true,
                    message: links.length
                        ? `Saved. ${follows} plan(s) follow this price${pinned ? `; ${pinned} keep their own override` : ''}.`
                        : 'Saved. No plans use this yet.',
                    data: { ...catalogView(row), usedByPlans: links.length, overriddenOn: pinned },
                });
            } catch (error) { next(error); }
        });

    /** Retire (soft). ?hard=true removes it only if no plan links to it. */
    app.delete("/api/ftth/admin/addons/:id", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const id = Number(req.params.id);
            const [existing] = await db.select().from(ftthAddonCatalog)
                .where(and(eq(ftthAddonCatalog.id, id), eq(ftthAddonCatalog.operatorId, operatorId))).limit(1);
            if (!existing) return res.status(404).json({ success: false, message: 'Add-on not found' });
            if (String(req.query.hard) === 'true') {
                const [used] = await db.select({ id: ftthPlanAddons.id }).from(ftthPlanAddons).where(eq(ftthPlanAddons.catalogId, id)).limit(1);
                if (used) return res.status(409).json({ success: false, message: 'Plans still use this add-on. Retire it instead, or detach it from every plan first.' });
                await db.delete(ftthAddonCatalog).where(eq(ftthAddonCatalog.id, id));
                return res.json({ success: true, message: `"${existing.name}" removed.` });
            }
            const [row] = await db.update(ftthAddonCatalog).set({ isActive: false, updatedAt: new Date() }).where(eq(ftthAddonCatalog.id, id)).returning();
            res.json({ success: true, message: `"${existing.name}" is no longer offered on any plan. Re-activate it any time.`, data: catalogView(row) });
        } catch (error) { next(error); }
    });

    /**
     * Attach an item to many plans at once: a list of ids, every plan at a
     * speed, or every plan. Skips plans that already link it. This is what makes
     * onboarding an ISP with twenty plans a five-minute job.
     */
    app.post("/api/ftth/admin/addons/:id/attach", authenticateOperator, validateBody(attachSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const id = Number(req.params.id);
                const [item] = await db.select().from(ftthAddonCatalog)
                    .where(and(eq(ftthAddonCatalog.id, id), eq(ftthAddonCatalog.operatorId, operatorId))).limit(1);
                if (!item) return res.status(404).json({ success: false, message: 'Add-on not found' });
                const b = req.body as z.infer<typeof attachSchema>;

                const where = [eq(ftthPlans.operatorId, operatorId), eq(ftthPlans.isActive, true)] as any[];
                if (b.planIds?.length) where.push(inArray(ftthPlans.id, b.planIds));
                else if (b.speedMbps) where.push(eq(ftthPlans.speedMbps, b.speedMbps));
                else if (!b.all) return res.status(400).json({ success: false, message: 'Say which plans: planIds, speedMbps, or all.' });
                where.push(isNull(ftthPlans.deletedAt));
                const plans = await db.select({ id: ftthPlans.id }).from(ftthPlans).where(and(...where));

                const existing = plans.length
                    ? await db.select({ planId: ftthPlanAddons.planId }).from(ftthPlanAddons)
                        .where(and(eq(ftthPlanAddons.catalogId, id), inArray(ftthPlanAddons.planId, plans.map(p => p.id))))
                    : [];
                const have = new Set(existing.map(e => e.planId));
                const toAdd = plans.filter(p => !have.has(p.id));
                if (toAdd.length) {
                    await db.insert(ftthPlanAddons).values(toAdd.map(p => ({
                        planId: p.id, catalogId: id, label: item.name, kind: item.kind, amountPaise: 0,
                        isOptional: b.isOptional ?? item.defaultOptional, sortOrder: item.sortOrder,
                    })));
                }
                res.json({ success: true, message: `Attached to ${toAdd.length} plan(s)${have.size ? `; ${have.size} already had it` : ''}.`, data: { attached: toAdd.length, skipped: have.size } });
            } catch (error) { next(error); }
        });

    // ── Plan add-ons (links) ────────────────────────────────────────────────
    //
    // Every route here is scoped through the plan's operatorId, so an operator
    // can only touch add-ons on their own plans.

    /** The plan's add-ons, resolved: what each line costs on THIS plan and how it got there. */
    /**
     * DELETE /api/ftth/admin/plans/:id
     *
     * Gone from every list. If no recharge has ever been sold on it the row is
     * removed outright (its add-on links cascade); otherwise it is soft-deleted,
     * because the recharges that reference it are financial records. Either way
     * the speed × duration cell is free again.
     */
    app.delete("/api/ftth/admin/plans/:id", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const plan = await operatorPlan(Number(req.params.id), operatorId);
            if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });

            const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(ftthRecharges).where(eq(ftthRecharges.planId, plan.id));
            if (n > 0) {
                await db.update(ftthPlans).set({ isActive: false, deletedAt: new Date(), updatedAt: new Date() }).where(eq(ftthPlans.id, plan.id));
                await db.update(ftthPlanAddons).set({ isActive: false }).where(eq(ftthPlanAddons.planId, plan.id));
                return res.json({ success: true, message: `"${plan.name}" deleted. ${n} past recharge${n === 1 ? '' : 's'} keep their record of it.`, data: { hardDeleted: false } });
            }
            await db.delete(ftthPlans).where(eq(ftthPlans.id, plan.id));
            res.json({ success: true, message: `"${plan.name}" deleted.`, data: { hardDeleted: true } });
        } catch (error) { next(error); }
    });

    app.get("/api/ftth/admin/plans/:planId/addons", authenticateOperator,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const plan = await operatorPlan(Number(req.params.planId), operatorId);
                if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
                res.json({ success: true, data: await planAddonViews(plan) });
            } catch (error) { next(error); }
        });

    /**
     * Attach a catalogue item to this plan (body: catalogId, optional override).
     * The legacy body (label / kind / amountRupees) still creates a self-priced
     * row, so an older portal build keeps working until it is updated.
     */
    app.post("/api/ftth/admin/plans/:planId/addons", authenticateOperator,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const plan = await operatorPlan(Number(req.params.planId), operatorId);
                if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });

                if (req.body?.catalogId !== undefined) {
                    const parsed = linkSchema.safeParse(req.body);
                    if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? 'Invalid body' });
                    const b = parsed.data;
                    const [item] = await db.select().from(ftthAddonCatalog)
                        .where(and(eq(ftthAddonCatalog.id, b.catalogId), eq(ftthAddonCatalog.operatorId, operatorId))).limit(1);
                    if (!item) return res.status(404).json({ success: false, message: 'Catalogue add-on not found' });
                    const [dup] = await db.select({ id: ftthPlanAddons.id }).from(ftthPlanAddons)
                        .where(and(eq(ftthPlanAddons.planId, plan.id), eq(ftthPlanAddons.catalogId, item.id))).limit(1);
                    if (dup) return res.status(409).json({ success: false, message: `"${item.name}" is already on this plan.` });
                    await db.insert(ftthPlanAddons).values({
                        planId: plan.id, catalogId: item.id, label: item.name, kind: item.kind, amountPaise: 0,
                        priceOverridePaise: b.priceOverrideRupees != null ? rupeesToPaise(b.priceOverrideRupees) : null,
                        isOptional: b.isOptional ?? item.defaultOptional, sortOrder: b.sortOrder ?? item.sortOrder,
                    });
                    return res.status(201).json({ success: true, data: await planAddonViews(plan) });
                }

                const parsed = addonSchema.safeParse(req.body);
                if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? 'Invalid body' });
                const body = parsed.data;
                await db.insert(ftthPlanAddons).values({
                    planId: plan.id, label: body.label, kind: body.kind as any, amountPaise: rupeesToPaise(body.amountRupees),
                    isOptional: body.isOptional ?? false, description: body.description ?? null, sortOrder: body.sortOrder ?? 0,
                    ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
                });
                res.status(201).json({ success: true, data: await planAddonViews(plan) });
            } catch (error) { next(error); }
        });

    /** Override, optional flag, order, active — the per-plan knobs. Null override = follow the catalogue. */
    app.patch("/api/ftth/admin/plans/:planId/addons/:id", authenticateOperator, validateBody(linkPatchSchema.merge(addonSchema.partial())),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const plan = await operatorPlan(Number(req.params.planId), operatorId);
                if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
                const id = Number(req.params.id);
                const [existing] = await db.select().from(ftthPlanAddons)
                    .where(and(eq(ftthPlanAddons.id, id), eq(ftthPlanAddons.planId, plan.id))).limit(1);
                if (!existing) return res.status(404).json({ success: false, message: 'Add-on not found' });
                const body = req.body as Partial<z.infer<typeof linkPatchSchema>> & Partial<z.infer<typeof addonSchema>>;
                await db.update(ftthPlanAddons).set({
                    ...(body.priceOverrideRupees !== undefined ? { priceOverridePaise: body.priceOverrideRupees == null ? null : rupeesToPaise(body.priceOverrideRupees) } : {}),
                    ...(body.isOptional !== undefined ? { isOptional: body.isOptional } : {}),
                    ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
                    ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
                    // Legacy self-priced rows only.
                    ...(existing.catalogId === null && body.label !== undefined ? { label: body.label } : {}),
                    ...(existing.catalogId === null && body.kind !== undefined ? { kind: body.kind as any } : {}),
                    ...(existing.catalogId === null && body.amountRupees !== undefined ? { amountPaise: rupeesToPaise(body.amountRupees) } : {}),
                    updatedAt: new Date(),
                }).where(eq(ftthPlanAddons.id, id));
                res.json({ success: true, data: await planAddonViews(plan) });
            } catch (error) { next(error); }
        });

    /** Detach from this plan. The catalogue item is untouched. */
    app.delete("/api/ftth/admin/plans/:planId/addons/:id", authenticateOperator,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const plan = await operatorPlan(Number(req.params.planId), operatorId);
                if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
                const id = Number(req.params.id);
                const [existing] = await db.select().from(ftthPlanAddons)
                    .where(and(eq(ftthPlanAddons.id, id), eq(ftthPlanAddons.planId, plan.id))).limit(1);
                if (!existing) return res.status(404).json({ success: false, message: 'Add-on not found' });
                if (String(req.query.hard) === 'true' || existing.catalogId !== null) {
                    // A link row carries nothing of its own worth keeping; recharges froze their snapshot.
                    await db.delete(ftthPlanAddons).where(eq(ftthPlanAddons.id, id));
                    return res.json({ success: true, message: 'Detached from this plan.', data: await planAddonViews(plan) });
                }
                await db.update(ftthPlanAddons).set({ isActive: false, updatedAt: new Date() }).where(eq(ftthPlanAddons.id, id));
                res.json({ success: true, message: `"${existing.label}" is no longer offered. Re-activate it any time.`, data: await planAddonViews(plan) });
            } catch (error) { next(error); }
        });

    /**
     * POST /api/ftth/admin/plans/bulk
     *
     * A real ISP arrives with 15-25 plans. Entering those one modal at a time is
     * how a feature gets abandoned during onboarding, so the grid and the CSV
     * import both land here. All-or-nothing: a batch with any invalid row is
     * rejected whole, with per-row errors, rather than half-importing a price
     * list.
     */
    app.post("/api/ftth/admin/plans/bulk", authenticateOperator, validateBody(planBulkSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const { plans } = req.body as z.infer<typeof planBulkSchema>;

                // Duplicates WITHIN the batch, before touching the database.
                const seen = new Map<string, number>();
                const errors: Array<{ row: number; message: string }> = [];
                plans.forEach((p, i) => {
                    const key = `${p.speedMbps}x${durationKey(planDuration(p))}`;
                    if (seen.has(key)) {
                        errors.push({ row: i + 1, message: `Duplicate of row ${seen.get(key)! + 1} (${key})` });
                    } else {
                        seen.set(key, i);
                    }
                });
                if (errors.length) {
                    return res.status(400).json({ success: false, message: 'Duplicate rows in import', errors });
                }

                const result = await withTransaction(async (tx) => {
                    const existing = await tx.select().from(ftthPlans)
                        .where(eq(ftthPlans.operatorId, operatorId));
                    const byKey = new Map(existing.map(p => [`${p.speedMbps}x${durationKey(p)}`, p]));

                    let created = 0, updated = 0;
                    for (const p of plans) {
                        const key = `${p.speedMbps}x${durationKey(planDuration(p))}`;
                        const match = byKey.get(key);
                        const values = {
                            name: p.name,
                            listPricePaise: rupeesToPaise(p.priceRupees),
                            discountPaise: rupeesToPaise(p.discountRupees ?? 0),
                            dataLimitGb: p.dataLimitGb ?? null,
                            benefits: (p.benefits ?? null) as any,
                            sortOrder: p.sortOrder ?? 0,
                            isActive: p.isActive ?? true,
                            // A deleted cell that comes back in a price list is
                            // the operator selling it again.
                            deletedAt: null,
                            updatedAt: new Date(),
                        };
                        if (match) {
                            // Re-importing a price list UPDATES rather than
                            // duplicating — the same spreadsheet uploaded twice
                            // must not produce two catalogues.
                            await tx.update(ftthPlans).set(values).where(eq(ftthPlans.id, match.id));
                            updated++;
                        } else {
                            await tx.insert(ftthPlans).values({
                                operatorId, speedMbps: p.speedMbps, ...planDuration(p), ...values,
                            });
                            created++;
                        }
                    }
                    return { created, updated };
                });

                logger.info('[FTTH] Bulk plan import', { operatorId, ...result });
                res.json({ success: true, message: `${result.created} added, ${result.updated} updated.`, data: result });
            } catch (error) { next(error); }
        });

    /** POST /api/ftth/admin/plans/:id/duplicate — "same plan, next duration". */
    app.post("/api/ftth/admin/plans/:id/duplicate", authenticateOperator,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const id = Number(req.params.id);
                const target = planDuration({
                    durationMonths: Number(req.body?.durationMonths) || undefined,
                    durationDays: Number(req.body?.durationDays) || null,
                });
                const n = target.durationDays ?? target.durationMonths;
                if (!Number.isInteger(id) || !Number.isInteger(n) || n < 1
                    || (target.durationDays ? n > MAX_PLAN_DAYS : n > 60)) {
                    return res.status(400).json({ success: false, message: 'A target durationMonths or durationDays is required' });
                }

                const [plan] = await db.select().from(ftthPlans)
                    .where(and(eq(ftthPlans.id, id), eq(ftthPlans.operatorId, operatorId))).limit(1);
                if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });

                const clash = await findActivePlanClash(operatorId, plan.speedMbps, target, null);
                if (clash) {
                    return res.status(409).json({
                        success: false,
                        message: `You already sell ${plan.speedMbps} Mbps for ${durationLabel(target)}.`,
                    });
                }

                const ratio = approxDays(target) / approxDays(plan);
                const [row] = await db.insert(ftthPlans).values({
                    operatorId,
                    name: plan.name.replace(/\d+\s*(months?|days?)/i, durationLabel(target)),
                    speedMbps: plan.speedMbps,
                    ...target,
                    // A starting point the operator will edit — pro-rated, not guessed.
                    listPricePaise: Math.round(plan.listPricePaise * ratio),
                    discountPaise: Math.round(plan.discountPaise * ratio),
                    dataLimitGb: plan.dataLimitGb,
                    benefits: plan.benefits as any,
                    sortOrder: plan.sortOrder,
                    isActive: false,   // inactive until the operator confirms the price
                }).returning();

                res.status(201).json({ success: true, data: planView(row) });
            } catch (error) { next(error); }
        });

    /** GET/PUT /api/ftth/admin/coverage — the operator's own pincode list. */
    app.get("/api/ftth/admin/coverage", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const mine = await db.select({ pincode: ftthOperatorPincodes.pincode })
                .from(ftthOperatorPincodes).where(eq(ftthOperatorPincodes.operatorId, operatorId));
            const available = await db.select({ pincode: serviceablePincodes.pincode, area: serviceablePincodes.area })
                .from(serviceablePincodes).where(eq(serviceablePincodes.isActive, true))
                .orderBy(asc(serviceablePincodes.pincode));
            res.json({ success: true, data: { selected: mine.map(m => m.pincode), available } });
        } catch (error) { next(error); }
    });

    app.put("/api/ftth/admin/coverage", authenticateOperator, validateBody(coverageSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const wanted = Array.from(new Set((req.body as z.infer<typeof coverageSchema>).pincodes));

                if (wanted.length) {
                    const known = await db.select({ pincode: serviceablePincodes.pincode })
                        .from(serviceablePincodes).where(inArray(serviceablePincodes.pincode, wanted));
                    const knownSet = new Set(known.map(k => k.pincode));
                    const unknown = wanted.filter(p => !knownSet.has(p));
                    if (unknown.length) {
                        return res.status(400).json({
                            success: false,
                            message: `UniteFix does not operate in: ${unknown.join(', ')}`,
                            unserviceablePincodes: unknown,
                        });
                    }
                }

                await withTransaction(async (tx) => {
                    await tx.delete(ftthOperatorPincodes).where(eq(ftthOperatorPincodes.operatorId, operatorId));
                    if (wanted.length) {
                        await tx.insert(ftthOperatorPincodes)
                            .values(wanted.map(pincode => ({ operatorId, pincode })));
                    }
                });

                res.json({ success: true, message: `Coverage saved (${wanted.length} pincode${wanted.length === 1 ? '' : 's'}).` });
            } catch (error) { next(error); }
        });

    /** GET /api/ftth/admin/connections?filter=active|pending|expiring */
    app.get("/api/ftth/admin/connections", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const filter = String(req.query.filter ?? 'all');

            const soon = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
            const conditions = [eq(ftthConnections.operatorId, operatorId)];
            if (filter === 'active') conditions.push(eq(ftthConnections.status, 'active'));
            if (filter === 'pending') conditions.push(eq(ftthConnections.status, 'pending_id'));
            if (filter === 'suspended') conditions.push(eq(ftthConnections.status, 'suspended'));
            if (filter === 'closed') conditions.push(eq(ftthConnections.status, 'closed'));
            if (filter === 'expiring') {
                conditions.push(eq(ftthConnections.status, 'active'));
                conditions.push(lte(ftthConnections.validTill, soon));
            }

            const rows = await db.select({
                id: ftthConnections.id,
                ispConnectionId: ftthConnections.ispConnectionId,
                status: ftthConnections.status,
                validTill: ftthConnections.validTill,
                customerName: ftthConnections.customerName,
                customerPhone: ftthConnections.customerPhone,
                customerEmail: ftthConnections.customerEmail,
                installationAddress: ftthConnections.installationAddress,
                currentPlanId: ftthConnections.currentPlanId,
                createdAt: ftthConnections.createdAt,
                planName: ftthPlans.name,
                speedMbps: ftthPlans.speedMbps,
                userPhone: users.phone,
                userName: users.username,
                linked: sql<boolean>`${ftthConnections.userId} is not null`,
                // So "Remove" can say whether it will delete or close.
                rechargeCount: sql<number>`(select count(*)::int from ftth_recharges r where r.connection_id = ${ftthConnections.id})`,
            })
                .from(ftthConnections)
                .leftJoin(ftthPlans, eq(ftthPlans.id, ftthConnections.currentPlanId))
                .leftJoin(users, eq(users.id, ftthConnections.userId))
                .where(and(...conditions))
                .orderBy(asc(ftthConnections.validTill));

            res.json({ success: true, data: rows });
        } catch (error) { next(error); }
    });

    /**
     * POST /api/ftth/admin/connections — add one customer by hand.
     *
     * The import handles a roster; this is the walk-in. Same rules: the ISP
     * id is unique per operator, the phone is normalised to ten digits and
     * auto-links a UniteFix login if one exists, so the customer can recharge
     * from the app the moment they sign in.
     */
    app.post("/api/ftth/admin/connections", authenticateOperator, validateBody(connectionUpsertSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId, adminUserId } = (req as any).operator;
                const b = req.body as z.infer<typeof connectionUpsertSchema>;
                const fields = await normaliseConnectionInput(b, operatorId);
                if ('error' in fields) return res.status(400).json({ success: false, message: fields.error });

                const [dupe] = await db.select({ id: ftthConnections.id }).from(ftthConnections)
                    .where(and(eq(ftthConnections.operatorId, operatorId), eq(ftthConnections.ispConnectionId, fields.ispConnectionId))).limit(1);
                if (dupe) return res.status(409).json({ success: false, message: `Customer ID ${fields.ispConnectionId} already exists.` });

                const userId = fields.customerPhone ? await userIdByPhone(fields.customerPhone) : null;
                const row = await withTransaction(async (tx) => {
                    const [r] = await tx.insert(ftthConnections).values({
                        operatorId, ...fields, userId, status: 'active', createdAt: new Date(), updatedAt: new Date(),
                    }).returning();
                    await FtthPhoneService.recordInitial(tx, r.id, fields.customerPhone, userId, adminUserId ?? null);
                    return r;
                });

                await recordAudit({ entityType: 'ftth_connection', entityId: row.id, action: 'ftth_connection_created', changedBy: adminUserId, metadata: { operatorId, ispConnectionId: row.ispConnectionId, linkedUserId: userId } });
                res.status(201).json({
                    success: true,
                    message: userId ? `${row.customerName} added and linked to their UniteFix login.` : `${row.customerName} added. They will be linked when they sign in with ${fields.customerPhone || 'this number'}.`,
                    data: row,
                });
            } catch (error) { next(error); }
        });

    /** PATCH /api/ftth/admin/connections/:id — edit a customer's details. */
    app.patch("/api/ftth/admin/connections/:id", authenticateOperator, validateBody(connectionUpsertSchema.partial()),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId, adminUserId } = (req as any).operator;
                const id = Number(req.params.id);
                const [conn] = await db.select().from(ftthConnections)
                    .where(and(eq(ftthConnections.id, id), eq(ftthConnections.operatorId, operatorId))).limit(1);
                if (!conn) return res.status(404).json({ success: false, message: 'Customer not found' });
                if (conn.status === 'closed') return res.status(409).json({ success: false, code: 'CLOSED', message: 'This subscriber is closed. Reopen them first, then edit.' });

                const b = req.body as Partial<z.infer<typeof connectionUpsertSchema>>;
                // The mobile number has its own process (Manage numbers): it moves
                // the app link, checks the new number is a UniteFix member, and
                // keeps the old one in the history. An edit cannot change it.
                if (b.customerPhone !== undefined && conn.customerPhone && tenDigits(b.customerPhone ?? '') !== conn.customerPhone) {
                    return res.status(409).json({ success: false, code: 'USE_CHANGE_NUMBER', message: 'Change the mobile number with "Manage numbers", so the app link moves and the old number stays in the history.' });
                }
                const fields = await normaliseConnectionInput({
                    ispConnectionId: b.ispConnectionId ?? conn.ispConnectionId ?? '',
                    customerName: b.customerName ?? conn.customerName ?? '',
                    customerPhone: b.customerPhone !== undefined ? b.customerPhone : conn.customerPhone,
                    customerEmail: b.customerEmail !== undefined ? b.customerEmail : conn.customerEmail,
                    installationAddress: b.installationAddress !== undefined ? b.installationAddress : conn.installationAddress,
                    validTill: b.validTill !== undefined ? b.validTill : (conn.validTill ? conn.validTill.toISOString() : null),
                    currentPlanId: b.currentPlanId !== undefined ? b.currentPlanId : conn.currentPlanId,
                }, operatorId);
                if ('error' in fields) return res.status(400).json({ success: false, message: fields.error });

                if (fields.ispConnectionId !== conn.ispConnectionId) {
                    const [dupe] = await db.select({ id: ftthConnections.id }).from(ftthConnections)
                        .where(and(eq(ftthConnections.operatorId, operatorId), eq(ftthConnections.ispConnectionId, fields.ispConnectionId), ne(ftthConnections.id, id))).limit(1);
                    if (dupe) return res.status(409).json({ success: false, message: `Customer ID ${fields.ispConnectionId} is already used by another customer.` });
                }

                // A number first entered here (none on file before) links like a
                // new subscriber's; a linked number only changes via Manage numbers.
                const userId = conn.userId ?? (fields.customerPhone ? await userIdByPhone(fields.customerPhone) : null);
                const firstNumber = !conn.customerPhone && fields.customerPhone;
                // Assigning an ID to a row that was waiting for one activates it.
                const status = conn.status === 'pending_id' && fields.ispConnectionId ? 'active' : conn.status;

                const row = await withTransaction(async (tx) => {
                    const [r] = await tx.update(ftthConnections)
                        .set({ ...fields, userId, status: status as any, updatedAt: new Date() })
                        .where(eq(ftthConnections.id, id)).returning();
                    if (firstNumber) await FtthPhoneService.recordInitial(tx, id, fields.customerPhone, userId, adminUserId ?? null);
                    return r;
                });
                await recordAudit({ entityType: 'ftth_connection', entityId: id, action: 'ftth_connection_updated', changedBy: adminUserId, metadata: { operatorId, changed: Object.keys(b) } });
                res.json({ success: true, message: 'Customer updated.', data: row });
            } catch (error) { next(error); }
        });

    /**
     * DELETE /api/ftth/admin/connections/:id
     *
     * A customer with recharge history is closed, not erased — the recharges
     * are money records. One with no history is removed outright.
     */
    app.delete("/api/ftth/admin/connections/:id", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId, adminUserId } = (req as any).operator;
            const id = Number(req.params.id);
            const [conn] = await db.select().from(ftthConnections)
                .where(and(eq(ftthConnections.id, id), eq(ftthConnections.operatorId, operatorId))).limit(1);
            if (!conn) return res.status(404).json({ success: false, message: 'Customer not found' });

            const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(ftthRecharges).where(eq(ftthRecharges.connectionId, id));
            if (n > 0) {
                await db.update(ftthConnections).set({ status: 'closed', updatedAt: new Date() }).where(eq(ftthConnections.id, id));
                await recordAudit({ entityType: 'ftth_connection', entityId: id, action: 'ftth_connection_closed', fromState: conn.status, toState: 'closed', changedBy: adminUserId, metadata: { operatorId, recharges: n } });
                return res.json({ success: true, message: `${conn.customerName ?? conn.ispConnectionId} closed. ${n} past recharge${n === 1 ? '' : 's'} stay on record.`, data: { closed: true } });
            }
            await db.update(ftthIdRequests).set({ connectionId: null }).where(eq(ftthIdRequests.connectionId, id));
            await db.delete(ftthConnections).where(eq(ftthConnections.id, id));
            await recordAudit({ entityType: 'ftth_connection', entityId: id, action: 'ftth_connection_deleted', changedBy: adminUserId, metadata: { operatorId, ispConnectionId: conn.ispConnectionId } });
            res.json({ success: true, message: `${conn.customerName ?? conn.ispConnectionId} removed.`, data: { closed: false } });
        } catch (error) { next(error); }
    });

    /**
     * POST /api/ftth/admin/connections/:id/status — suspend / reactivate.
     *
     * Suspending a customer inside a PAID validity window is a money question,
     * not a toggle, so the remaining days are recorded in the audit entry and
     * returned to the operator.
     */
    app.post("/api/ftth/admin/connections/:id/status", authenticateOperator, validateBody(connectionStatusSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId, adminUserId } = (req as any).operator;
                const id = Number(req.params.id);
                const { action, reason } = req.body as z.infer<typeof connectionStatusSchema>;

                const [conn] = await db.select().from(ftthConnections)
                    .where(and(eq(ftthConnections.id, id), eq(ftthConnections.operatorId, operatorId))).limit(1);
                if (!conn) return res.status(404).json({ success: false, message: 'Connection not found' });

                const daysRemaining = conn.validTill
                    ? Math.max(0, Math.ceil((conn.validTill.getTime() - Date.now()) / 86_400_000))
                    : 0;

                // Closed (removed with recharge history) is its own state: only
                // "reopen" brings it back, and only a closed subscriber reopens.
                if (action === 'reopen' && conn.status !== 'closed') return res.status(409).json({ success: false, message: 'Only a closed subscriber can be reopened.' });
                if (action !== 'reopen' && conn.status === 'closed') return res.status(409).json({ success: false, message: 'This subscriber is closed. Reopen them first.' });

                const nextStatus = action === 'suspend'
                    ? 'suspended'
                    : (conn.ispConnectionId ? 'active' : 'pending_id');

                await db.update(ftthConnections)
                    .set({ status: nextStatus as any, updatedAt: new Date() })
                    .where(eq(ftthConnections.id, id));

                await recordAudit({
                    entityType: 'ftth_connection',
                    entityId: id,
                    action: action === 'suspend' ? 'ftth_connection_suspended' : action === 'reopen' ? 'ftth_connection_reopened' : 'ftth_connection_reactivated',
                    fromState: conn.status,
                    toState: nextStatus,
                    changedBy: adminUserId,
                    metadata: { operatorId, reason: reason ?? null, paidDaysRemaining: daysRemaining },
                });

                res.json({
                    success: true,
                    message: action === 'suspend'
                        ? (daysRemaining > 0
                            ? `Suspended with ${daysRemaining} paid day(s) remaining.`
                            : 'Connection suspended.')
                        : action === 'reopen' ? 'Subscriber reopened. Their history is as it was.' : 'Connection reactivated.',
                    data: { paidDaysRemaining: daysRemaining },
                });
            } catch (error) { next(error); }
        });

    // ── A subscriber's mobile numbers (history kept; the new one must be a UniteFix member) ──
    const phoneFail = (e: any, res: Response, next: NextFunction) => e instanceof PhoneChangeError ? res.status(e.status).json({ success: false, code: e.code, message: e.message }) : next(e);
    const actorOf = (req: Request) => { const o = (req as any).operator; return { operatorId: o.operatorId, adminUserId: o.adminUserId ?? null }; };

    /** GET /api/ftth/admin/connections/:id/phones — current number and every earlier one. */
    app.get("/api/ftth/admin/connections/:id/phones", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try { res.json({ success: true, data: await FtthPhoneService.list(actorOf(req), Number(req.params.id)) }); }
        catch (e) { phoneFail(e, res, next); }
    });
    /** POST /api/ftth/admin/connections/:id/phone — { phone, reason }: change the number. */
    app.post("/api/ftth/admin/connections/:id/phone", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const r = await FtthPhoneService.change(actorOf(req), Number(req.params.id), req.body?.phone, req.body?.reason);
            res.json({ success: true, message: `Number changed. The connection is now on ${r.memberName ?? 'the member'}'s UniteFix account; the old number stays in the history.`, data: r });
        } catch (e) { phoneFail(e, res, next); }
    });
    /** POST /api/ftth/admin/connections/:id/phone/suspend — { reason }: the current number loses the connection. */
    app.post("/api/ftth/admin/connections/:id/phone/suspend", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try { res.json({ success: true, message: 'Number suspended. Add a new number to give the customer app access again.', data: await FtthPhoneService.suspend(actorOf(req), Number(req.params.id), req.body?.reason) }); }
        catch (e) { phoneFail(e, res, next); }
    });
    /** POST /api/ftth/admin/connections/:id/phones/:phoneId/reactivate — a previous number becomes current. */
    app.post("/api/ftth/admin/connections/:id/phones/:phoneId/reactivate", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const r = await FtthPhoneService.reactivate(actorOf(req), Number(req.params.id), Number(req.params.phoneId), req.body?.reason);
            res.json({ success: true, message: 'Previous number is current again.', data: r });
        } catch (e) { phoneFail(e, res, next); }
    });

    /** GET /api/ftth/admin/id-requests */
    app.get("/api/ftth/admin/id-requests", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const status = String(req.query.status ?? 'pending');
            const conditions = [eq(ftthIdRequests.operatorId, operatorId)];
            if (['pending', 'approved', 'rejected'].includes(status)) {
                conditions.push(eq(ftthIdRequests.status, status as any));
            }

            const rows = await db.select({
                id: ftthIdRequests.id,
                claimedName: ftthIdRequests.claimedName,
                claimedPhone: ftthIdRequests.claimedPhone,
                claimedAddress: ftthIdRequests.claimedAddress,
                claimedIspId: ftthIdRequests.claimedIspId,
                status: ftthIdRequests.status,
                rejectionReason: ftthIdRequests.rejectionReason,
                createdAt: ftthIdRequests.createdAt,
                userPhone: users.phone,
            })
                .from(ftthIdRequests)
                .leftJoin(users, eq(users.id, ftthIdRequests.userId))
                .where(and(...conditions))
                .orderBy(desc(ftthIdRequests.createdAt));

            res.json({ success: true, data: rows });
        } catch (error) { next(error); }
    });

    /**
     * POST /api/ftth/admin/id-requests/:id/approve
     * Maps the customer to a real ISP id and activates the connection.
     */
    app.post("/api/ftth/admin/id-requests/:id/approve", authenticateOperator, validateBody(assignIdSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId, adminUserId } = (req as any).operator;
                const id = Number(req.params.id);
                const { ispConnectionId } = req.body as z.infer<typeof assignIdSchema>;

                const [request] = await db.select().from(ftthIdRequests)
                    .where(and(eq(ftthIdRequests.id, id), eq(ftthIdRequests.operatorId, operatorId))).limit(1);
                if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
                if (request.status !== 'pending') {
                    return res.status(409).json({ success: false, message: `This request is already ${request.status}.` });
                }

                // The ID is already on the operator's list (imported, or added by
                // hand): the request is to move THAT subscriber to this member.
                // Refusing it ("already mapped") left a customer whose connection
                // sat on another number no way to recharge. It moves through the
                // change-of-number process: the requester must be a member, the
                // previous number stays in the history, both are told.
                const [taken] = await db.select({ id: ftthConnections.id, userId: ftthConnections.userId, status: ftthConnections.status }).from(ftthConnections)
                    .where(and(
                        eq(ftthConnections.operatorId, operatorId),
                        eq(ftthConnections.ispConnectionId, ispConnectionId),
                    )).limit(1);
                if (taken) {
                    if (taken.status === 'closed') {
                        return res.status(409).json({ success: false, message: `${ispConnectionId} is a closed subscriber. Reopen them first, then approve.` });
                    }
                    if (taken.userId !== request.userId) {
                        const [requester] = await db.select({ phone: users.phone }).from(users).where(eq(users.id, request.userId)).limit(1);
                        // A placeholder this member got from an earlier request (no
                        // ISP id, never recharged) would otherwise block the move —
                        // one connection per member per operator. Close it.
                        const [placeholder] = await db.select({ id: ftthConnections.id }).from(ftthConnections)
                            .where(and(
                                eq(ftthConnections.operatorId, operatorId), eq(ftthConnections.userId, request.userId),
                                isNull(ftthConnections.ispConnectionId), ne(ftthConnections.status, 'closed'),
                            )).limit(1);
                        if (placeholder) {
                            const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(ftthRecharges).where(eq(ftthRecharges.connectionId, placeholder.id));
                            if (n === 0) {
                                await db.update(ftthConnections).set({ status: 'closed', userId: null, updatedAt: new Date() }).where(eq(ftthConnections.id, placeholder.id));
                                await recordAudit({ entityType: 'ftth_connection', entityId: placeholder.id, action: 'ftth_connection_closed', toState: 'closed', changedBy: adminUserId, metadata: { operatorId, reason: `merged into ${ispConnectionId} by link request #${id}` } });
                            }
                        }
                        try {
                            await FtthPhoneService.change({ operatorId, adminUserId: adminUserId ?? null }, taken.id, requester?.phone, `Link request #${id} approved`);
                        } catch (e) {
                            if (e instanceof PhoneChangeError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
                            throw e;
                        }
                    }
                    await db.update(ftthIdRequests).set({ status: 'approved', connectionId: taken.id, reviewedByAdminId: adminUserId, reviewedAt: new Date() })
                        .where(eq(ftthIdRequests.id, id));
                    await recordAudit({ entityType: 'ftth_connection', entityId: taken.id, action: 'ftth_isp_id_assigned', toState: 'active', changedBy: adminUserId, metadata: { operatorId, ispConnectionId, idRequestId: id, moved: taken.userId !== request.userId } });
                    void NotificationService.notify(request.userId, 'Your broadband account is linked', `You can now recharge ${ispConnectionId} from the UniteFix app.`, 'ftth_id_assigned', { connectionId: taken.id });
                    return res.json({ success: true, message: taken.userId === request.userId ? 'Already linked to this member.' : `${ispConnectionId} moved to the requester's number; the previous number stays in its history.`, data: { connectionId: taken.id } });
                }

                const connection = await withTransaction(async (tx) => {
                    const [existing] = await tx.select().from(ftthConnections)
                        .where(and(
                            eq(ftthConnections.userId, request.userId),
                            eq(ftthConnections.operatorId, operatorId),
                        )).limit(1);

                    let row;
                    if (existing) {
                        [row] = await tx.update(ftthConnections).set({
                            ispConnectionId,
                            status: 'active',
                            customerName: existing.customerName ?? request.claimedName,
                            updatedAt: new Date(),
                        }).where(eq(ftthConnections.id, existing.id)).returning();
                    } else {
                        [row] = await tx.insert(ftthConnections).values({
                            userId: request.userId,
                            operatorId,
                            ispConnectionId,
                            status: 'active',
                            customerName: request.claimedName,
                            installationAddress: request.claimedAddress,
                        }).returning();
                    }

                    await tx.update(ftthIdRequests).set({
                        status: 'approved',
                        connectionId: row.id,
                        reviewedByAdminId: adminUserId,
                        reviewedAt: new Date(),
                    }).where(eq(ftthIdRequests.id, id));

                    return row;
                });

                await recordAudit({
                    entityType: 'ftth_connection',
                    entityId: connection.id,
                    action: 'ftth_isp_id_assigned',
                    toState: 'active',
                    changedBy: adminUserId,
                    metadata: { operatorId, ispConnectionId, idRequestId: id },
                });

                void NotificationService.notify(
                    request.userId,
                    'Your broadband account is linked',
                    `You can now recharge ${ispConnectionId} from the UniteFix app.`,
                    'ftth_id_assigned',
                    { connectionId: connection.id },
                );

                res.json({ success: true, message: 'Connection activated.', data: { connectionId: connection.id } });
            } catch (error) { next(error); }
        });

    app.post("/api/ftth/admin/id-requests/:id/reject", authenticateOperator, validateBody(rejectIdSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId, adminUserId } = (req as any).operator;
                const id = Number(req.params.id);
                const { reason } = req.body as z.infer<typeof rejectIdSchema>;

                const [request] = await db.select().from(ftthIdRequests)
                    .where(and(eq(ftthIdRequests.id, id), eq(ftthIdRequests.operatorId, operatorId))).limit(1);
                if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
                if (request.status !== 'pending') {
                    return res.status(409).json({ success: false, message: `This request is already ${request.status}.` });
                }

                await db.update(ftthIdRequests).set({
                    status: 'rejected',
                    rejectionReason: reason,
                    reviewedByAdminId: adminUserId,
                    reviewedAt: new Date(),
                }).where(eq(ftthIdRequests.id, id));

                void NotificationService.notify(
                    request.userId,
                    'Broadband account not linked',
                    reason,
                    'ftth_id_rejected',
                    {},
                );

                res.json({ success: true, message: 'Request rejected.' });
            } catch (error) { next(error); }
        });

    /** GET /api/ftth/admin/leads */
    app.get("/api/ftth/admin/leads", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const status = String(req.query.status ?? '');
            const conditions = [eq(ftthLeads.operatorId, operatorId)];
            if (['new', 'contacted', 'converted', 'closed'].includes(status)) {
                conditions.push(eq(ftthLeads.status, status as any));
            }

            const rows = await db.select().from(ftthLeads)
                .where(and(...conditions))
                .orderBy(desc(ftthLeads.createdAt));

            res.json({
                success: true,
                data: rows.map(r => ({ ...r, leadFee: r.leadFeePaise === null ? null : paiseToRupees(r.leadFeePaise) })),
            });
        } catch (error) { next(error); }
    });

    app.patch("/api/ftth/admin/leads/:id", authenticateOperator, validateBody(leadStatusSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId } = (req as any).operator;
                const id = Number(req.params.id);
                const { status, notes } = req.body as z.infer<typeof leadStatusSchema>;

                const [lead] = await db.select().from(ftthLeads)
                    .where(and(eq(ftthLeads.id, id), eq(ftthLeads.operatorId, operatorId))).limit(1);
                if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
                if (lead.status === 'converted') {
                    return res.status(409).json({ success: false, message: 'A converted lead cannot be moved back.' });
                }

                await db.update(ftthLeads).set({
                    status,
                    ...(notes !== undefined ? { notes } : {}),
                    updatedAt: new Date(),
                }).where(eq(ftthLeads.id, id));

                res.json({ success: true, message: `Lead marked ${status}.` });
            } catch (error) { next(error); }
        });

    /**
     * POST /api/ftth/admin/leads/:id/convert
     *
     * Creates the connection AND accrues the lead fee in one transaction. This is
     * the revenue line the earlier plan had no implementation for at all.
     */
    app.post("/api/ftth/admin/leads/:id/convert", authenticateOperator, validateBody(convertLeadSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId, adminUserId } = (req as any).operator;
                const id = Number(req.params.id);
                const { ispConnectionId } = req.body as z.infer<typeof convertLeadSchema>;

                const result = await FtthService.convertLead({
                    leadId: id, operatorId, ispConnectionId: ispConnectionId ?? null, adminUserId,
                });

                await recordAudit({
                    entityType: 'ftth_lead',
                    entityId: id,
                    action: 'ftth_lead_converted',
                    toState: 'converted',
                    changedBy: adminUserId,
                    metadata: {
                        operatorId,
                        connectionId: result.connection.id,
                        leadFeePaise: result.leadFeePaise,
                    },
                });

                res.json({
                    success: true,
                    message: `Lead converted. Acquisition fee ₹${paiseToRupees(result.leadFeePaise)} recorded.`,
                    data: { connectionId: result.connection.id },
                });
            } catch (error: any) {
                if (/already converted|not found/i.test(error?.message ?? '')) {
                    return res.status(409).json({ success: false, message: error.message });
                }
                next(error);
            }
        });

    /** GET /api/ftth/admin/recharges */
    app.get("/api/ftth/admin/recharges", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const rows = await db.select({
                id: ftthRecharges.id,
                planName: ftthRecharges.planName,
                speedMbps: ftthRecharges.speedMbps,
                durationMonths: ftthRecharges.durationMonths,
                durationDays: ftthRecharges.durationDays,
                operatorPayablePaise: ftthRecharges.operatorPayablePaise,
                totalPaise: ftthRecharges.totalPaise,
                status: ftthRecharges.status,
                periodStart: ftthRecharges.periodStart,
                periodEnd: ftthRecharges.periodEnd,
                fulfilledAt: ftthRecharges.fulfilledAt,
                createdAt: ftthRecharges.createdAt,
                ispConnectionId: ftthConnections.ispConnectionId,
                customerName: ftthConnections.customerName,
                customerPhone: ftthConnections.customerPhone,
                addonsTotalPaise: ftthRecharges.addonsTotalPaise,
            })
                .from(ftthRecharges)
                .innerJoin(ftthConnections, eq(ftthConnections.id, ftthRecharges.connectionId))
                .where(and(
                    eq(ftthConnections.operatorId, operatorId),
                    ne(ftthRecharges.status, 'created'),
                ))
                .orderBy(desc(ftthRecharges.createdAt))
                .limit(500);

            const { FtthReceiptService } = await import('../services/ftth-receipts.service');
            const receipts = await FtthReceiptService.numbersFor(rows.map(r => r.id));
            // When each was paid, from its ledger entry (read through nowFilledMs: the column is filled by now()).
            const { nowFilledMs } = await import('../lib/db-time');
            const paid = rows.length ? await db.select({ rechargeId: ftthOperatorLedger.rechargeId, ms: nowFilledMs(ftthOperatorLedger.createdAt) })
                .from(ftthOperatorLedger)
                .where(and(eq(ftthOperatorLedger.operatorId, operatorId), eq(ftthOperatorLedger.entryType, 'recharge_collected'),
                    inArray(ftthOperatorLedger.rechargeId, rows.map(r => r.id)))) : [];
            const paidAt = new Map(paid.map(p => [p.rechargeId, new Date(Number(p.ms)).toISOString()]));
            res.json({
                success: true,
                data: rows.map(r => ({
                    ...r,
                    durationLabel: durationLabel({ durationMonths: r.durationMonths, durationDays: r.durationDays }),
                    receiptNumber: receipts.get(r.id)?.number ?? null,
                    paidAt: paidAt.get(r.id) ?? null,
                    youReceive: paiseToRupees(r.operatorPayablePaise),
                    customerPaid: paiseToRupees(r.totalPaise),
                })),
            });
        } catch (error) { next(error); }
    });

    /**
     * GET /api/ftth/admin/recharges/:id/receipt
     *
     * The operator's receipt to its customer for a paid recharge, as a PDF:
     * a tax invoice (or bill of supply) in the operator's own series. Issued at
     * payment; a recharge from before receipts existed gets it here, once.
     */
    app.get("/api/ftth/admin/recharges/:id/receipt", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const id = parseInt(req.params.id, 10);
            if (!Number.isFinite(id)) return res.status(404).json({ success: false, message: 'Recharge not found.' });
            const { FtthReceiptService, ReceiptError } = await import('../services/ftth-receipts.service');
            const { TaxDocumentService } = await import('../services/tax-documents.service');
            const { renderTaxDocumentPdf } = await import('../services/tax-document-pdf');
            let doc;
            try {
                doc = await FtthReceiptService.ensure(id, { operatorId });
            } catch (e: any) {
                if (e instanceof ReceiptError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
                throw e;
            }
            const found = await TaxDocumentService.withLines(doc.id);
            if (!found) return res.status(404).json({ success: false, message: 'Receipt not found.' });
            const pdf = await renderTaxDocumentPdf(found.doc, found.lines);
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="${found.doc.number.replace(/\//g, '-')}.pdf"`);
            res.setHeader('X-Receipt-Number', found.doc.number);
            res.send(pdf);
        } catch (error) { next(error); }
    });

    /**
     * POST /api/ftth/admin/recharges/:id/fulfil
     * The operator confirming they applied the recharge in their own portal.
     */
    app.post("/api/ftth/admin/recharges/:id/fulfil", authenticateOperator,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { operatorId, adminUserId } = (req as any).operator;
                const id = Number(req.params.id);

                const [row] = await db.select({
                    id: ftthRecharges.id,
                    status: ftthRecharges.status,
                    planName: ftthRecharges.planName,
                    periodEnd: ftthRecharges.periodEnd,
                    userId: ftthConnections.userId,
                    ispConnectionId: ftthConnections.ispConnectionId,
                })
                    .from(ftthRecharges)
                    .innerJoin(ftthConnections, eq(ftthConnections.id, ftthRecharges.connectionId))
                    .where(and(eq(ftthRecharges.id, id), eq(ftthConnections.operatorId, operatorId)))
                    .limit(1);

                if (!row) return res.status(404).json({ success: false, message: 'Recharge not found' });
                if (row.status !== 'success') {
                    return res.status(409).json({ success: false, message: 'Only a paid recharge can be marked done.' });
                }

                await db.update(ftthRecharges)
                    .set({ fulfilledAt: new Date(), fulfilledByAdminId: adminUserId, updatedAt: new Date() })
                    .where(eq(ftthRecharges.id, id));

                if (row.userId) {
                    const validDateStr = row.periodEnd
                        ? new Date(row.periodEnd).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
                        : 'extended';
                    void NotificationService.notify(
                        row.userId,
                        'Broadband Recharge Complete',
                        `Your recharge of ${row.planName} for ${row.ispConnectionId ?? 'your connection'} is active till ${validDateStr}.`,
                        'ftth_recharge_fulfilled',
                        { rechargeId: id },
                    );
                }

                res.json({ success: true, message: 'Marked as done.' });
            } catch (error) { next(error); }
        });

    /**
     * POST /api/ftth/admin/customers/bulk-import, /api/admin/ftth/customers/bulk-import, /api/ftth/staff/customers/bulk-import
     * Universal Dynamic Excel/CSV Customer Roster Importer for Operators and Admins.
     */
    const handleBulkImport = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const operatorAuth = (req as any).operator;
            const body = req.body as z.infer<typeof bulkImportCustomersSchema>;

            // An operator imports into its own book only (operatorId from the login,
            // never the body). A STAFF login may name any operator, so it needs the
            // FTTH manage capability. Under /api/admin the access map already checks
            // that; the /api/ftth/admin and /api/ftth/staff paths are outside it, and
            // let any staff role — support, marketing — load customers into any
            // operator's book.
            if (!operatorAuth) {
                const caps = (req as any).admin?.capabilities as Set<string> | undefined;
                if (!caps?.has('ftth:manage')) {
                    return res.status(403).json({ success: false, code: 'CAPABILITY_REQUIRED', message: 'Your role does not allow you to change FTTH Operators.' });
                }
            }
            const targetOperatorId = operatorAuth?.operatorId || body.operatorId;

            if (!targetOperatorId) {
                return res.status(400).json({ success: false, message: 'operatorId is required for import' });
            }

            const result = await FtthService.bulkImportCustomers({
                operatorId: targetOperatorId,
                mappings: body.mappings,
                rows: body.rows,
            });

            res.json({
                success: true,
                data: result,
            });
        } catch (error) { next(error); }
    };

    app.post("/api/ftth/admin/customers/bulk-import", authenticateOperatorOrAdmin, validateBody(bulkImportCustomersSchema), handleBulkImport);
    app.post("/api/admin/ftth/customers/bulk-import", authenticateOperatorOrAdmin, validateBody(bulkImportCustomersSchema), handleBulkImport);
    app.post("/api/ftth/staff/customers/bulk-import", authenticateOperatorOrAdmin, validateBody(bulkImportCustomersSchema), handleBulkImport);

    /** GET /api/ftth/admin/ledger — running balance and entries. */
    app.get("/api/ftth/admin/ledger", authenticateOperator, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { operatorId } = (req as any).operator;
            const entries = await db.select().from(ftthOperatorLedger)
                .where(eq(ftthOperatorLedger.operatorId, operatorId))
                .orderBy(desc(ftthOperatorLedger.id))
                .limit(500);

            res.json({
                success: true,
                data: {
                    balance: paiseToRupees(await FtthService.operatorBalancePaise(operatorId)),
                    entries: entries.map(e => ({ ...e, amount: paiseToRupees(e.amountPaise) })),
                },
            });
        } catch (error) { next(error); }
    });

    // ==================== STAFF: SETTLEMENT ====================

    /**
     * POST /api/admin/ftth/operators/:id/settle
     * Records money actually remitted to an operator. Staff-side: the operator
     * cannot mark themselves paid.
     */
    app.post("/api/admin/ftth/operators/:id/settle", authenticateAdmin, requireSuperAdmin,
        validateBody(settlementSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                const actor = (req as any).admin as { userId: number; username: string };
                const { amountRupees, reference, note } = req.body as z.infer<typeof settlementSchema>;

                const [operator] = await db.select().from(ftthOperators).where(eq(ftthOperators.id, id)).limit(1);
                if (!operator) return res.status(404).json({ success: false, message: 'Operator not found' });

                const entry = await FtthService.recordLedgerEntry({
                    operatorId: id,
                    entryType: 'settlement_paid',
                    amountPaise: -rupeesToPaise(amountRupees),
                    description: note || `Settlement — ${reference}`,
                    createdByAdminId: actor.userId,
                    metadata: { reference },
                });

                await recordAudit({
                    entityType: 'ftth_operator',
                    entityId: id,
                    action: 'ftth_settlement_recorded',
                    changedBy: actor.userId,
                    metadata: { amountRupees, reference },
                });

                res.json({
                    success: true,
                    message: `₹${amountRupees} settlement recorded.`,
                    data: { balance: paiseToRupees(entry?.balanceAfterPaise ?? 0) },
                });
            } catch (error) { next(error); }
        });

    /**
     * PATCH /api/admin/ftth/operators/:id
     *
     * Edit an operator's details and commercial terms AFTER approval. Terms get
     * renegotiated; freezing them at approval time would mean the only way to
     * change a lead fee is a database edit.
     *
     * Notably absent: `status` and `adminUserId`. Status moves through
     * /status so admin_users.is_active stays in step, and the login link is set
     * once at approval.
     */
    app.patch("/api/admin/ftth/operators/:id", authenticateAdmin, requireSuperAdmin,
        validateBody(operatorEditSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                if (!Number.isInteger(id)) {
                    return res.status(400).json({ success: false, message: 'Invalid operator id' });
                }

                const actor = (req as any).admin as { userId: number; username: string };
                const body = req.body as z.infer<typeof operatorEditSchema>;

                const [operator] = await db.select().from(ftthOperators)
                    .where(eq(ftthOperators.id, id)).limit(1);
                if (!operator) return res.status(404).json({ success: false, message: 'Operator not found' });

                // The operator's email is also their login email, and admin_users
                // enforces uniqueness across ALL admin accounts.
                if (body.contactEmail && body.contactEmail !== operator.contactEmail && operator.adminUserId) {
                    const [clash] = await db.select({ id: adminUsers.id }).from(adminUsers)
                        .where(and(
                            eq(adminUsers.email, body.contactEmail),
                            ne(adminUsers.id, operator.adminUserId),
                        )).limit(1);
                    if (clash) {
                        return res.status(409).json({
                            success: false,
                            message: 'Another admin account already uses that email address.',
                        });
                    }
                }

                const changes: Record<string, unknown> = { updatedAt: new Date() };
                const audited: Record<string, unknown> = {};

                const set = (key: string, value: unknown, from: unknown) => {
                    changes[key] = value;
                    if (value !== from) audited[key] = { from, to: value };
                };

                if (body.companyName !== undefined) set('companyName', body.companyName, operator.companyName);
                if (body.legalName !== undefined) set('legalName', body.legalName, operator.legalName);
                if (body.gstin !== undefined) set('gstin', body.gstin, operator.gstin);
                if (body.contactName !== undefined) set('contactName', body.contactName, operator.contactName);
                if (body.contactEmail !== undefined) set('contactEmail', body.contactEmail, operator.contactEmail);
                if (body.contactPhone !== undefined) set('contactPhone', body.contactPhone, operator.contactPhone);
                if (body.logoUrl !== undefined) set('logoUrl', body.logoUrl, operator.logoUrl);
                if (body.brandColor !== undefined) set('brandColor', body.brandColor, operator.brandColor);
                if (body.leadFeeRupees !== undefined) {
                    set('leadFeePaise',
                        body.leadFeeRupees === null ? null : rupeesToPaise(body.leadFeeRupees),
                        operator.leadFeePaise);
                }
                if (body.convenienceFeeRupees !== undefined) {
                    set('convenienceFeePaise',
                        body.convenienceFeeRupees === null ? null : rupeesToPaise(body.convenienceFeeRupees),
                        operator.convenienceFeePaise);
                }

                const [updated] = await withTransaction(async (tx) => {
                    const rows = await tx.update(ftthOperators).set(changes as any)
                        .where(eq(ftthOperators.id, id)).returning();

                    // Keep the login email in step, or the operator's own
                    // /api/admin/me lookup and any password reset would target a
                    // stale address.
                    if (body.contactEmail && operator.adminUserId) {
                        await tx.update(adminUsers)
                            .set({ email: body.contactEmail, updatedAt: new Date() })
                            .where(eq(adminUsers.id, operator.adminUserId));
                    }
                    return rows;
                });

                if (Object.keys(audited).length) {
                    await recordAudit({
                        entityType: 'ftth_operator',
                        entityId: id,
                        action: 'ftth_operator_updated',
                        changedBy: actor.userId,
                        metadata: { companyName: operator.companyName, changes: audited },
                    });
                    logger.info('[FTTH] Operator updated', {
                        operatorId: id, by: actor.username, fields: Object.keys(audited),
                    });
                }

                res.json({
                    success: true,
                    message: 'Operator updated.',
                    data: {
                        ...updated,
                        leadFee: toRupees(updated.leadFeePaise),
                        convenienceFee: toRupees(updated.convenienceFeePaise),
                    },
                });
            } catch (error) { next(error); }
        });

    /**
     * POST /api/admin/ftth/operators/:id/reset-password
     *
     * Operators phone UniteFix when they are locked out — there is no self-serve
     * reset for them, and without this the only recovery is a DB edit. The new
     * password is shown once and never stored in plaintext.
     */
    app.post("/api/admin/ftth/operators/:id/reset-password", authenticateAdmin, requireSuperAdmin,
        validateBody(resetPasswordSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                const actor = (req as any).admin as { userId: number; username: string };
                const { password } = req.body as z.infer<typeof resetPasswordSchema>;

                const [operator] = await db.select().from(ftthOperators)
                    .where(eq(ftthOperators.id, id)).limit(1);
                if (!operator) return res.status(404).json({ success: false, message: 'Operator not found' });
                if (!operator.adminUserId) {
                    return res.status(409).json({
                        success: false,
                        message: 'This operator has no login yet. Approve the application first.',
                    });
                }

                const generated = password ? null : crypto.randomBytes(12).toString('base64url');
                const plain = password ?? generated!;
                await db.update(adminUsers)
                    .set({ password: await bcrypt.hash(plain, 10), updatedAt: new Date() })
                    .where(eq(adminUsers.id, operator.adminUserId));

                await recordAudit({
                    entityType: 'ftth_operator',
                    entityId: id,
                    action: 'ftth_operator_password_reset',
                    changedBy: actor.userId,
                    metadata: { companyName: operator.companyName, generated: generated !== null },
                });

                logger.warn('[FTTH] Operator password reset', {
                    operatorId: id, companyName: operator.companyName, by: actor.username,
                });

                res.json({
                    success: true,
                    message: 'Password reset.',
                    data: { temporaryPassword: generated },
                });
            } catch (error) { next(error); }
        });

    /**
     * PUT /api/admin/ftth/operators/:id/coverage
     * Staff can edit coverage on an operator's behalf — most ISPs will phone
     * rather than open the portal.
     */
    app.put("/api/admin/ftth/operators/:id/coverage", authenticateAdmin, requireSuperAdmin,
        validateBody(coverageSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                const actor = (req as any).admin as { userId: number };
                const wanted = Array.from(new Set((req.body as z.infer<typeof coverageSchema>).pincodes));

                const [operator] = await db.select({ id: ftthOperators.id, companyName: ftthOperators.companyName })
                    .from(ftthOperators).where(eq(ftthOperators.id, id)).limit(1);
                if (!operator) return res.status(404).json({ success: false, message: 'Operator not found' });

                if (wanted.length) {
                    const known = await db.select({ pincode: serviceablePincodes.pincode })
                        .from(serviceablePincodes).where(inArray(serviceablePincodes.pincode, wanted));
                    const knownSet = new Set(known.map(k => k.pincode));
                    const unknown = wanted.filter(p => !knownSet.has(p));
                    if (unknown.length) {
                        return res.status(400).json({
                            success: false,
                            message: `Not serviceable pincodes: ${unknown.join(', ')}`,
                            unserviceablePincodes: unknown,
                        });
                    }
                }

                await withTransaction(async (tx) => {
                    await tx.delete(ftthOperatorPincodes).where(eq(ftthOperatorPincodes.operatorId, id));
                    if (wanted.length) {
                        await tx.insert(ftthOperatorPincodes)
                            .values(wanted.map(pincode => ({ operatorId: id, pincode })));
                    }
                });

                await recordAudit({
                    entityType: 'ftth_operator',
                    entityId: id,
                    action: 'ftth_operator_coverage_updated',
                    changedBy: actor.userId,
                    metadata: { companyName: operator.companyName, pincodes: wanted },
                });

                res.json({ success: true, message: `Coverage saved (${wanted.length} pincode${wanted.length === 1 ? '' : 's'}).` });
            } catch (error) { next(error); }
        });

    /**
     * GET /api/admin/ftth/operators/:id/activity
     *
     * Staff oversight of one operator: catalogue, customers, leads, recharges
     * and statement in a single call.
     *
     * READ-ONLY on purpose. Staff can see an operator's prices but not edit them
     * — repricing someone else's product on their behalf is a liability, not a
     * convenience, and every plan edit must be attributable to the operator who
     * made it. Fixing a bad price is a phone call, not a button.
     */
    app.get("/api/admin/ftth/operators/:id/activity", authenticateAdmin,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const id = Number(req.params.id);
                if (!Number.isInteger(id)) {
                    return res.status(400).json({ success: false, message: 'Invalid operator id' });
                }

                const [operator] = await db.select({ id: ftthOperators.id }).from(ftthOperators)
                    .where(eq(ftthOperators.id, id)).limit(1);
                if (!operator) return res.status(404).json({ success: false, message: 'Operator not found' });

                const [plans, connections, leads, recharges, ledger] = await Promise.all([
                    db.select().from(ftthPlans)
                        .where(and(eq(ftthPlans.operatorId, id), isNull(ftthPlans.deletedAt)))
                        .orderBy(asc(ftthPlans.speedMbps), asc(ftthPlans.durationMonths), asc(ftthPlans.durationDays)),

                    db.select({
                        id: ftthConnections.id,
                        ispConnectionId: ftthConnections.ispConnectionId,
                        status: ftthConnections.status,
                        validTill: ftthConnections.validTill,
                        customerName: ftthConnections.customerName,
                        userPhone: users.phone,
                        planName: ftthPlans.name,
                    })
                        .from(ftthConnections)
                        .leftJoin(users, eq(users.id, ftthConnections.userId))
                        .leftJoin(ftthPlans, eq(ftthPlans.id, ftthConnections.currentPlanId))
                        .where(eq(ftthConnections.operatorId, id))
                        .orderBy(desc(ftthConnections.createdAt))
                        .limit(200),

                    db.select().from(ftthLeads)
                        .where(eq(ftthLeads.operatorId, id))
                        .orderBy(desc(ftthLeads.createdAt))
                        .limit(200),

                    db.select({
                        id: ftthRecharges.id,
                        planName: ftthRecharges.planName,
                        totalPaise: ftthRecharges.totalPaise,
                        operatorPayablePaise: ftthRecharges.operatorPayablePaise,
                        platformRevenuePaise: ftthRecharges.platformRevenuePaise,
                        status: ftthRecharges.status,
                        periodEnd: ftthRecharges.periodEnd,
                        fulfilledAt: ftthRecharges.fulfilledAt,
                        createdAt: ftthRecharges.createdAt,
                        ispConnectionId: ftthConnections.ispConnectionId,
                    })
                        .from(ftthRecharges)
                        .innerJoin(ftthConnections, eq(ftthConnections.id, ftthRecharges.connectionId))
                        .where(and(eq(ftthConnections.operatorId, id), ne(ftthRecharges.status, 'created')))
                        .orderBy(desc(ftthRecharges.createdAt))
                        .limit(200),

                    db.select().from(ftthOperatorLedger)
                        .where(eq(ftthOperatorLedger.operatorId, id))
                        .orderBy(desc(ftthOperatorLedger.id))
                        .limit(200),
                ]);

                const successful = recharges.filter(r => r.status === 'success');

                res.json({
                    success: true,
                    data: {
                        plans: plans.map(planView),
                        connections,
                        leads: leads.map(l => ({
                            ...l, leadFee: l.leadFeePaise === null ? null : paiseToRupees(l.leadFeePaise),
                        })),
                        recharges: recharges.map(r => ({
                            ...r,
                            customerPaid: paiseToRupees(r.totalPaise),
                            operatorShare: paiseToRupees(r.operatorPayablePaise),
                            unitefixShare: paiseToRupees(r.platformRevenuePaise),
                        })),
                        ledger: ledger.map(e => ({ ...e, amount: paiseToRupees(e.amountPaise) })),
                        // What UniteFix has actually earned here, which is the
                        // number a super_admin is really looking for.
                        summary: {
                            balance: paiseToRupees(await FtthService.operatorBalancePaise(id)),
                            activePlans: plans.filter(p => p.isActive).length,
                            connections: connections.length,
                            activeConnections: connections.filter(cn => cn.status === 'active').length,
                            openLeads: leads.filter(l => l.status === 'new' || l.status === 'contacted').length,
                            convertedLeads: leads.filter(l => l.status === 'converted').length,
                            successfulRecharges: successful.length,
                            grossCollected: paiseToRupees(successful.reduce((s, r) => s + r.totalPaise, 0)),
                            unitefixRevenue: paiseToRupees(
                                successful.reduce((s, r) => s + r.platformRevenuePaise, 0)
                                + leads.filter(l => l.status === 'converted')
                                    .reduce((s, l) => s + (l.leadFeePaise ?? 0), 0),
                            ),
                            awaitingFulfilment: successful.filter(r => !r.fulfilledAt).length,
                        },
                    },
                });
            } catch (error) { next(error); }
        });

    /** GET /api/admin/ftth/ledger — every operator's balance, for UniteFix. */
    app.get("/api/admin/ftth/ledger", authenticateAdmin, async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const rows = await db.select({
                operatorId: ftthOperators.id,
                companyName: ftthOperators.companyName,
                status: ftthOperators.status,
                balancePaise: sql<number>`COALESCE((
                    SELECT balance_after_paise FROM ${ftthOperatorLedger} l
                    WHERE l.operator_id = ${ftthOperators.id}
                    ORDER BY l.id DESC LIMIT 1
                ), 0)::int`,
            }).from(ftthOperators).orderBy(asc(ftthOperators.companyName));

            res.json({
                success: true,
                data: rows.map(r => ({ ...r, balance: paiseToRupees(r.balancePaise) })),
            });
        } catch (error) { next(error); }
    });

    // ==================== CUSTOMER (MOBILE) ====================

    /**
     * GET /api/ftth/operators
     *
     * Only operators covering the CALLER'S pincode. With one operator you can
     * list everyone; at fifteen across the district, offering a customer in
     * Yellapur an ISP that only wires Karwar is worse than showing nothing.
     */
    app.get("/api/ftth/operators", authenticateToken as any, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const userId = (req as any).user.userId;
            const pincode = await customerPincode(userId, req.query.pincode);
            if (!pincode) {
                return res.json({ success: true, data: [], meta: { reason: 'NO_PINCODE' } });
            }
            // Covering this pincode, in an area UniteFix has switched on, run by an active partner.
            const rows = await operatorsServing(pincode);
            res.json({ success: true, data: rows, meta: { pincode } });
        } catch (error) { next(error); }
    });

    /**
     * GET /api/ftth/operators/:id/plans
     *
     * Returned GROUPED BY SPEED, because that is how the app has to render it:
     * pick a speed, then pick from the durations that speed is actually sold at.
     * The matrix is sparse by design (§3.3) — a client that assumes every
     * duration exists at every speed will offer combinations nobody can buy.
     */
    app.get("/api/ftth/operators/:id/plans", authenticateToken as any, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const operatorId = Number(req.params.id);
            if (!Number.isInteger(operatorId)) {
                return res.status(400).json({ success: false, message: 'Invalid operator id' });
            }

            // Only an operator serving the customer's area, or one they already have a connection with.
            const allowed = await operatorForCustomer((req as any).user.userId, operatorId, req.query.pincode);
            if (!allowed.operator) {
                const [op] = await db.select({ companyName: ftthOperators.companyName }).from(ftthOperators).where(eq(ftthOperators.id, operatorId)).limit(1);
                return notForCustomer(res, allowed.reason, op?.companyName);
            }

            const rows = await db.select().from(ftthPlans)
                .where(and(eq(ftthPlans.operatorId, operatorId), eq(ftthPlans.isActive, true), isNull(ftthPlans.deletedAt)))
                .orderBy(asc(ftthPlans.speedMbps), asc(ftthPlans.durationMonths), asc(ftthPlans.durationDays));

            // Partner earnings: a percentage fee depends on each plan's amount, so it is worked out per plan below.
            const { PartnerFees } = await import('../services/partner-fees.service');
            const feeRate = await PartnerFees.resolve('ftth_convenience', { ftthOperatorId: operatorId });

            // Every add-on for every plan in one query rather than one per plan —
            // the recharge screen renders the whole speed × duration matrix, and
            // a query per cell would be dozens of round trips to draw one screen.
            const planIds = rows.map(p => p.id);
            const linkRows = planIds.length
                ? await db.select().from(ftthPlanAddons)
                    .where(and(
                        inArray(ftthPlanAddons.planId, planIds),
                        eq(ftthPlanAddons.isActive, true),
                    ))
                    .orderBy(asc(ftthPlanAddons.sortOrder), asc(ftthPlanAddons.id))
                : [];

            // ...and one more for the catalogue rows behind them. Then the same
            // resolver quote() uses, so the card and the charge cannot disagree.
            const catalogIds = Array.from(new Set(
                linkRows.map(l => l.catalogId).filter((x): x is number => x !== null),
            ));
            const catalogRows = catalogIds.length
                ? await db.select().from(ftthAddonCatalog).where(inArray(ftthAddonCatalog.id, catalogIds))
                : [];
            const catalogById = new Map(catalogRows.map(c => [c.id, c]));

            const linksByPlan = new Map<number, typeof linkRows>();
            for (const l of linkRows) {
                const list = linksByPlan.get(l.planId) ?? [];
                list.push(l);
                linksByPlan.set(l.planId, list);
            }

            const bySpeed = new Map<number, any[]>();
            for (const p of rows) {
                const list = bySpeed.get(p.speedMbps) ?? [];
                const addons = (linksByPlan.get(p.id) ?? [])
                    .filter(l => l.catalogId === null || catalogById.get(l.catalogId)?.isActive)
                    .map(l => resolveAddon(
                        l, l.catalogId !== null ? catalogById.get(l.catalogId) ?? null : null, p.durationMonths,
                    ));
                // `payable` is what it costs with nothing optional chosen — the
                // figure the card shows before anyone opens it. Mandatory extras
                // are in it because they are not a choice; optional ones are not,
                // because quoting a price nobody has agreed to would overstate it.
                const mandatoryPaise = addons
                    .filter(a => !a.isOptional)
                    .reduce((sum, a) => sum + a.amountPaise, 0);
                const legacyDesc = new Map((linksByPlan.get(p.id) ?? []).map(l => [l.id, l.description]));
                list.push({
                    ...planView(p),
                    addons: addons.map(a => ({
                        id: a.id,
                        catalogId: a.catalogId,
                        label: a.label,
                        kind: a.kind,
                        amount: paiseToRupees(a.amountPaise),
                        // How the amount was arrived at, so the app can print
                        // "₹118 × 12 months" rather than an unexplained ₹1,416.
                        unitAmount: paiseToRupees(a.unitPaise),
                        pricingBasis: a.pricingBasis,
                        months: a.months,
                        isOptional: a.isOptional,
                        exclusiveGroup: a.exclusiveGroup,
                        description: a.catalogId !== null
                            ? (catalogById.get(a.catalogId)?.description ?? null)
                            : (legacyDesc.get(a.id) ?? null),
                    })),
                    mandatoryAddonsTotal: paiseToRupees(mandatoryPaise),
                    convenienceFee: paiseToRupees(PartnerFees.amount(feeRate.rule, p.listPricePaise - p.discountPaise + mandatoryPaise)),
                    payable: paiseToRupees(
                        p.listPricePaise - p.discountPaise + mandatoryPaise + PartnerFees.amount(feeRate.rule, p.listPricePaise - p.discountPaise + mandatoryPaise),
                    ),
                });
                bySpeed.set(p.speedMbps, list);
            }

            res.json({
                success: true,
                data: {
                    speeds: Array.from(bySpeed.entries())
                        .sort((a, b) => a[0] - b[0])
                        .map(([speedMbps, plans]) => ({ speedMbps, plans })),
                },
            });
        } catch (error) { next(error); }
    });

    /** GET /api/ftth/connections — the caller's connections. Plural by design. */
    app.get("/api/ftth/connections", authenticateToken as any, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const userId = (req as any).user.userId;

            const rows = await db.select({
                id: ftthConnections.id,
                operatorId: ftthConnections.operatorId,
                operatorName: ftthOperators.companyName,
                logoUrl: ftthOperators.logoUrl,
                brandColor: ftthOperators.brandColor,
                ispConnectionId: ftthConnections.ispConnectionId,
                status: ftthConnections.status,
                validTill: ftthConnections.validTill,
                planName: ftthPlans.name,
                speedMbps: ftthPlans.speedMbps,
            })
                .from(ftthConnections)
                .innerJoin(ftthOperators, eq(ftthOperators.id, ftthConnections.operatorId))
                .leftJoin(ftthPlans, eq(ftthPlans.id, ftthConnections.currentPlanId))
                .where(eq(ftthConnections.userId, userId))
                .orderBy(desc(ftthConnections.createdAt));

            const pendingIdRequests = await db.select({
                id: ftthIdRequests.id,
                operatorId: ftthIdRequests.operatorId,
                operatorName: ftthOperators.companyName,
                status: ftthIdRequests.status,
                rejectionReason: ftthIdRequests.rejectionReason,
                createdAt: ftthIdRequests.createdAt,
            })
                .from(ftthIdRequests)
                .innerJoin(ftthOperators, eq(ftthOperators.id, ftthIdRequests.operatorId))
                .where(and(eq(ftthIdRequests.userId, userId), eq(ftthIdRequests.status, 'pending')));

            const pendingLeads = await db.select({
                id: ftthLeads.id,
                operatorId: ftthLeads.operatorId,
                operatorName: ftthOperators.companyName,
                status: ftthLeads.status,
                createdAt: ftthLeads.createdAt,
            })
                .from(ftthLeads)
                .innerJoin(ftthOperators, eq(ftthOperators.id, ftthLeads.operatorId))
                .where(and(eq(ftthLeads.userId, userId), ne(ftthLeads.status, 'converted')));

            const now = Date.now();
            res.json({
                success: true,
                data: {
                    connections: rows.map(r => ({
                        ...r,
                        // IST days, counting today — the same count as the renewal reminders.
                        daysRemaining: r.validTill ? daysLeftIst(r.validTill) : null,
                        isExpired: r.validTill ? r.validTill.getTime() < now : false,
                    })),
                    pendingIdRequests,
                    pendingLeads,
                },
            });
        } catch (error) { next(error); }
    });

    /**
     * POST /api/ftth/customers/lookup
     *
     * Look up an active customer connection under an operator by ISP connection ID or phone.
     */
    app.post("/api/ftth/customers/lookup", mobileLimiter, authenticateToken as any, validateBody(customerLookupSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const userId = (req as any).user?.userId ?? null;
                const { operatorId, query } = req.body as z.infer<typeof customerLookupSchema>;

                const { operator, reason } = await operatorForCustomer(userId, operatorId);
                if (!operator) return notForCustomer(res, reason);

                const result = await FtthService.lookupCustomerConnection({
                    operatorId,
                    query,
                    authUserId: userId,
                });

                if (!result.exists) {
                    return res.json({
                        success: true,
                        exists: false,
                        message: `No active connection found with ID or Phone "${query}" under ${operator.companyName}.`,
                    });
                }

                // Found, but not the caller's. A 409 with the reason: app builds
                // before this showed the server's message on a failed lookup,
                // and would otherwise open a recharge that could only fail.
                if (result.access !== 'mine') {
                    return res.status(409).json({
                        success: false,
                        code: result.access === 'other_member' ? 'NOT_YOUR_CONNECTION' : result.access === 'other_number' ? 'REGISTERED_TO_OTHER_NUMBER' : 'MEMBER_HAS_CONNECTION',
                        message: result.message,
                        data: result.connection,
                    });
                }

                res.json({
                    success: true,
                    exists: true,
                    data: result.connection,
                });
            } catch (error) { next(error); }
        });

    /** POST /api/ftth/leads — "I want a new connection". */
    app.post("/api/ftth/leads", mobileLimiter, authenticateToken as any, validateBody(leadSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const userId = (req as any).user.userId;
                const body = req.body as z.infer<typeof leadSchema>;

                // Only an operator that serves the address's pincode can be asked for a new connection there.
                const { operator, reason } = await operatorForCustomer(userId, body.operatorId, body.pincode);
                if (!operator) return notForCustomer(res, reason);

                // One open lead per operator, so a customer tapping twice does not
                // create two rows the operator has to reconcile by phone.
                const [open] = await db.select({ id: ftthLeads.id }).from(ftthLeads)
                    .where(and(
                        eq(ftthLeads.userId, userId),
                        eq(ftthLeads.operatorId, body.operatorId),
                        inArray(ftthLeads.status, ['new', 'contacted']),
                    )).limit(1);
                if (open) {
                    return res.status(409).json({
                        success: false,
                        message: `${operator.companyName} already has your request and will call you.`,
                    });
                }

                const [lead] = await db.insert(ftthLeads).values({
                    userId,
                    operatorId: body.operatorId,
                    name: body.name,
                    phone: body.phone,
                    address: body.address,
                    pincode: body.pincode,
                    notes: body.notes ?? null,
                    status: 'new',
                }).returning();

                logger.info('[FTTH] New connection lead', { leadId: lead.id, operatorId: body.operatorId });

                res.status(201).json({
                    success: true,
                    message: `${operator.companyName} will contact you shortly.`,
                    data: { leadId: lead.id },
                });
            } catch (error) { next(error); }
        });

    /** POST /api/ftth/id-requests — "I'm already their customer". */
    app.post("/api/ftth/id-requests", mobileLimiter, authenticateToken as any, validateBody(idRequestSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const userId = (req as any).user.userId;
                const body = req.body as z.infer<typeof idRequestSchema>;

                const { operator, reason } = await operatorForCustomer(userId, body.operatorId);
                if (!operator) return notForCustomer(res, reason);

                const [existing] = await db.select({ id: ftthConnections.id, ispConnectionId: ftthConnections.ispConnectionId })
                    .from(ftthConnections)
                    .where(and(eq(ftthConnections.userId, userId), eq(ftthConnections.operatorId, body.operatorId)))
                    .limit(1);
                if (existing?.ispConnectionId) {
                    return res.status(409).json({
                        success: false,
                        message: 'Your account with this operator is already linked.',
                    });
                }

                const [pending] = await db.select({ id: ftthIdRequests.id }).from(ftthIdRequests)
                    .where(and(
                        eq(ftthIdRequests.userId, userId),
                        eq(ftthIdRequests.operatorId, body.operatorId),
                        eq(ftthIdRequests.status, 'pending'),
                    )).limit(1);
                if (pending) {
                    return res.status(409).json({ success: false, message: 'Your request is already under review.' });
                }

                const [row] = await db.insert(ftthIdRequests).values({
                    userId,
                    operatorId: body.operatorId,
                    claimedName: body.claimedName,
                    claimedPhone: body.claimedPhone,
                    claimedAddress: body.claimedAddress ?? null,
                    claimedIspId: body.claimedIspId ?? null,
                    status: 'pending',
                }).returning();

                res.status(201).json({
                    success: true,
                    message: `${operator.companyName} will verify your details and link your account.`,
                    data: { requestId: row.id },
                });
            } catch (error) { next(error); }
        });

    /**
     * POST /api/ftth/recharges/initiate
     *
     * Guards, in order: the connection is the caller's and usable; the plan
     * belongs to the connection's operator; no order is already open; and the
     * early-renewal window is respected — without that last one a customer can
     * stack twelve recharges in a row.
     */
    app.post("/api/ftth/recharges/initiate", mobileLimiter, authenticateToken as any, validateBody(initiateSchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const userId = (req as any).user.userId;
                const { connectionId, planId, addonIds } = req.body as z.infer<typeof initiateSchema>;

                const [connection] = await db.select().from(ftthConnections)
                    .where(and(eq(ftthConnections.id, connectionId), eq(ftthConnections.userId, userId)))
                    .limit(1);
                if (!connection) {
                    // It exists but is not linked to this account: say so, and how
                    // to fix it. "Connection not found" sent customers in circles.
                    const [elsewhere] = await db.select({ operatorId: ftthConnections.operatorId })
                        .from(ftthConnections).where(eq(ftthConnections.id, connectionId)).limit(1);
                    if (elsewhere) {
                        const [op] = await db.select({ name: ftthOperators.companyName }).from(ftthOperators).where(eq(ftthOperators.id, elsewhere.operatorId)).limit(1);
                        return res.status(403).json({
                            success: false,
                            code: 'NOT_YOUR_CONNECTION',
                            // No digits of the number here: a connection id alone must not reveal them.
                            message: `This connection is linked to another mobile number. Sign in with that number to recharge it, or ask ${op?.name ?? 'your broadband provider'} to move it to your number.`,
                        });
                    }
                    return res.status(404).json({ success: false, message: 'Connection not found' });
                }

                if (!connection.ispConnectionId) {
                    return res.status(409).json({
                        success: false,
                        code: 'AWAITING_ISP_ID',
                        message: 'Your operator has not linked your account yet. You can recharge once they do.',
                    });
                }
                if (connection.status === 'closed') {
                    return res.status(409).json({ success: false, message: 'This connection is closed.' });
                }

                const operator = await activeOperator(connection.operatorId);
                if (!operator) {
                    return res.status(409).json({ success: false, message: 'This operator is not accepting recharges right now.' });
                }

                // The plan must belong to THIS connection's operator. Without this
                // a customer could pay operator A's cheap price against operator
                // B's connection.
                const [plan] = await db.select().from(ftthPlans)
                    .where(and(
                        eq(ftthPlans.id, planId),
                        eq(ftthPlans.operatorId, connection.operatorId),
                        eq(ftthPlans.isActive, true),
                    )).limit(1);
                if (!plan) return res.status(404).json({ success: false, message: 'Plan not available' });

                // An order already open on this connection. Within a minute it is
                // a double tap — refuse. Older, it is a payment sheet the customer
                // closed: it used to block them for up to 45 minutes (until the
                // abandoned-recharge sweep). Close it and start afresh — a payment
                // that still lands on it is applied all the same (applyCapture
                // takes a late capture on a failed row).
                const open = await db.select({ id: ftthRecharges.id, ageMs: sql<number>`(extract(epoch from now()) * 1000 - ${nowFilledMs(ftthRecharges.createdAt)})::float8` })
                    .from(ftthRecharges)
                    .where(and(
                        eq(ftthRecharges.connectionId, connectionId),
                        inArray(ftthRecharges.status, ['created', 'pending']),
                    ))
                    .orderBy(desc(ftthRecharges.id));
                if (open.some(o => Number(o.ageMs) < 60_000)) {
                    return res.status(409).json({
                        success: false,
                        code: 'RECHARGE_IN_PROGRESS',
                        message: 'A recharge is already in progress. Please wait a minute and try again.',
                    });
                }
                for (const o of open) {
                    await FtthService.markFailed({ rechargeId: o.id, reason: 'Superseded by a new attempt' });
                }

                const windowDays = parseInt(
                    (await configService.get<string>('FTTH_CONFIG.EARLY_RENEWAL_WINDOW_DAYS')) || '15', 10,
                );
                if (connection.validTill) {
                    const daysLeft = Math.ceil((connection.validTill.getTime() - Date.now()) / 86_400_000);
                    if (daysLeft > windowDays) {
                        return res.status(409).json({
                            success: false,
                            code: 'TOO_EARLY',
                            message: `You still have ${daysLeft} days left. You can renew within ${windowDays} days of expiry.`,
                        });
                    }
                }

                const [user] = await db.select({
                    username: users.username, email: users.email, phone: users.phone,
                }).from(users).where(eq(users.id, userId)).limit(1);

                const order = await FtthService.initiateRecharge({
                    connection, plan,
                    customer: { name: user?.username, email: user?.email, phone: user?.phone },
                    selectedAddonIds: addonIds ?? [],
                    paidByUserId: userId,
                    cashfree: (await import('../services/app-pay.service')).AppPay.useCashfree(req, 'app_ftth'),
                });

                res.json({
                    success: true,
                    data: {
                        rechargeId: order.rechargeId,
                        razorpayOrderId: order.razorpayOrderId,
                        razorpayKeyId: order.razorpayKeyId,
                        ...(order.cashfree ? { cashfree: order.cashfree } : {}),
                        amount: paiseToRupees(order.amountPaise),
                        breakdown: {
                            planPrice: paiseToRupees(order.quote.listPricePaise),
                            discount: paiseToRupees(order.quote.discountPaise),
                            // One line per extra, so the confirmation screen can
                            // show the same itemisation the customer agreed to.
                            addons: order.quote.addons.map(a => ({
                                id: a.id,
                                label: a.label,
                                kind: a.kind,
                                amount: paiseToRupees(a.amountPaise),
                                isOptional: a.isOptional,
                            })),
                            addonsTotal: paiseToRupees(order.quote.addonsTotalPaise),
                            convenienceFee: paiseToRupees(order.quote.convenienceFeePaise),
                            total: paiseToRupees(order.quote.totalPaise),
                        },
                        customer: order.customer,
                    },
                });
            } catch (error: any) {
                // A selection the plan's rules refuse (two from one exclusive
                // group). The customer's mistake, phrased for the customer.
                if (error instanceof AddonSelectionError) {
                    return res.status(400).json({ success: false, code: error.code, message: error.message });
                }
                if (/Razorpay credentials/i.test(error?.message ?? '')) {
                    return res.status(503).json({ success: false, message: 'Payments are unavailable right now.' });
                }
                next(error);
            }
        });

    /**
     * POST /api/ftth/recharges/verify
     *
     * The mobile SDK's optimistic callback. It is NOT the settlement path —
     * kill the app after paying and this never fires. The Razorpay webhook is,
     * and both land on the same idempotent FtthService.applyCapture.
     */
    app.post("/api/ftth/recharges/verify", authenticateToken as any, validateBody(verifySchema),
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const userId = (req as any).user.userId;
                if ('cf_order_id' in req.body) {
                    // Cashfree: the recharge must be the caller's; settled only if Cashfree says paid.
                    const cfOrderId = String(req.body.cf_order_id);
                    const [mine] = await db.select({ id: ftthRecharges.id, userId: ftthConnections.userId })
                        .from(ftthRecharges).innerJoin(ftthConnections, eq(ftthConnections.id, ftthRecharges.connectionId))
                        .where(eq(ftthRecharges.razorpayOrderId, cfOrderId)).limit(1);
                    if (!mine) return res.status(404).json({ success: false, message: 'Recharge not found' });
                    if (mine.userId !== userId) return res.status(403).json({ success: false, message: 'This recharge is not yours' });
                    const { AppPay } = await import('../services/app-pay.service');
                    const s = await AppPay.settle(cfOrderId);
                    if (!s) return res.status(409).json({ success: false, code: 'PENDING', message: 'We have not received this payment yet. If money left your account, your recharge will show within a few minutes.' });
                    const result = await FtthService.applyCapture({ razorpayOrderId: cfOrderId, razorpayPaymentId: s.paymentId, rechargeId: mine.id });
                    const [now] = await db.select({ periodEnd: ftthRecharges.periodEnd, status: ftthRecharges.status }).from(ftthRecharges).where(eq(ftthRecharges.id, mine.id)).limit(1);
                    return res.json({ success: true, message: result.applied ? 'Recharge successful' : 'Payment already recorded',
                        data: { rechargeId: mine.id, validTill: now?.periodEnd, status: now?.status } });
                }
                const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
                    req.body as { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string };

                const secret = process.env.RAZORPAY_KEY_SECRET;
                if (!secret) {
                    return res.status(500).json({ success: false, message: 'Payment verification not configured' });
                }

                const expected = crypto.createHmac('sha256', secret)
                    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
                    .digest('hex');

                // Constant-time compare — a plain === leaks how much of the
                // signature matched.
                const a = Buffer.from(expected, 'utf8');
                const b = Buffer.from(razorpay_signature, 'utf8');
                if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
                    logger.warn('[FTTH] Recharge signature mismatch', { razorpay_order_id });
                    return res.status(400).json({ success: false, message: 'Invalid payment signature' });
                }

                const [recharge] = await db.select({
                    id: ftthRecharges.id, userId: ftthConnections.userId,
                })
                    .from(ftthRecharges)
                    .innerJoin(ftthConnections, eq(ftthConnections.id, ftthRecharges.connectionId))
                    .where(eq(ftthRecharges.razorpayOrderId, razorpay_order_id))
                    .limit(1);

                if (!recharge) return res.status(404).json({ success: false, message: 'Recharge not found' });
                if (recharge.userId !== userId) {
                    return res.status(403).json({ success: false, message: 'This recharge is not yours' });
                }

                await PaymentTrackingServiceRecord(recharge.id, razorpay_order_id, razorpay_payment_id, razorpay_signature);

                const result = await FtthService.applyCapture({
                    razorpayOrderId: razorpay_order_id,
                    razorpayPaymentId: razorpay_payment_id,
                    rechargeId: recharge.id,
                });

                const [updated] = await db.select({
                    periodEnd: ftthRecharges.periodEnd, status: ftthRecharges.status,
                }).from(ftthRecharges).where(eq(ftthRecharges.id, recharge.id)).limit(1);

                res.json({
                    success: true,
                    message: result.applied ? 'Recharge successful' : 'Payment already recorded',
                    data: { rechargeId: recharge.id, validTill: updated?.periodEnd, status: updated?.status },
                });
            } catch (error) { next(error); }
        });

    /** GET /api/ftth/recharges — the caller's own history. */
    app.get("/api/ftth/recharges", authenticateToken as any, async (req: Request, res: Response, next: NextFunction) => {
        try {
            const userId = (req as any).user.userId;
            const rows = await db.select({
                id: ftthRecharges.id,
                planName: ftthRecharges.planName,
                speedMbps: ftthRecharges.speedMbps,
                durationMonths: ftthRecharges.durationMonths,
                durationDays: ftthRecharges.durationDays,
                listPricePaise: ftthRecharges.listPricePaise,
                discountPaise: ftthRecharges.discountPaise,
                addonsSnapshot: ftthRecharges.addonsSnapshot,
                addonsTotalPaise: ftthRecharges.addonsTotalPaise,
                totalPaise: ftthRecharges.totalPaise,
                convenienceFeePaise: ftthRecharges.convenienceFeePaise,
                status: ftthRecharges.status,
                periodStart: ftthRecharges.periodStart,
                periodEnd: ftthRecharges.periodEnd,
                createdAt: ftthRecharges.createdAt,
                operatorName: ftthOperators.companyName,
            })
                .from(ftthRecharges)
                .innerJoin(ftthConnections, eq(ftthConnections.id, ftthRecharges.connectionId))
                .innerJoin(ftthOperators, eq(ftthOperators.id, ftthConnections.operatorId))
                .where(and(
                    eq(ftthConnections.userId, userId),
                    notInArray(ftthRecharges.status, ['created', 'pending']),
                ))
                .orderBy(desc(ftthRecharges.createdAt))
                .limit(100);

            res.json({
                success: true,
                // The same itemisation the customer agreed to, read back off the
                // frozen snapshot rather than re-derived from today's catalogue.
                data: rows.map(r => ({
                    ...r,
                    amount: paiseToRupees(r.totalPaise),
                    planPrice: paiseToRupees(r.listPricePaise),
                    discount: paiseToRupees(r.discountPaise),
                    addons: ((r.addonsSnapshot as any[] | null) ?? []).map(a => ({
                        label: String(a?.label ?? 'Add-on'),
                        kind: String(a?.kind ?? 'other'),
                        amount: paiseToRupees(Number(a?.amountPaise) || 0),
                    })),
                    addonsTotal: paiseToRupees(r.addonsTotalPaise ?? 0),
                    convenienceFee: paiseToRupees(r.convenienceFeePaise),
                })),
            });
        } catch (error) { next(error); }
    });

    /**
     * GET /api/ftth/recharges/:id/tracking
     *
     * Dedicated 3-stage visual tracking state for a recharge.
     */
    app.get("/api/ftth/recharges/:id/tracking", authenticateToken as any,
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const userId = (req as any).user.userId;
                const id = Number(req.params.id);
                if (!Number.isInteger(id)) {
                    return res.status(400).json({ success: false, message: 'Invalid recharge id' });
                }

                const tracking = await FtthService.getRechargeTracking(id, userId);
                if (!tracking) {
                    return res.status(404).json({ success: false, message: 'Recharge not found' });
                }

                res.json({
                    success: true,
                    data: tracking,
                });
            } catch (error: any) {
                if (error.message === 'Unauthorized') {
                    return res.status(403).json({ success: false, message: 'Unauthorized' });
                }
                next(error);
            }
        });
}

// ==================== helpers ====================

/** Paise columns are internal; the UI never sees them. */
function planView(p: typeof ftthPlans.$inferSelect) {
    return {
        id: p.id,
        name: p.name,
        speedMbps: p.speedMbps,
        durationMonths: p.durationMonths,
        durationDays: p.durationDays ?? null,
        durationLabel: durationLabel(p),
        price: paiseToRupees(p.listPricePaise),
        discount: paiseToRupees(p.discountPaise),
        finalPrice: paiseToRupees(p.listPricePaise - p.discountPaise),
        dataLimitGb: p.dataLimitGb,
        benefits: (p.benefits as string[] | null) ?? [],
        isRecommended: p.isRecommended ?? false,
        badgeText: p.badgeText ?? null,
        sortOrder: p.sortOrder,
        isActive: p.isActive,
    };
}

async function findActivePlanClash(
    operatorId: number, speedMbps: number,
    dur: { durationMonths: number; durationDays: number | null }, excludeId: number | null,
) {
    // A days plan clashes only with the same number of days; a months plan only
    // with a months plan of the same length (30 days and 1 month can both be sold).
    const conditions = [
        eq(ftthPlans.operatorId, operatorId),
        eq(ftthPlans.speedMbps, speedMbps),
        dur.durationDays
            ? eq(ftthPlans.durationDays, dur.durationDays)
            : and(eq(ftthPlans.durationMonths, dur.durationMonths), isNull(ftthPlans.durationDays))!,
        eq(ftthPlans.isActive, true),
    ];
    if (excludeId !== null) conditions.push(ne(ftthPlans.id, excludeId));
    const [row] = await db.select({ id: ftthPlans.id }).from(ftthPlans).where(and(...conditions)).limit(1);
    return row ?? null;
}

/**
 * An operator customers may use: active, and not run by a partner UniteFix has
 * paused or disabled (that partner's broadband is off too). Operators from before
 * business partners have none, and count on their own status.
 */
const partnerActive = or(isNull(ftthOperators.businessPartnerId), notInArray(businessPartners.status, ['paused', 'disabled']));

async function activeOperator(operatorId: number) {
    const [row] = await db
        .select({ id: ftthOperators.id, companyName: ftthOperators.companyName, status: ftthOperators.status })
        .from(ftthOperators)
        .leftJoin(businessPartners, eq(businessPartners.id, ftthOperators.businessPartnerId))
        .where(and(eq(ftthOperators.id, operatorId), eq(ftthOperators.status, 'active'), partnerActive))
        .limit(1);
    return row ?? null;
}

/** The customer's pincode: the one the app sent, else the one on their profile. */
async function customerPincode(userId: number, given?: unknown): Promise<string | null> {
    if (typeof given === 'string' && /^\d{6}$/.test(given)) return given;
    const [user] = await db.select({ pinCode: users.pinCode }).from(users).where(eq(users.id, userId)).limit(1);
    return user?.pinCode && /^\d{6}$/.test(user.pinCode) ? user.pinCode : null;
}

/**
 * Operators serving a pincode: they cover it (and have it switched on), UniteFix
 * has the area switched on, and the operator and its partner are active. What
 * a customer there is offered — and nothing else.
 */
async function operatorsServing(pincode: string) {
    return db.select({
        id: ftthOperators.id,
        companyName: ftthOperators.companyName,
        logoUrl: ftthOperators.logoUrl,
        brandColor: ftthOperators.brandColor,
        contactPhone: ftthOperators.contactPhone,
    })
        .from(ftthOperators)
        .innerJoin(ftthOperatorPincodes, eq(ftthOperatorPincodes.operatorId, ftthOperators.id))
        .innerJoin(serviceablePincodes, eq(serviceablePincodes.pincode, ftthOperatorPincodes.pincode))
        .leftJoin(businessPartners, eq(businessPartners.id, ftthOperators.businessPartnerId))
        .where(and(
            eq(ftthOperators.status, 'active'),
            partnerActive,
            eq(ftthOperatorPincodes.pincode, pincode),
            eq(ftthOperatorPincodes.isActive, true),
            eq(serviceablePincodes.isActive, true),
        ))
        .orderBy(asc(ftthOperators.companyName));
}

/**
 * An operator this customer may use: one serving their pincode, or one they
 * already have a connection with (a member keeps recharging the line they
 * have, wherever their profile pincode says they are now). Null otherwise,
 * with why, so the app can say it.
 */
async function operatorForCustomer(userId: number, operatorId: number, pincodeGiven?: unknown):
    Promise<{ operator: { id: number; companyName: string } | null; reason?: 'NOT_AVAILABLE' | 'NO_PINCODE' | 'NOT_IN_AREA' }> {
    const operator = await activeOperator(operatorId);
    if (!operator) return { operator: null, reason: 'NOT_AVAILABLE' };
    const [mine] = await db.select({ id: ftthConnections.id }).from(ftthConnections)
        .where(and(eq(ftthConnections.userId, userId), eq(ftthConnections.operatorId, operatorId))).limit(1);
    if (mine) return { operator };
    const pincode = await customerPincode(userId, pincodeGiven);
    if (!pincode) return { operator: null, reason: 'NO_PINCODE' };
    const serving = await operatorsServing(pincode);
    return serving.some(o => o.id === operatorId) ? { operator } : { operator: null, reason: 'NOT_IN_AREA' };
}

/** The 404 a customer route sends when the operator is not theirs to use. */
function notForCustomer(res: Response, reason: string | undefined, companyName?: string) {
    const message = reason === 'NO_PINCODE'
        ? 'Add your pincode in your profile to see the broadband operators in your area.'
        : reason === 'NOT_IN_AREA'
            ? `${companyName ?? 'This operator'} does not serve your pincode.`
            : 'Operator not available';
    return res.status(404).json({ success: false, code: reason ?? 'NOT_AVAILABLE', message });
}

/** Ten-digit Indian mobile, or null. Same rule as the bulk importer. */
function tenDigits(raw: string | null | undefined): string | null {
    const clean = String(raw ?? '').replace(/\D/g, '').slice(-10);
    return clean.length === 10 ? clean : null;
}

/** The UniteFix login for a phone, if one exists. */
async function userIdByPhone(tenDigit: string): Promise<number | null> {
    const [u] = await db.select({ id: users.id }).from(users)
        .where(and(sql`right(regexp_replace(coalesce(${users.phone}, ''), '\\D', '', 'g'), 10) = ${tenDigit}`, isNull(users.deletedAt))).limit(1);
    return u?.id ?? null;
}

/** Trim, normalise and check one hand-entered customer. */
async function normaliseConnectionInput(
    b: { ispConnectionId: string; customerName: string; customerPhone?: string | null; customerEmail?: string | null; installationAddress?: string | null; validTill?: string | null; currentPlanId?: number | null },
    operatorId: number,
) {
    const ispConnectionId = String(b.ispConnectionId ?? '').trim();
    const customerName = String(b.customerName ?? '').trim();
    if (!ispConnectionId) return { error: 'Customer ID (from your own system) is required.' } as const;
    if (!customerName) return { error: 'Customer name is required.' } as const;
    const customerPhone = b.customerPhone ? tenDigits(b.customerPhone) : null;
    if (b.customerPhone && !customerPhone) return { error: 'Phone must be a 10-digit mobile number.' } as const;
    let validTill: Date | null = null;
    if (b.validTill) {
        // "2026-11-20" from the date box means the end of 20 Nov in India —
        // not midnight UTC (5:30 AM IST), which cut hours off paid validity.
        const d = /^\d{4}-\d{2}-\d{2}$/.test(String(b.validTill)) ? new Date(`${b.validTill}T23:59:59+05:30`) : new Date(b.validTill);
        if (isNaN(d.getTime())) return { error: 'Valid-till is not a date.' } as const;
        validTill = d;
    }
    let currentPlanId: number | null = null;
    if (b.currentPlanId) {
        const plan = await operatorPlan(b.currentPlanId, operatorId);
        if (!plan) return { error: 'That plan is not in your catalogue.' } as const;
        currentPlanId = plan.id;
    }
    return {
        ispConnectionId, customerName, customerPhone,
        customerEmail: b.customerEmail ? String(b.customerEmail).trim().toLowerCase() : null,
        installationAddress: b.installationAddress ? String(b.installationAddress).trim() : null,
        validTill, currentPlanId,
    };
}

/** A plan, only if it belongs to this operator. The ownership check, in one place. */
async function operatorPlan(planId: number, operatorId: number) {
    if (!Number.isInteger(planId)) return null;
    const [plan] = await db.select().from(ftthPlans)
        .where(and(eq(ftthPlans.id, planId), eq(ftthPlans.operatorId, operatorId), isNull(ftthPlans.deletedAt))).limit(1);
    return plan ?? null;
}

function catalogView(i: typeof ftthAddonCatalog.$inferSelect) {
    return {
        id: i.id, name: i.name, kind: i.kind, description: i.description,
        pricingBasis: i.pricingBasis, defaultPrice: paiseToRupees(i.defaultPricePaise),
        defaultOptional: i.defaultOptional, exclusiveGroup: i.exclusiveGroup,
        sortOrder: i.sortOrder, isActive: i.isActive,
    };
}

/**
 * Every add-on on a plan as the operator needs to see it: the effective amount
 * on THIS plan, how it was derived, and whether the plan overrides the
 * catalogue. Same resolver quote() uses, so the editor and the bill agree.
 */
async function planAddonViews(plan: typeof ftthPlans.$inferSelect) {
    const links = await db.select().from(ftthPlanAddons)
        .where(eq(ftthPlanAddons.planId, plan.id))
        .orderBy(asc(ftthPlanAddons.sortOrder), asc(ftthPlanAddons.id));
    const ids = links.map(l => l.catalogId).filter((x): x is number => x !== null);
    const items = ids.length ? await db.select().from(ftthAddonCatalog).where(inArray(ftthAddonCatalog.id, ids)) : [];
    const byId = new Map(items.map(i => [i.id, i]));
    return links.map(l => {
        const cat = l.catalogId !== null ? byId.get(l.catalogId) ?? null : null;
        const r = resolveAddon(l, cat, plan.durationMonths);
        return {
            id: l.id, planId: l.planId, catalogId: l.catalogId,
            label: r.label, kind: r.kind, description: cat?.description ?? l.description,
            amount: paiseToRupees(r.amountPaise), unitAmount: paiseToRupees(r.unitPaise), pricingBasis: r.pricingBasis, months: r.months,
            catalogDefault: cat ? paiseToRupees(cat.pricingBasis === 'per_month' ? cat.defaultPricePaise * plan.durationMonths : cat.defaultPricePaise) : null,
            overridden: r.overridden, priceOverride: l.priceOverridePaise !== null ? paiseToRupees(l.priceOverridePaise) : null,
            isOptional: l.isOptional, exclusiveGroup: r.exclusiveGroup, sortOrder: l.sortOrder, isActive: l.isActive && (cat ? cat.isActive : true),
            catalogRetired: cat ? !cat.isActive : false, legacy: l.catalogId === null,
        };
    });
}

function addonView(a: typeof ftthPlanAddons.$inferSelect) {
    return {
        id: a.id,
        planId: a.planId,
        label: a.label,
        kind: a.kind,
        amount: paiseToRupees(a.amountPaise),
        isOptional: a.isOptional,
        description: a.description,
        sortOrder: a.sortOrder,
        isActive: a.isActive,
    };
}

async function PaymentTrackingServiceRecord(
    rechargeId: number, orderId: string, paymentId: string, signature: string,
) {
    const { PaymentTrackingService } = await import("../services/payment-tracking.service");
    await PaymentTrackingService.recordPaymentEvent({
        ftthRechargeId: rechargeId,
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        amount: 0, // authoritative amount arrives on the webhook
        eventType: 'payment_captured',
        status: 'captured',
        metadata: { verifiedVia: 'mobile_sdk', razorpay_signature: signature },
    });
}
