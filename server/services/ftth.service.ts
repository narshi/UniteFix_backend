/**
 * FTTH business logic.
 *
 * Routes stay thin because the important part here — applying a paid recharge —
 * has to be callable from TWO places: the Razorpay webhook (the source of truth)
 * and /api/payments/verify (the mobile SDK's optimistic callback). If the app is
 * killed after checkout, only the webhook fires. If Razorpay's webhook is slow,
 * only verify fires. Both must land on the same idempotent function, or you get
 * the failure this codebase has already paid for once: money taken, nothing
 * extended, no record.
 *
 * MONEY IS INTEGER PAISE. Rupees appear only at the UI boundary.
 */

import Razorpay from "razorpay";
import { and, eq, sql, desc, asc, inArray, isNull, or } from "drizzle-orm";
import { db } from "../db";
import {
    ftthOperators,
    ftthPlans,
    ftthPlanAddons,
    ftthAddonCatalog,
    ftthConnections,
    ftthRecharges,
    ftthLeads,
    ftthOperatorLedger,
    paymentTransactions,
    users,
} from "@shared/schema";
import { withTransaction } from "../lib/transaction";
import { daysLeftIst, daysPlanEnd, isDaysPlan, type PlanDuration } from "@shared/ftth-duration";
import { configService } from "./config.service";
import { PaymentTrackingService } from "./payment-tracking.service";
import logger from "../lib/logger";
import { logPhone } from "../lib/log-mask";

/** Paise → rupees, for display only. */
export const paiseToRupees = (paise: number) => Math.round(paise) / 100;

/**
 * One billed extra, as it appears on the customer's bill and on the receipt.
 *
 * `amountPaise` is the EFFECTIVE line amount — override, or catalogue price
 * through its basis, or the legacy self-price. `unitPaise` and `pricingBasis`
 * carry the derivation so a receipt can say "Telephone · ₹118 × 12 months"
 * instead of an unexplained ₹1,416.
 */
export interface QuotedAddon {
    id: number;
    catalogId: number | null;
    label: string;
    kind: string;
    amountPaise: number;
    unitPaise: number;
    pricingBasis: 'flat' | 'per_month';
    months: number;
    isOptional: boolean;
    exclusiveGroup: string | null;
    /** True when this plan's link overrides the catalogue price. */
    overridden: boolean;
}

/** Thrown by quote() when a selection breaks a plan's rules. Routes map it to 400. */
export class AddonSelectionError extends Error {
    constructor(message: string, public readonly code: string) {
        super(message);
        this.name = 'AddonSelectionError';
    }
}

type LinkRow = typeof ftthPlanAddons.$inferSelect;
type CatalogRow = typeof ftthAddonCatalog.$inferSelect;

/**
 * Resolve one link into the line it produces on THIS plan.
 *
 * Precedence, in words: the plan's own override wins; otherwise the catalogue
 * price, multiplied by the term when the basis says so; otherwise — only for a
 * row written before the catalogue existed — the amount stored on the row.
 * The last branch is what lets this deploy over live data without repricing
 * anything, and it is removed in Phase 4.
 */
export function resolveAddon(link: LinkRow, catalog: CatalogRow | null, durationMonths: number): QuotedAddon {
    const months = Math.max(1, durationMonths || 1);

    if (catalog) {
        const basis = catalog.pricingBasis as 'flat' | 'per_month';
        const unit = catalog.defaultPricePaise;
        const derived = basis === 'per_month' ? unit * months : unit;
        const overridden = link.priceOverridePaise !== null && link.priceOverridePaise !== undefined;
        return {
            id: link.id,
            catalogId: catalog.id,
            label: catalog.name,
            kind: catalog.kind as string,
            amountPaise: overridden ? link.priceOverridePaise! : derived,
            unitPaise: overridden ? link.priceOverridePaise! : unit,
            pricingBasis: overridden ? 'flat' : basis,
            months: overridden || basis === 'flat' ? 1 : months,
            // A link may pin optional/mandatory; otherwise the catalogue's default.
            // The link column is NOT NULL today (legacy), so it always wins here;
            // Phase 4 relaxes it to nullable and the catalogue default takes over.
            isOptional: link.isOptional,
            exclusiveGroup: catalog.exclusiveGroup ?? null,
            overridden,
        };
    }

    // Legacy: self-priced row, no catalogue behind it.
    return {
        id: link.id,
        catalogId: null,
        label: link.label,
        kind: link.kind as string,
        amountPaise: link.amountPaise,
        unitPaise: link.amountPaise,
        pricingBasis: 'flat',
        months: 1,
        isOptional: link.isOptional,
        exclusiveGroup: null,
        overridden: false,
    };
}

/**
 * Every active add-on on a plan, resolved. One query for the links, one for
 * their catalogue rows — never one per add-on.
 */
export async function resolvedAddonsForPlan(plan: typeof ftthPlans.$inferSelect): Promise<QuotedAddon[]> {
    const links = await db.select().from(ftthPlanAddons)
        .where(and(eq(ftthPlanAddons.planId, plan.id), eq(ftthPlanAddons.isActive, true)))
        .orderBy(asc(ftthPlanAddons.sortOrder), asc(ftthPlanAddons.id));

    const catalogIds = links.map(l => l.catalogId).filter((x): x is number => x !== null);
    const catalogRows = catalogIds.length
        ? await db.select().from(ftthAddonCatalog).where(inArray(ftthAddonCatalog.id, catalogIds))
        : [];
    const byId = new Map(catalogRows.map(c => [c.id, c]));

    return links
        // A link to a retired catalogue item is not for sale, whatever the link says.
        .filter(l => l.catalogId === null || byId.get(l.catalogId)?.isActive)
        .map(l => resolveAddon(l, l.catalogId !== null ? byId.get(l.catalogId) ?? null : null, plan.durationMonths));
}

export interface RechargeQuote {
    planId: number;
    planName: string;
    speedMbps: number;
    durationMonths: number;
    durationDays: number | null;
    listPricePaise: number;
    discountPaise: number;
    /** Every extra being charged — mandatory ones plus whatever was opted into. */
    addons: QuotedAddon[];
    addonsTotalPaise: number;
    convenienceFeePaise: number;
    gstOnConvenienceFeePaise: number;
    totalPaise: number;
    operatorPayablePaise: number;
    platformRevenuePaise: number;
}

/** "Ravi Kumar" → "R*** K***": enough to recognise, not enough to learn. */
function maskName(name: string | null | undefined): string | null {
    if (!name) return null;
    return name.trim().split(/\s+/).map(w => (w ? `${w[0]}***` : w)).join(' ');
}

export class FtthService {

    private static razorpay: Razorpay | null = null;

    private static async getRazorpay(): Promise<Razorpay> {
        if (this.razorpay) return this.razorpay;

        // Same precedence as PaymentService: env is authoritative for secrets,
        // platform_config is a fallback that may hold seed placeholders.
        let keyId = process.env.RAZORPAY_KEY_ID
            || (await configService.get<string>("PAYMENT_CONFIG.RAZORPAY_KEY_ID")) || undefined;
        let keySecret = process.env.RAZORPAY_KEY_SECRET
            || (await configService.get<string>("PAYMENT_CONFIG.RAZORPAY_KEY_SECRET")) || undefined;

        if (keyId?.includes('xxxxx')) keyId = process.env.RAZORPAY_KEY_ID;
        if (keySecret?.includes('xxxxx')) keySecret = process.env.RAZORPAY_KEY_SECRET;

        if (!keyId || !keySecret) throw new Error("Razorpay credentials not configured");

        this.razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
        return this.razorpay;
    }

    static async razorpayKeyId(): Promise<string> {
        return process.env.RAZORPAY_KEY_ID
            || (await configService.get<string>("PAYMENT_CONFIG.RAZORPAY_KEY_ID"))
            || '';
    }

    // ==================== PRICING ====================

    /**
     * Price one recharge, freezing every number onto the result.
     *
     * The convenience fee is UniteFix's own supply, so GST is CARVED OUT of it
     * the same way billing-engine.ts:164 carves it out of a list price:
     *
     *     gst = round(fee × pct / (100 + pct))
     *
     * ₹10 collected is ₹8.47 revenue and ₹1.53 GST — not ₹10 of margin. The plan
     * amount itself is the OPERATOR's supply to the customer and passes through
     * untouched; UniteFix invoices only its own fee.
     *
     * ADD-ONS (telephone rental, OTT packs) are the operator's supply too, so
     * they are added to the plan line and flow into operatorPayable in full.
     * UniteFix takes nothing from them and charges no second convenience fee for
     * them — one recharge is one transaction however many lines it has, and
     * billing a fee per line would make the fee grow with an itemisation that is
     * meant purely to make the bill clearer.
     *
     * `selectedAddonIds` names the OPTIONAL add-ons the customer opted into.
     * Mandatory ones are always billed and cannot be declined; anything in the
     * list that is not an active optional add-on of this plan is ignored rather
     * than trusted, so a crafted request cannot price its own extras.
     */
    static async quote(
        plan: typeof ftthPlans.$inferSelect,
        operatorId: number,
        selectedAddonIds: number[] = [],
    ): Promise<RechargeQuote> {
        const gstPercent = parseFloat(
            (await configService.get<string>('BUSINESS_CONFIG.GST_PERCENTAGE')) || '18',
        );

        // Priced from the database, never from the request. The client says which
        // optional add-ons it wants; what each one costs is ours to say.
        const available = await resolvedAddonsForPlan(plan);

        const wanted = new Set(selectedAddonIds);
        const addons: QuotedAddon[] = available.filter(a => !a.isOptional || wanted.has(a.id));

        // "Pick one": Hotstar Basic and Hotstar Premium share an exclusive group,
        // and a customer must not be able to buy both. Checked here, after
        // selection, so a mandatory add-on in a group still counts — an operator
        // who makes Basic mandatory and Premium optional has said "Basic unless
        // you upgrade", and choosing Premium on top would bill both.
        const seen = new Map<string, QuotedAddon>();
        for (const a of addons) {
            if (!a.exclusiveGroup) continue;
            const prior = seen.get(a.exclusiveGroup);
            if (prior) {
                throw new AddonSelectionError(
                    `Choose either ${prior.label} or ${a.label}, not both.`,
                    'ADDON_EXCLUSIVE_GROUP',
                );
            }
            seen.set(a.exclusiveGroup, a);
        }

        const addonsTotalPaise = addons.reduce((sum, a) => sum + a.amountPaise, 0);

        const operatorPayablePaise = plan.listPricePaise - plan.discountPaise + addonsTotalPaise;
        // The fee from Partner earnings: the operator's own rate, the one on the
        // operator's page, or the rate for all operators. Frozen on the recharge.
        const { PartnerFees } = await import('./partner-fees.service');
        const feeRate = await PartnerFees.resolve('ftth_convenience', { ftthOperatorId: operatorId });
        const convenienceFeePaise = PartnerFees.amount(feeRate.rule, operatorPayablePaise);
        const gstOnConvenienceFeePaise = Math.round(
            convenienceFeePaise * gstPercent / (100 + gstPercent),
        );
        const totalPaise = operatorPayablePaise + convenienceFeePaise;

        return {
            planId: plan.id,
            planName: plan.name,
            speedMbps: plan.speedMbps,
            durationMonths: plan.durationMonths,
            durationDays: plan.durationDays ?? null,
            listPricePaise: plan.listPricePaise,
            discountPaise: plan.discountPaise,
            addons,
            addonsTotalPaise,
            convenienceFeePaise,
            gstOnConvenienceFeePaise,
            totalPaise,
            operatorPayablePaise,
            platformRevenuePaise: convenienceFeePaise - gstOnConvenienceFeePaise,
        };
    }

    // ==================== VALIDITY ARITHMETIC ====================

    /**
     * When does the new validity period start?
     *
     * Renewing EARLY extends from the current expiry, so a customer who tops up
     * a week before running out does not forfeit that week. Renewing after
     * expiry starts from today. The earlier plan's "update nextRenewalDate" hid
     * all of this.
     */
    static periodStartFor(validTill: Date | null, now = new Date()): Date {
        return validTill && validTill.getTime() > now.getTime() ? new Date(validTill) : new Date(now);
    }

    /**
     * Add months without the classic end-of-month bug: 31 Jan + 1 month must be
     * 28/29 Feb, not 3 March. setMonth alone rolls over.
     */
    static addMonths(from: Date, months: number): Date {
        const d = new Date(from);
        const day = d.getDate();
        d.setDate(1);
        d.setMonth(d.getMonth() + months);
        const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
        d.setDate(Math.min(day, lastDay));
        return d;
    }

    /**
     * When the period bought ends. A days plan ends at 11:59:59 PM IST on its
     * last day, whatever time it was paid for; a months plan runs to the same
     * moment N months on, as it always has.
     */
    static periodEndFor(periodStart: Date, plan: PlanDuration): Date {
        return isDaysPlan(plan) ? daysPlanEnd(periodStart, plan.durationDays!) : this.addMonths(periodStart, plan.durationMonths);
    }

    // ==================== LEDGER ====================

    /**
     * Append one ledger entry, carrying the running balance forward.
     *
     * Must be called INSIDE a transaction — the balance read and the insert have
     * to be atomic or two concurrent recharges both read the same "before" and
     * the running balance goes wrong.
     *
     * Returns null when the entry already exists: the unique indexes on
     * (entryType, rechargeId) and (entryType, leadId) make a replayed webhook a
     * no-op rather than a double credit.
     */
    private static async appendLedger(
        tx: typeof db,
        entry: {
            operatorId: number;
            entryType: 'recharge_collected' | 'platform_fee' | 'lead_fee' | 'settlement_paid' | 'adjustment';
            amountPaise: number;
            rechargeId?: number | null;
            leadId?: number | null;
            description?: string;
            createdByAdminId?: number | null;
            metadata?: Record<string, unknown>;
        },
    ): Promise<typeof ftthOperatorLedger.$inferSelect | null> {
        const [current] = await tx
            .select({ balance: ftthOperatorLedger.balanceAfterPaise })
            .from(ftthOperatorLedger)
            .where(eq(ftthOperatorLedger.operatorId, entry.operatorId))
            .orderBy(desc(ftthOperatorLedger.id))
            .limit(1);

        const before = current?.balance ?? 0;
        const after = before + entry.amountPaise;

        const rows = await tx.insert(ftthOperatorLedger).values({
            operatorId: entry.operatorId,
            entryType: entry.entryType,
            amountPaise: entry.amountPaise,
            rechargeId: entry.rechargeId ?? null,
            leadId: entry.leadId ?? null,
            balanceBeforePaise: before,
            balanceAfterPaise: after,
            description: entry.description ?? null,
            metadata: (entry.metadata ?? null) as any,
            createdByAdminId: entry.createdByAdminId ?? null,
        }).onConflictDoNothing().returning();

        return rows[0] ?? null;
    }

    /** Current balance owed to an operator, in paise. Positive = UniteFix owes them. */
    static async operatorBalancePaise(operatorId: number): Promise<number> {
        const [row] = await db
            .select({ balance: ftthOperatorLedger.balanceAfterPaise })
            .from(ftthOperatorLedger)
            .where(eq(ftthOperatorLedger.operatorId, operatorId))
            .orderBy(desc(ftthOperatorLedger.id))
            .limit(1);
        return row?.balance ?? 0;
    }

    /**
     * The same append, inside a caller's transaction — for a partner settlement
     * that must write this ledger and the business-partner ledger atomically.
     */
    static async ledgerInTx(tx: typeof db, entry: {
        operatorId: number; entryType: 'settlement_paid' | 'adjustment'; amountPaise: number;
        description?: string; createdByAdminId?: number | null; metadata?: Record<string, unknown>;
    }) {
        return this.appendLedger(tx, entry);
    }

    /** Public wrapper for entries raised outside a recharge (settlements, adjustments). */
    static async recordLedgerEntry(entry: {
        operatorId: number;
        entryType: 'settlement_paid' | 'adjustment' | 'lead_fee';
        amountPaise: number;
        leadId?: number | null;
        description?: string;
        createdByAdminId?: number | null;
        metadata?: Record<string, unknown>;
    }) {
        return withTransaction(async (tx) => this.appendLedger(tx, entry));
    }

    // ==================== RECHARGE ====================

    /**
     * Raise a Razorpay order for a recharge.
     *
     * The `notes` are load-bearing, not decoration: Razorpay echoes them back on
     * the webhook, and that is how the capture finds its way home. This is the
     * same mechanism PaymentService.handleWebhook already uses for bookings
     * (payment.service.ts:419-427).
     */
    static async initiateRecharge(params: {
        connection: typeof ftthConnections.$inferSelect;
        plan: typeof ftthPlans.$inferSelect;
        customer: { name?: string | null; email?: string | null; phone?: string | null };
        /** Optional add-ons the customer opted into. Mandatory ones bill regardless. */
        selectedAddonIds?: number[];
        /** The signed-in customer paying: may track this recharge later. */
        paidByUserId?: number | null;
        /** The app can pay with Cashfree and app_ftth is on (AppPay.useCashfree). */
        cashfree?: boolean;
    }) {
        const { connection, plan, customer } = params;
        const quote = await this.quote(plan, connection.operatorId, params.selectedAddonIds ?? []);

        const recharge = await withTransaction(async (tx) => {
            const [row] = await tx.insert(ftthRecharges).values({
                connectionId: connection.id,
                paidByUserId: params.paidByUserId ?? null,
                planId: plan.id,
                planName: quote.planName,
                speedMbps: quote.speedMbps,
                durationMonths: quote.durationMonths,
                durationDays: quote.durationDays,
                listPricePaise: quote.listPricePaise,
                discountPaise: quote.discountPaise,
                // Frozen, so the receipt survives the operator editing the pack.
                addonsSnapshot: quote.addons as any,
                addonsTotalPaise: quote.addonsTotalPaise,
                convenienceFeePaise: quote.convenienceFeePaise,
                gstOnConvenienceFeePaise: quote.gstOnConvenienceFeePaise,
                totalPaise: quote.totalPaise,
                operatorPayablePaise: quote.operatorPayablePaise,
                platformRevenuePaise: quote.platformRevenuePaise,
                status: 'created',
            }).returning();
            return row;
        });

        // If no payment order can be made (credentials, Razorpay down), close
        // the row now: left "created", it blocked every retry on this
        // connection with "already in progress" until the sweep ran.
        let order: any;
        if (params.cashfree) {
            // Cashfree: AppPay records the order_created row (with the recharge link) itself.
            let cf;
            try {
                const { AppPay } = await import('./app-pay.service');
                cf = await AppPay.createOrder({
                    kind: 'ftth', amountPaise: quote.totalPaise, link: { ftthRechargeId: recharge.id },
                    customer: { id: params.paidByUserId ?? connection.userId ?? `c${connection.id}`, name: customer.name, phone: customer.phone, email: customer.email },
                    notes: { payment_type: 'ftth_recharge', ftth_recharge_id: String(recharge.id), ftth_connection_id: String(connection.id) },
                });
            } catch (e: any) {
                await this.markFailed({ rechargeId: recharge.id, reason: `Payment order not created: ${String(e?.message ?? e).slice(0, 150)}` });
                throw e;
            }
            await db.update(ftthRecharges)
                .set({ razorpayOrderId: cf.orderId, status: 'pending', updatedAt: new Date() })
                .where(eq(ftthRecharges.id, recharge.id));
            return { rechargeId: recharge.id, razorpayOrderId: cf.orderId, razorpayKeyId: null as string | null, cashfree: cf, amountPaise: quote.totalPaise, quote, customer };
        }
        try {
            const razorpay = await this.getRazorpay();
            order = await razorpay.orders.create({
                amount: quote.totalPaise,
                currency: "INR",
                receipt: `ftth_${recharge.id}_${Date.now()}`.slice(0, 40),
                notes: {
                    payment_type: "ftth_recharge",
                    ftth_recharge_id: String(recharge.id),
                    ftth_connection_id: String(connection.id),
                },
            });
        } catch (e: any) {
            await this.markFailed({ rechargeId: recharge.id, reason: `Payment order not created: ${String(e?.message ?? e).slice(0, 150)}` });
            throw e;
        }

        await db.update(ftthRecharges)
            .set({ razorpayOrderId: order.id, status: 'pending', updatedAt: new Date() })
            .where(eq(ftthRecharges.id, recharge.id));

        // Belt and braces: the order_created row carries the link too, so the
        // recharge is still resolvable if `notes` are ever absent.
        await PaymentTrackingService.recordPaymentEvent({
            ftthRechargeId: recharge.id,
            razorpayOrderId: order.id,
            amount: quote.totalPaise,
            currency: 'INR',
            eventType: 'order_created',
            status: 'pending',
            metadata: { paymentType: 'ftth_recharge', connectionId: connection.id, planId: plan.id },
        });

        return {
            rechargeId: recharge.id,
            razorpayOrderId: order.id,
            razorpayKeyId: await this.razorpayKeyId() as string | null,
            cashfree: undefined as import('./app-pay.service').CashfreeCheckout | undefined,
            amountPaise: quote.totalPaise,
            quote,
            customer,
        };
    }

    /**
     * Apply a captured payment. THE idempotent entry point.
     *
     * Called by the webhook and by /api/payments/verify, in either order, any
     * number of times. Re-entry after success is a no-op — which is what makes a
     * replayed webhook safe and what stops a double-credit in the ledger.
     */
    static async applyCapture(params: {
        razorpayOrderId?: string | null;
        razorpayPaymentId: string;
        rechargeId?: number | null;
        amountPaise?: number;
        method?: string;
    }): Promise<{ applied: boolean; rechargeId?: number; reason?: string }> {
        const result = await this.applyCaptureTx(params);
        // The operator's receipt to the customer, once the payment has landed.
        // Never in the payment's transaction: a receipt problem must not undo a
        // recharge, and one missed here is issued on its first download.
        if (result.applied && result.rechargeId) {
            const { FtthReceiptService } = await import('./ftth-receipts.service');
            FtthReceiptService.issueQuietly(result.rechargeId);
        }
        return result;
    }

    private static async applyCaptureTx(params: {
        razorpayOrderId?: string | null;
        razorpayPaymentId: string;
        rechargeId?: number | null;
        amountPaise?: number;
        method?: string;
    }): Promise<{ applied: boolean; rechargeId?: number; reason?: string }> {
        const { razorpayOrderId, razorpayPaymentId, amountPaise, method } = params;

        return withTransaction(async (tx) => {
            // Lock the row: two callers arriving together must not both apply.
            const locator = params.rechargeId
                ? eq(ftthRecharges.id, params.rechargeId)
                : razorpayOrderId
                    ? eq(ftthRecharges.razorpayOrderId, razorpayOrderId)
                    : null;

            if (!locator) return { applied: false, reason: 'no_locator' };

            const [recharge] = await tx.select().from(ftthRecharges).where(locator).limit(1);
            if (!recharge) return { applied: false, reason: 'recharge_not_found' };

            if (recharge.status === 'success') {
                return { applied: false, rechargeId: recharge.id, reason: 'already_applied' };
            }
            if (recharge.status === 'refunded') {
                return { applied: false, rechargeId: recharge.id, reason: 'refunded' };
            }

            const [connection] = await tx.select().from(ftthConnections)
                .where(eq(ftthConnections.id, recharge.connectionId)).limit(1);
            if (!connection) return { applied: false, reason: 'connection_not_found' };

            const now = new Date();
            const periodStart = this.periodStartFor(connection.validTill, now);
            const periodEnd = this.periodEndFor(periodStart, recharge);

            await tx.update(ftthRecharges).set({
                status: 'success',
                razorpayPaymentId,
                razorpayOrderId: recharge.razorpayOrderId ?? razorpayOrderId ?? null,
                periodStart,
                periodEnd,
                updatedAt: now,
            }).where(eq(ftthRecharges.id, recharge.id));

            await tx.update(ftthConnections).set({
                validTill: periodEnd,
                currentPlanId: recharge.planId,
                // A paid recharge on a suspended connection reactivates it; a
                // connection still awaiting its ISP id stays pending_id, because
                // paying does not conjure an id out of the operator's system.
                status: connection.status === 'pending_id' ? 'pending_id' : 'active',
                updatedAt: now,
            }).where(eq(ftthConnections.id, connection.id));

            // Ledger, in the SAME transaction as the validity extension. If these
            // could diverge you would eventually owe an operator for a recharge
            // that never landed, or vice versa.
            await this.appendLedger(tx, {
                operatorId: connection.operatorId,
                entryType: 'recharge_collected',
                amountPaise: recharge.operatorPayablePaise,
                rechargeId: recharge.id,
                description: `Recharge #${recharge.id} — ${recharge.planName}`,
                metadata: { razorpayPaymentId, method: method ?? null },
            });

            if (recharge.platformRevenuePaise > 0 || recharge.convenienceFeePaise > 0) {
                await this.appendLedger(tx, {
                    operatorId: connection.operatorId,
                    entryType: 'platform_fee',
                    amountPaise: 0, // the fee is collected on top; it is not deducted from the operator
                    rechargeId: recharge.id,
                    description: `UniteFix convenience fee on recharge #${recharge.id}`,
                    metadata: {
                        convenienceFeePaise: recharge.convenienceFeePaise,
                        gstPaise: recharge.gstOnConvenienceFeePaise,
                        platformRevenuePaise: recharge.platformRevenuePaise,
                    },
                });
            }

            logger.info('[FTTH] Recharge applied', {
                rechargeId: recharge.id,
                connectionId: connection.id,
                validTill: periodEnd.toISOString(),
                amountPaise: amountPaise ?? recharge.totalPaise,
            });

            return { applied: true, rechargeId: recharge.id };
        });
    }

    /** Mark a recharge failed. Safe to call on an already-successful row (no-op). */
    static async markFailed(params: {
        razorpayOrderId?: string | null;
        rechargeId?: number | null;
        reason?: string;
    }): Promise<void> {
        const locator = params.rechargeId
            ? eq(ftthRecharges.id, params.rechargeId)
            : params.razorpayOrderId
                ? eq(ftthRecharges.razorpayOrderId, params.razorpayOrderId)
                : null;
        if (!locator) return;

        await db.update(ftthRecharges)
            .set({ status: 'failed', failureReason: params.reason ?? null, updatedAt: new Date() })
            .where(and(locator, inArray(ftthRecharges.status, ['created', 'pending'])));
    }

    /**
     * Resolve a recharge id from a Razorpay order, for callers that only have the
     * order id. Reads the order_created row rather than trusting `notes`.
     */
    static async rechargeIdForOrder(razorpayOrderId: string): Promise<number | null> {
        const [row] = await db
            .select({ id: ftthRecharges.id })
            .from(ftthRecharges)
            .where(eq(ftthRecharges.razorpayOrderId, razorpayOrderId))
            .limit(1);
        if (row) return row.id;

        const [tx] = await db
            .select({ id: paymentTransactions.ftthRechargeId })
            .from(paymentTransactions)
            .where(and(
                eq(paymentTransactions.razorpayOrderId, razorpayOrderId),
                sql`${paymentTransactions.ftthRechargeId} IS NOT NULL`,
            ))
            .limit(1);
        return tx?.id ?? null;
    }

    // ==================== LEADS ====================

    /**
     * Convert a lead: create the connection and accrue the lead fee.
     *
     * The fee is a NEGATIVE ledger entry — the operator owes UniteFix a bounty,
     * so it reduces what UniteFix owes them at settlement. Idempotent via the
     * (entryType, leadId) unique index.
     */
    static async convertLead(params: {
        leadId: number;
        operatorId: number;
        ispConnectionId?: string | null;
        adminUserId: number;
    }) {
        const { leadId, operatorId, ispConnectionId, adminUserId } = params;

        const { PartnerFees } = await import('./partner-fees.service');
        const leadRate = await PartnerFees.resolve('ftth_lead', { ftthOperatorId: operatorId });

        return withTransaction(async (tx) => {
            const [lead] = await tx.select().from(ftthLeads)
                .where(and(eq(ftthLeads.id, leadId), eq(ftthLeads.operatorId, operatorId)))
                .limit(1);
            if (!lead) throw new Error('Lead not found');
            if (lead.status === 'converted') throw new Error('This lead is already converted');

            // From Partner earnings (own rate, operator page, or the rate for all).
            const leadFeePaise = PartnerFees.amount(leadRate.rule, 0);

            // A customer may already hold a connection with this operator — the
            // unique index would reject a second one, so reuse it.
            const [existing] = await tx.select().from(ftthConnections)
                .where(and(
                    eq(ftthConnections.userId, lead.userId),
                    eq(ftthConnections.operatorId, operatorId),
                )).limit(1);

            let connection = existing;
            if (!connection) {
                const [created] = await tx.insert(ftthConnections).values({
                    userId: lead.userId,
                    operatorId,
                    ispConnectionId: ispConnectionId || null,
                    status: ispConnectionId ? 'active' : 'pending_id',
                    customerName: lead.name,
                    installationAddress: lead.address,
                }).returning();
                connection = created;
            } else if (ispConnectionId && !connection.ispConnectionId) {
                const [updated] = await tx.update(ftthConnections)
                    .set({ ispConnectionId, status: 'active', updatedAt: new Date() })
                    .where(eq(ftthConnections.id, connection.id))
                    .returning();
                connection = updated;
            }

            await tx.update(ftthLeads).set({
                status: 'converted',
                convertedConnectionId: connection.id,
                leadFeePaise,
                convertedAt: new Date(),
                updatedAt: new Date(),
            }).where(eq(ftthLeads.id, leadId));

            await this.appendLedger(tx, {
                operatorId,
                entryType: 'lead_fee',
                amountPaise: -leadFeePaise,
                leadId,
                description: `Lead acquisition fee — ${lead.name}`,
                createdByAdminId: adminUserId,
            });

            return { connection, leadFeePaise };
        });
    }

    // ==================== ROSTER AUTO-LINKING ====================

    /**
     * When a customer registers or logs in with their mobile number, claim any
     * pre-seeded operator connection matching their phone.
     */
    static async autoLinkCustomerConnections(userId: number, rawPhone?: string | null): Promise<number> {
        if (!rawPhone) return 0;
        const cleanPhone = rawPhone.replace(/\D/g, '').slice(-10);
        if (cleanPhone.length !== 10) return 0;

        try {
            const result = await db.update(ftthConnections)
                .set({ userId, updatedAt: new Date() })
                .where(and(
                    eq(ftthConnections.customerPhone, cleanPhone),
                    isNull(ftthConnections.userId),
                ))
                .returning({ id: ftthConnections.id });

            if (result.length > 0) {
                logger.info('[FTTH] Auto-linked pre-seeded connections for user', {
                    userId,
                    phone: cleanPhone,
                    count: result.length,
                    connectionIds: result.map(c => c.id),
                });
            }
            return result.length;
        } catch (err: any) {
            logger.warn('[FTTH] Auto-linking skipped or failed', { userId, phone: logPhone(cleanPhone), error: err?.message });
            return 0;
        }
    }

    // ==================== CUSTOMER LOOKUP ====================

    /**
     * Look up a connection under an operator by its ISP connection ID or the
     * mobile number on file, for the signed-in customer, and decide whether it
     * is theirs.
     *
     *   mine          linked to the caller — recharge it.
     *   unlinked      linked to nobody: it becomes the caller's only when the
     *                 number on file is the caller's own, or when there is no
     *                 number on file (then the caller's number is put on file,
     *                 in the number history, so the operator sees who claimed it).
     *   other_number  linked to nobody, but the number on file is not the
     *                 caller's: not claimed. Typing an ID used to hand anyone the
     *                 connection, which locked the real customer out.
     *   other_member  linked to another UniteFix account: not claimed.
     *
     * For anything not the caller's, only a masked name and the last digits of
     * the number are returned — the lookup used to return the other customer's
     * full name, phone and email to whoever typed the ID — with what to do:
     * sign in with that number, or ask the operator (a link request, which the
     * operator approves to move the connection to the caller).
     *
     * Matching ignores case and spaces in the ID and any +91 / spaces / leading
     * 0 in the number; closed connections are not offered, and when several
     * rows match, the caller's own, then an unlinked one, then an active one wins.
     */
    static async lookupCustomerConnection(params: {
        operatorId: number;
        query: string;
        authUserId?: number | null;
    }): Promise<
        | { exists: false }
        | { exists: true; access: 'mine'; connection: any }
        | { exists: true; access: 'other_number' | 'other_member' | 'member_has_connection'; connection: any; message: string }
    > {
        const { operatorId, query, authUserId } = params;
        const { tenDigitPhone, FtthPhoneService } = await import('./ftth-phones.service');
        const idKey = query.replace(/\s+/g, '').toLowerCase();
        const phone = tenDigitPhone(query);

        const rows = await db.select({
            id: ftthConnections.id,
            operatorId: ftthConnections.operatorId,
            ispConnectionId: ftthConnections.ispConnectionId,
            customerName: ftthConnections.customerName,
            customerPhone: ftthConnections.customerPhone,
            customerEmail: ftthConnections.customerEmail,
            status: ftthConnections.status,
            validTill: ftthConnections.validTill,
            currentPlanId: ftthConnections.currentPlanId,
            userId: ftthConnections.userId,
        })
            .from(ftthConnections)
            .where(and(
                eq(ftthConnections.operatorId, operatorId),
                sql`${ftthConnections.status} <> 'closed'`,
                or(
                    sql`lower(regexp_replace(coalesce(${ftthConnections.ispConnectionId}, ''), '\\s', '', 'g')) = ${idKey}`,
                    phone ? sql`right(regexp_replace(coalesce(${ftthConnections.customerPhone}, ''), '\\D', '', 'g'), 10) = ${phone}` : sql`false`,
                ),
            ))
            .limit(20);
        if (!rows.length) return { exists: false };

        const rank = (r: typeof rows[number]) =>
            (authUserId && r.userId === authUserId ? 0 : r.userId === null ? 1 : 2) * 10 + (r.status === 'active' ? 0 : 1);
        rows.sort((x, y) => rank(x) - rank(y) || y.id - x.id);
        const connection = rows[0];

        const [operator] = await db.select({
            id: ftthOperators.id,
            companyName: ftthOperators.companyName,
            logoUrl: ftthOperators.logoUrl,
            brandColor: ftthOperators.brandColor,
        }).from(ftthOperators).where(eq(ftthOperators.id, operatorId)).limit(1);
        const operatorName = operator?.companyName ?? 'your broadband provider';

        const now = Date.now();
        const full = () => ({
            ...connection,
            operatorName,
            daysRemaining: connection.validTill ? daysLeftIst(connection.validTill) : null,
            isExpired: connection.validTill ? connection.validTill.getTime() < now : false,
        });
        const masked = (access: string) => ({
            id: connection.id,
            operatorId,
            operatorName,
            ispConnectionId: connection.ispConnectionId,
            customerName: maskName(connection.customerName),
            phoneHint: connection.customerPhone ? `…${connection.customerPhone.slice(-4)}` : null,
            status: connection.status,
            access,
        });

        if (authUserId && connection.userId === authUserId) {
            return { exists: true, access: 'mine', connection: { ...full(), access: 'mine' } };
        }

        const [me] = authUserId
            ? await db.select({ phone: users.phone }).from(users).where(eq(users.id, authUserId)).limit(1)
            : [];
        const myPhone = tenDigitPhone(me?.phone);
        const onFile = tenDigitPhone(connection.customerPhone);

        if (!connection.userId && authUserId && myPhone && (!onFile || onFile === myPhone)) {
            // One UniteFix account holds one open connection per operator: an ID
            // request or a number change would otherwise overwrite one of them.
            const [held] = await db.select({ id: ftthConnections.id, ispConnectionId: ftthConnections.ispConnectionId }).from(ftthConnections)
                .where(and(
                    eq(ftthConnections.operatorId, operatorId), eq(ftthConnections.userId, authUserId),
                    sql`${ftthConnections.status} <> 'closed'`, sql`${ftthConnections.id} <> ${connection.id}`,
                )).limit(1);
            if (held) {
                return {
                    exists: true, access: 'member_has_connection', connection: masked('member_has_connection'),
                    message: `Your account already has a connection with ${operatorName} (${held.ispConnectionId ?? 'awaiting its ID'}). One UniteFix account holds one connection per provider — ask ${operatorName} to move this one to you.`,
                };
            }
            const claimed = await withTransaction(async (tx) => {
                // Only if still unlinked: two people claiming at once, one wins.
                const [row] = await tx.update(ftthConnections)
                    .set({ userId: authUserId, ...(onFile ? {} : { customerPhone: myPhone }), updatedAt: new Date() })
                    .where(and(eq(ftthConnections.id, connection.id), isNull(ftthConnections.userId)))
                    .returning({ id: ftthConnections.id });
                if (!row) return false;
                if (!onFile) {
                    await FtthPhoneService.recordInitial(tx, connection.id, myPhone, authUserId, null, 'Linked by the customer in the app with the customer ID');
                }
                return true;
            });
            if (claimed) {
                connection.userId = authUserId;
                if (!onFile) connection.customerPhone = myPhone;
                logger.info('[FTTH] Connection linked from the app lookup', { connectionId: connection.id, userId: authUserId, by: onFile ? 'number on file' : 'customer ID (no number on file)' });
                return { exists: true, access: 'mine', connection: { ...full(), access: 'mine' } };
            }
            return { exists: true, access: 'other_member', connection: masked('other_member'), message: `This connection was just linked to another UniteFix account. Ask ${operatorName} if this is yours.` };
        }

        // Linked to an account that is not on the number the operator has on
        // file, and the caller IS on that number. Only the old claim-by-ID
        // lookup (or an edit that changed the number without moving the link)
        // made such links; the operator's record wins, so it moves to the caller.
        if (connection.userId && authUserId && myPhone && onFile === myPhone) {
            const [linked] = await db.select({ phone: users.phone, deletedAt: users.deletedAt }).from(users).where(eq(users.id, connection.userId)).limit(1);
            if (!linked || linked.deletedAt || tenDigitPhone(linked.phone) !== onFile) {
                const previous = connection.userId;
                const moved = await withTransaction(async (tx) => {
                    const [row] = await tx.update(ftthConnections).set({ userId: authUserId, updatedAt: new Date() })
                        .where(and(eq(ftthConnections.id, connection.id), eq(ftthConnections.userId, previous)))
                        .returning({ id: ftthConnections.id });
                    if (!row) return false;
                    const { ftthConnectionPhones } = await import('@shared/schema');
                    await tx.update(ftthConnectionPhones).set({ userId: authUserId })
                        .where(and(eq(ftthConnectionPhones.connectionId, connection.id), eq(ftthConnectionPhones.status, 'active')));
                    return true;
                });
                if (moved) {
                    connection.userId = authUserId;
                    const { recordAudit } = await import('../lib/audit');
                    await recordAudit({ entityType: 'ftth_connection', entityId: connection.id, action: 'ftth_connection_relinked', changedBy: null, metadata: { operatorId, fromUserId: previous, toUserId: authUserId, why: 'the number on file belongs to the new account' } });
                    if (linked && !linked.deletedAt) {
                        const { NotificationService } = await import('./notification.service');
                        void NotificationService.sendToUser(previous, 'Broadband connection moved', `${operatorName} has connection ${connection.ispConnectionId ?? ''} on another mobile number, so it moved to that number's UniteFix account. Contact them if this is yours.`.replace(/\s+/g, ' '), 'ftth_connection_unlinked', { connectionId: connection.id }).catch(() => {});
                    }
                    logger.info('[FTTH] Connection relinked to the member on its number', { connectionId: connection.id, fromUserId: previous, toUserId: authUserId });
                    return { exists: true, access: 'mine', connection: { ...full(), access: 'mine' } };
                }
            }
        }

        if (!connection.userId) {
            return {
                exists: true, access: 'other_number', connection: masked('other_number'),
                message: `This connection is registered to the mobile number ending ${onFile?.slice(-4) ?? '—'}. Sign in to UniteFix with that number to recharge it, or ask ${operatorName} to change the number to yours.`,
            };
        }
        return {
            exists: true, access: 'other_member', connection: masked('other_member'),
            message: `This connection is linked to another UniteFix account${onFile ? ` (mobile number ending ${onFile.slice(-4)})` : ''}. To recharge it from your account, ask ${operatorName} to move it to your number — send them a link request.`,
        };
    }

    // ==================== RECHARGE TRACKING ====================

    /**
     * Detailed 3-stage tracking for a broadband recharge.
     */
    static async getRechargeTracking(rechargeId: number, userId?: number | null) {
        const [recharge] = await db.select({
            id: ftthRecharges.id,
            connectionId: ftthRecharges.connectionId,
            planId: ftthRecharges.planId,
            planName: ftthRecharges.planName,
            speedMbps: ftthRecharges.speedMbps,
            durationMonths: ftthRecharges.durationMonths,
            durationDays: ftthRecharges.durationDays,
            listPricePaise: ftthRecharges.listPricePaise,
            discountPaise: ftthRecharges.discountPaise,
            addonsSnapshot: ftthRecharges.addonsSnapshot,
            addonsTotalPaise: ftthRecharges.addonsTotalPaise,
            convenienceFeePaise: ftthRecharges.convenienceFeePaise,
            gstOnConvenienceFeePaise: ftthRecharges.gstOnConvenienceFeePaise,
            totalPaise: ftthRecharges.totalPaise,
            status: ftthRecharges.status,
            periodStart: ftthRecharges.periodStart,
            periodEnd: ftthRecharges.periodEnd,
            fulfilledAt: ftthRecharges.fulfilledAt,
            razorpayOrderId: ftthRecharges.razorpayOrderId,
            razorpayPaymentId: ftthRecharges.razorpayPaymentId,
            failureReason: ftthRecharges.failureReason,
            createdAt: ftthRecharges.createdAt,
            updatedAt: ftthRecharges.updatedAt,
            ispConnectionId: ftthConnections.ispConnectionId,
            customerName: ftthConnections.customerName,
            operatorId: ftthConnections.operatorId,
            connectionUserId: ftthConnections.userId,
            paidByUserId: ftthRecharges.paidByUserId,
        })
            .from(ftthRecharges)
            .innerJoin(ftthConnections, eq(ftthConnections.id, ftthRecharges.connectionId))
            .where(eq(ftthRecharges.id, rechargeId))
            .limit(1);

        if (!recharge) return null;

        // Only the connection's holder or the customer who paid for this
        // recharge. An unlinked connection no longer opens it to everyone.
        if (userId && recharge.connectionUserId !== userId && recharge.paidByUserId !== userId) {
            throw new Error('Unauthorized');
        }

        const [operator] = await db.select({
            id: ftthOperators.id,
            companyName: ftthOperators.companyName,
            contactPhone: ftthOperators.contactPhone,
            brandColor: ftthOperators.brandColor,
        }).from(ftthOperators).where(eq(ftthOperators.id, recharge.operatorId)).limit(1);

        let stage: 1 | 2 | 3 = 1;
        let stageTitle = 'Payment Successful';
        let stageDescription = 'Your payment has been received and verified.';

        if (recharge.status === 'success') {
            if (recharge.fulfilledAt) {
                stage = 3;
                stageTitle = 'Recharge Process Complete';
                stageDescription = 'Your broadband plan has been provisioned and is active.';
            } else {
                stage = 2;
                stageTitle = 'In Progress';
                stageDescription = `${operator?.companyName ?? 'Operator'} is configuring your broadband line.`;
            }
        } else if (recharge.status === 'failed') {
            stage = 1;
            stageTitle = 'Payment Failed';
            stageDescription = recharge.failureReason || 'Payment could not be completed.';
        }

        return {
            id: recharge.id,
            status: recharge.status,
            stage,
            stageTitle,
            stageDescription,
            ispConnectionId: recharge.ispConnectionId,
            customerName: recharge.customerName,
            operatorName: operator?.companyName ?? 'Broadband',
            operatorPhone: operator?.contactPhone ?? null,
            brandColor: operator?.brandColor ?? '#0EA5E9',
            plan: {
                name: recharge.planName,
                speedMbps: recharge.speedMbps,
                durationMonths: recharge.durationMonths,
                durationDays: recharge.durationDays ?? null,
                total: paiseToRupees(recharge.totalPaise),
                planPrice: paiseToRupees(recharge.listPricePaise),
                discount: paiseToRupees(recharge.discountPaise),
                // Read off the frozen snapshot. The tracking screen doubles as
                // the receipt, so it has to itemise what was bought even after
                // the operator has since changed or retired the pack.
                addons: ((recharge.addonsSnapshot as any[] | null) ?? []).map(a => ({
                    label: String(a?.label ?? 'Add-on'),
                    kind: String(a?.kind ?? 'other'),
                    amount: paiseToRupees(Number(a?.amountPaise) || 0),
                })),
                addonsTotal: paiseToRupees(recharge.addonsTotalPaise ?? 0),
                convenienceFee: paiseToRupees(recharge.convenienceFeePaise),
            },
            validTill: recharge.periodEnd,
            periodStart: recharge.periodStart,
            paidAt: recharge.updatedAt,
            fulfilledAt: recharge.fulfilledAt,
            razorpayPaymentId: recharge.razorpayPaymentId,
            razorpayOrderId: recharge.razorpayOrderId,
            createdAt: recharge.createdAt,
        };
    }

    // ==================== BULK ROSTER IMPORT ====================

    /**
     * Bulk import customers with dynamic column mapping for an operator.
     */
    static async bulkImportCustomers(params: {
        operatorId: number;
        mappings: {
            ispConnectionId: string;
            customerName: string;
            customerPhone: string;
            customerEmail?: string | null;
            installationAddress?: string | null;
            validTill?: string | null;
        };
        rows: Array<Record<string, any>>;
    }) {
        const { operatorId, mappings, rows } = params;

        // Verify operator exists
        const [operator] = await db.select({ id: ftthOperators.id, companyName: ftthOperators.companyName })
            .from(ftthOperators)
            .where(eq(ftthOperators.id, operatorId))
            .limit(1);

        if (!operator) {
            throw new Error('Operator not found');
        }

        // Registered members with phones, for auto-linking (closed accounts excluded).
        const registeredUsers = await db.select({ id: users.id, phone: users.phone }).from(users).where(isNull(users.deletedAt));
        const phoneToUserId = new Map<string, number>();
        for (const u of registeredUsers) {
            if (u.phone) {
                const clean = u.phone.replace(/\D/g, '').slice(-10);
                if (clean.length === 10) phoneToUserId.set(clean, u.id);
            }
        }

        let inserted = 0;
        let updated = 0;
        let autoLinkedUsers = 0;
        const errors: Array<{ row: number; error: string; data?: any }> = [];
        // Rows whose number differs from the one on file: the import does not
        // change a number (that moves the app link and keeps history — Manage
        // numbers does it), so they are listed for the partner instead.
        const numberChangesSkipped: Array<{ row: number; ispConnectionId: string }> = [];

        return await withTransaction(async (tx) => {
            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                const rawIspId = row[mappings.ispConnectionId];
                const rawName = row[mappings.customerName];
                const rawPhone = row[mappings.customerPhone];
                const rawEmail = mappings.customerEmail ? row[mappings.customerEmail] : null;
                const rawAddress = mappings.installationAddress ? row[mappings.installationAddress] : null;
                const rawValidTill = mappings.validTill ? row[mappings.validTill] : null;

                const ispConnectionId = String(rawIspId ?? '').trim();
                const customerName = String(rawName ?? '').trim();
                const cleanPhone = String(rawPhone ?? '').replace(/\D/g, '').slice(-10);
                const customerEmail = rawEmail ? String(rawEmail).trim().toLowerCase() : null;
                const installationAddress = rawAddress ? String(rawAddress).trim() : null;

                if (!ispConnectionId) {
                    errors.push({ row: i + 1, error: 'Missing ISP Connection ID / Username' });
                    continue;
                }

                let parsedValidTill: Date | null = null;
                if (rawValidTill) {
                    // A bare date means the end of that day in India, as in the edit form.
                    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(rawValidTill).trim()) ? new Date(`${String(rawValidTill).trim()}T23:59:59+05:30`) : new Date(rawValidTill);
                    if (!isNaN(d.getTime())) parsedValidTill = d;
                }

                const matchedUserId = cleanPhone.length === 10 ? phoneToUserId.get(cleanPhone) ?? null : null;
                if (matchedUserId) autoLinkedUsers++;

                const [existing] = await tx.select({ id: ftthConnections.id, userId: ftthConnections.userId, customerPhone: ftthConnections.customerPhone, status: ftthConnections.status })
                    .from(ftthConnections)
                    .where(and(
                        eq(ftthConnections.operatorId, operatorId),
                        eq(ftthConnections.ispConnectionId, ispConnectionId),
                    ))
                    .limit(1);

                if (existing) {
                    const phone10 = cleanPhone.length === 10 ? cleanPhone : '';
                    const differs = !!phone10 && !!existing.customerPhone && phone10 !== existing.customerPhone;
                    if (differs) numberChangesSkipped.push({ row: i + 1, ispConnectionId });
                    const firstNumber = !!phone10 && !existing.customerPhone;
                    const userId = existing.userId ?? (firstNumber ? matchedUserId : null);
                    await tx.update(ftthConnections)
                        .set({
                            customerName: customerName || undefined,
                            // Only a first number is set here; a different one is left for Manage numbers.
                            customerPhone: firstNumber ? phone10 : undefined,
                            customerEmail: customerEmail || undefined,
                            installationAddress: installationAddress || undefined,
                            validTill: parsedValidTill || undefined,
                            userId,
                            // An import never reopens a closed subscriber or lifts a suspension.
                            ...(existing.status === 'pending_id' ? { status: 'active' as const } : {}),
                            updatedAt: new Date(),
                        })
                        .where(eq(ftthConnections.id, existing.id));
                    if (firstNumber) {
                        const { FtthPhoneService } = await import('./ftth-phones.service');
                        await FtthPhoneService.recordInitial(tx, existing.id, phone10, userId, null);
                    }
                    updated++;
                } else {
                    const [created] = await tx.insert(ftthConnections).values({
                        operatorId,
                        ispConnectionId,
                        customerName: customerName || ispConnectionId,
                        customerPhone: cleanPhone || null,
                        customerEmail,
                        installationAddress,
                        validTill: parsedValidTill,
                        userId: matchedUserId,
                        status: 'active',
                        createdAt: new Date(),
                        updatedAt: new Date(),
                    }).returning({ id: ftthConnections.id });
                    if (cleanPhone.length === 10) {
                        const { FtthPhoneService } = await import('./ftth-phones.service');
                        await FtthPhoneService.recordInitial(tx, created.id, cleanPhone, matchedUserId, null);
                    }
                    inserted++;
                }
            }

            return {
                success: true,
                totalRows: rows.length,
                inserted,
                updated,
                autoLinkedUsers,
                errors,
                numberChangesSkipped,
            };
        });
    }
}
