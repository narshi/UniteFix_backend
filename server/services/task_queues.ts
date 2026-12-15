/**
 * Background Job Scheduler
 * 
 * Handles periodic background tasks using node-cron:
 * 1. WALLET HOLD RELEASE — Release held funds after hold period expires
 * 2. RETURN WINDOW EXPIRY — Auto-expire return requests after window closes
 * 3. OTP CLEANUP — Purge expired unverified OTPs
 * 4. NOTIFICATION CLEANUP — Archive old read notifications
 * 
 * All jobs are idempotent (safe to re-run).
 * Uses simple setInterval for zero external dependencies.
 */

import { db } from "../db";
import { sql, eq, and, lt, lte, inArray } from "drizzle-orm";
import {
    partnerWallets,
    walletTransactionsV2,
    serviceOtps,
    notifications,
    serviceRequests,
} from "@shared/schema";
import logger from "../lib/logger";
import { BookingNotifications } from "./booking-notifications";
import { NotificationService } from "./notification.service";
import { reconciliationSweep } from "./wallet-reconciliation.service";

/** Rows of a raw db.execute result (node-postgres shape, or an array). */
const resultRows = (r: unknown): any[] => (r as any)?.rows ?? (Array.isArray(r) ? r : []);

// ==================== JOB 1: WALLET HOLD RELEASE ====================
/**
 * Release held wallet funds where releaseDate has passed.
 * Moves funds from balanceHold → balanceAvailable, with a 'release' ledger row.
 * Runs every hour.
 */
export async function releaseHeldWalletFunds(): Promise<void> {
    try {
        // Find unreleased transactions past their release date
        const pendingReleases = await db
            .select()
            .from(walletTransactionsV2)
            .where(
                and(
                    eq(walletTransactionsV2.isReleased, false),
                    eq(walletTransactionsV2.transactionType, 'hold_credit'),
                    lte(walletTransactionsV2.releaseDate, new Date())
                )
            );

        if (pendingReleases.length === 0) return;

        // A booking under dispute keeps its earning on hold until staff resolve
        // it (refund the customer, release to the expert, or split). Without
        // this, marking a dispute froze nothing: the money became withdrawable
        // on schedule and there was nothing left to refund from.
        const bookingIds = Array.from(new Set(pendingReleases.map(t => t.serviceRequestId).filter((id): id is number => id != null)));
        const disputed = new Set<number>(bookingIds.length
            ? (await db.select({ id: serviceRequests.id }).from(serviceRequests)
                .where(and(inArray(serviceRequests.id, bookingIds), eq(serviceRequests.status, 'disputed' as any)))).map(r => r.id)
            : []);
        const releasable = pendingReleases.filter(t => t.serviceRequestId == null || !disputed.has(t.serviceRequestId));
        if (disputed.size) logger.info(`[CRON] ${pendingReleases.length - releasable.length} held transaction(s) left on hold: booking under dispute`);
        if (releasable.length === 0) return;

        logger.info(`[CRON] Releasing ${releasable.length} held wallet transactions`);

        for (const txn of releasable) {
            try {
                const released = await db.transaction(async (tx) => {
                    // Claim it: only the run that flips it from unreleased moves
                    // the money. Two runs overlapping (old and new server during a
                    // deploy, or two instances) used to both mark it released and
                    // both add it to the available balance.
                    const [claimed] = await tx
                        .update(walletTransactionsV2)
                        .set({ isReleased: true })
                        .where(and(eq(walletTransactionsV2.id, txn.id), eq(walletTransactionsV2.isReleased, false)))
                        .returning({ id: walletTransactionsV2.id });
                    if (!claimed) return false;

                    // Move funds: hold → available, and record it. Without the
                    // 'release' row the ledger's before/after chain jumped by the
                    // released amount at the partner's next entry, and the wallet
                    // check reported it as unexplained drift (LEDGER_BREAK). Same
                    // row shape as storage.releaseHeldBalance (amount 0: the money
                    // was already counted by the hold_credit; the row records the
                    // move between the two balances).
                    const [moved] = resultRows(await tx.execute(sql`
                        WITH before AS (
                            SELECT partner_id, balance_hold, balance_available FROM partner_wallets
                             WHERE partner_id = ${txn.partnerId} FOR UPDATE
                        )
                        UPDATE partner_wallets w
                           SET balance_hold = w.balance_hold - ${txn.amount},
                               balance_available = w.balance_available + ${txn.amount},
                               updated_at = now()
                          FROM before b
                         WHERE w.partner_id = b.partner_id
                     RETURNING b.balance_hold AS hold_before, b.balance_available AS available_before,
                               w.balance_hold AS hold_after, w.balance_available AS available_after`));
                    if (moved) {
                        await tx.insert(walletTransactionsV2).values({
                            transactionId: `WREL-${txn.id}-${Date.now()}`,
                            partnerId: txn.partnerId,
                            serviceRequestId: txn.serviceRequestId,
                            transactionType: 'release',
                            amount: '0.00',
                            balanceHoldBefore: String(moved.hold_before),
                            balanceHoldAfter: String(moved.hold_after),
                            balanceAvailableBefore: String(moved.available_before),
                            balanceAvailableAfter: String(moved.available_after),
                            parentTransactionId: txn.id,
                            description: 'Released held earnings to available',
                        });
                    }
                    await tx.update(walletTransactionsV2).set({ releasedAt: new Date() }).where(eq(walletTransactionsV2.id, txn.id));

                    logger.info(`[CRON] Released ₹${txn.amount} for partner ${txn.partnerId}, service ${txn.serviceRequestId}`);
                    return true;
                });
                if (!released) continue; // another run released it first

                // Sent after the transaction commits — the expert should only be
                // told the money is withdrawable once it actually is.
                void BookingNotifications.walletReleased(txn.partnerId, txn.amount);
            } catch (err: any) {
                logger.error(`[CRON] Failed to release txn ${txn.id}`, { error: err.message });
                // Continue with next — don't block other releases
            }
        }
    } catch (err: any) {
        logger.error('[CRON] Wallet release job failed', { error: err.message });
    }
}

// ==================== JOB 2: RETURN WINDOW EXPIRY ====================
/**
 * Auto-expire return requests that have passed their window.
 * Runs every hour.
 */
async function expireReturnWindows(): Promise<void> {
    try {
        // Use raw SQL since returnRequests may not be imported
        const result = await db.execute(sql`
      UPDATE return_requests
      SET status = 'rejected',
          admin_remarks = 'Auto-expired: return window closed',
          updated_at = NOW()
      WHERE status = 'requested'
        AND return_window_expires_at IS NOT NULL
        AND return_window_expires_at <= NOW()
    `);

        const count = (result as any).rowCount || 0;
        if (count > 0) {
            logger.info(`[CRON] Auto-expired ${count} return request(s)`);
        }
    } catch (err: any) {
        logger.error('[CRON] Return window expiry job failed', { error: err.message });
    }
}

// ==================== JOB 3: OTP CLEANUP ====================
/**
 * Purge expired, unverified OTPs older than 24 hours.
 * Runs daily.
 */
async function cleanupExpiredOtps(): Promise<void> {
    try {
        const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000); // 24 hours ago

        const result = await db
            .delete(serviceOtps)
            .where(
                and(
                    eq(serviceOtps.isVerified, false),
                    lt(serviceOtps.expiresAt, cutoff)
                )
            );

        const count = (result as any).rowCount || 0;
        if (count > 0) {
            logger.info(`[CRON] Cleaned up ${count} expired OTP(s)`);
        }
    } catch (err: any) {
        logger.error('[CRON] OTP cleanup job failed', { error: err.message });
    }
}

// ==================== JOB 4: NOTIFICATION CLEANUP ====================
/**
 * Delete read notifications older than 30 days.
 * Runs weekly.
 */
async function cleanupOldNotifications(): Promise<void> {
    try {
        const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // 30 days ago

        const result = await db
            .delete(notifications)
            .where(
                and(
                    eq(notifications.isRead, true),
                    lt(notifications.createdAt, cutoff)
                )
            );

        const count = (result as any).rowCount || 0;
        if (count > 0) {
            logger.info(`[CRON] Cleaned up ${count} old notification(s)`);
        }
    } catch (err: any) {
        logger.error('[CRON] Notification cleanup job failed', { error: err.message });
    }
}

// ==================== JOB 5: LOW STOCK ALERTS ====================
/**
 * Check for product variants with stock at or below their threshold.
 * Logs warnings for admin review. Runs every 6 hours.
 */
async function checkLowStockAlerts(): Promise<void> {
    try {
        // Dynamic import to avoid circular dependencies
        const { getLowStockVariants } = await import("./product-catalog.service");
        const lowStockItems = await getLowStockVariants();

        if (lowStockItems.length === 0) return;

        logger.warn(`[CRON] ${lowStockItems.length} product variant(s) below stock threshold`, {
            items: lowStockItems.map(item => ({
                product: item.productName,
                brand: item.brandName,
                variant: item.variantLabel,
                sku: item.sku,
                stock: item.stock,
                threshold: item.lowStockThreshold,
            })),
        });

        void NotificationService.sendToAdmins(
            `${lowStockItems.length} item(s) low on stock`,
            lowStockItems
                .slice(0, 10)
                .map((item) => `${item.productName} (${item.variantLabel}) — ${item.stock} left`)
                .join('\n'),
            { count: lowStockItems.length },
        );
    } catch (err: any) {
        logger.error('[CRON] Low stock alert job failed', { error: err.message });
    }

    // Spare parts: the warehouse rows at or under their reorder level. Separate
    // try so a failure here cannot mask the product-store alert above.
    try {
        const { sparePartStock, spareParts } = await import("@shared/schema");
        const rows = await db.select({
            partCode: spareParts.partCode, name: spareParts.name,
            quantity: sparePartStock.quantity, reorderLevel: sparePartStock.reorderLevel,
        })
            .from(sparePartStock)
            .innerJoin(spareParts, eq(spareParts.id, sparePartStock.sparePartId))
            .where(and(
                eq(sparePartStock.location, 'warehouse'),
                eq(spareParts.isActive, true),
                sql`${sparePartStock.quantity} <= ${sparePartStock.reorderLevel}`,
            ));
        if (rows.length) {
            logger.warn(`[CRON] ${rows.length} spare part(s) at or below reorder level`, { rows });
            void NotificationService.sendToAdmins(
                `${rows.length} spare part(s) need reordering`,
                rows.slice(0, 10).map(r => `${r.partCode} ${r.name} — ${r.quantity} left (reorder at ${r.reorderLevel})`).join('\n'),
                { count: rows.length, kind: 'spare_parts' },
            );
        }
    } catch (err: any) {
        logger.error('[CRON] Spare parts reorder alert failed', { error: err.message });
    }
}

// ==================== JOB: B2B FULFILMENT AGEING ====================
/**
 * B2B orders that are sitting. A paid order nobody has confirmed, or a
 * dispatched order that never got marked delivered, is a partner waiting on a
 * person. Named to admins once per run; the thresholds are hours.
 */
/**
 * Monthly UniteFix fee invoices to partners (broadband lead fees, Hub Pro).
 * Runs every 6 hours and acts on the 1st–3rd of the month (IST) for the month
 * just ended. Idempotent per partner per month, so repeated runs and a missed
 * day are both harmless.
 */
async function issueMonthlyFeeInvoices(): Promise<void> {
    try {
        const ist = new Date(Date.now() + 5.5 * 3600_000);
        if (ist.getUTCDate() > 3) return;
        const prevMonth = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - 1, 1));
        const { TaxDocumentService } = await import('./tax-documents.service');
        const issued = await TaxDocumentService.runMonthlyFeeInvoices(prevMonth, null);
        if (issued.length) logger.info(`[CRON] Issued ${issued.length} partner fee invoice(s) for ${prevMonth.toISOString().slice(0, 7)}`);
    } catch (error: any) {
        logger.error('[CRON] Partner fee invoices failed', { error: error.message });
    }
}

/** Partner field service: return jobs a partner did not assign in time to UniteFix's queue, release held job values. (No auto-assignment: people assign.) */
async function partnerFieldTick(): Promise<void> {
    try {
        const { PartnerFieldService } = await import('./partner-field.service');
        await PartnerFieldService.escalateOverdue();
        await PartnerFieldService.releaseDue();
    } catch (error: any) {
        logger.error('[CRON] Partner field tick failed', { error: error.message });
    }
}

/** Celebrations: lapse unpaid hall holds, release unanswered requests, complete past bookings, ask for reviews. */
async function celebrationsTick(): Promise<void> {
    try {
        const { CelebrationBookings } = await import('./celebration-bookings.service');
        await CelebrationBookings.tick();
    } catch (error: any) {
        logger.error('[CRON] Celebrations tick failed', { error: error.message });
    }
}

/** Newspapers: remove editions past each paper's 3- or 30-day window; warn before an archive plan ends. */
async function newsTick(): Promise<void> {
    try {
        const { NewsService } = await import('./news.service');
        await NewsService.tick();
    } catch (error: any) {
        logger.error('[CRON] Newspapers tick failed', { error: error.message });
    }
}

/** Partners' monthly invoices to UniteFix for field work (subcontract), 1st–3rd IST. */
async function issueMonthlySubcontractInvoices(): Promise<void> {
    try {
        const ist = new Date(Date.now() + 5.5 * 3600_000);
        if (ist.getUTCDate() > 3) return;
        const prevMonth = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - 1, 1));
        const { PartnerFieldService } = await import('./partner-field.service');
        const issued = await PartnerFieldService.runMonthlySubcontractInvoices(prevMonth);
        if (issued.length) logger.info(`[CRON] Generated ${issued.length} partner subcontract invoice(s) for ${prevMonth.toISOString().slice(0, 7)}`);
        const { ConsignmentService } = await import('./consignment.service');
        const cons = await ConsignmentService.runMonthlyInvoices(prevMonth);
        if (cons.length) logger.info(`[CRON] Generated ${cons.length} partner consignment invoice(s) for ${prevMonth.toISOString().slice(0, 7)}`);
    } catch (error: any) {
        logger.error('[CRON] Partner subcontract invoices failed', { error: error.message });
    }
}

/** Consulting retainers invoice themselves on their billing day. */
async function billDueRetainers(): Promise<void> {
    try {
        const { PartnerConsultingService } = await import('./partner-consulting.service');
        await PartnerConsultingService.runDueRetainers();
    } catch (error: any) {
        logger.error('[CRON] Retainer billing failed', { error: error.message });
    }
}

/** Store: settle delivered seller orders past their return window; refresh seller scores. */
async function marketplaceTick(): Promise<void> {
    try {
        const { MarketplaceService } = await import('./marketplace.service');
        await MarketplaceService.settleDue();
    } catch (error: any) {
        logger.error('[CRON] Store settlement failed', { error: error.message });
    }
}
async function marketplaceScores(): Promise<void> {
    try {
        const { MarketplaceService } = await import('./marketplace.service');
        await MarketplaceService.recomputeAll();
    } catch (error: any) {
        logger.error('[CRON] Seller scores failed', { error: error.message });
    }
}

async function alertStaleB2bOrders(): Promise<void> {
    try {
        const { b2bOrders, businessPartners } = await import("@shared/schema");
        const now = Date.now();
        const rows = await db.select({
            orderCode: b2bOrders.orderCode, status: b2bOrders.status, paymentMode: b2bOrders.paymentMode,
            paymentStatus: b2bOrders.paymentStatus, placedAt: b2bOrders.placedAt, dispatchedAt: b2bOrders.dispatchedAt,
            partner: businessPartners.displayName,
        })
            .from(b2bOrders)
            .innerJoin(businessPartners, eq(businessPartners.id, b2bOrders.businessPartnerId))
            .where(inArray(b2bOrders.status, ['placed', 'paid', 'confirmed', 'packed', 'dispatched']));

        const stale = rows.filter(r => {
            const placedAge = r.placedAt ? (now - new Date(r.placedAt).getTime()) / 3_600_000 : 0;
            const dispatchedAge = r.dispatchedAt ? (now - new Date(r.dispatchedAt).getTime()) / 3_600_000 : 0;
            // Awaiting UniteFix: paid (or credit) and unconfirmed for a day; or
            // confirmed/packed and not dispatched for two.
            if ((r.status === 'paid' || (r.status === 'placed' && r.paymentMode === 'credit')) && placedAge > 24) return true;
            if ((r.status === 'confirmed' || r.status === 'packed') && placedAge > 48) return true;
            // In transit for a week with no delivery mark.
            if (r.status === 'dispatched' && dispatchedAge > 168) return true;
            return false;
        });
        if (!stale.length) return;

        logger.warn(`[CRON] ${stale.length} B2B order(s) stalled`, { orders: stale.map(s => `${s.orderCode}:${s.status}`) });
        void NotificationService.sendToAdmins(
            `${stale.length} B2B order(s) waiting on UniteFix`,
            stale.slice(0, 10).map(s => `${s.orderCode} (${s.partner}) — ${s.status}`).join('\n'),
            { count: stale.length, kind: 'b2b_orders' },
        );
    } catch (err: any) {
        logger.error('[CRON] B2B ageing job failed', { error: err.message });
    }
}

// ==================== JOB 6: REFRESH TOKEN CLEANUP ====================
/**
 * Clean up expired refresh tokens from the database.
 * Runs daily to prevent table bloat.
 */
async function cleanupExpiredRefreshTokens(): Promise<void> {
    try {
        const { TokenService } = await import("./token.service");
        const count = await TokenService.cleanupExpiredTokens();
        if (count > 0) {
            logger.info(`[CRON] Cleaned up ${count} expired refresh token(s)`);
        }
    } catch (err: any) {
        logger.error('[CRON] Refresh token cleanup job failed', { error: err.message });
    }
    // Sign-in sessions: close the ones that can no longer be used, and delete
    // those that ended more than 90 days ago.
    try {
        const { SessionService } = await import("./session.service");
        const { closed, purged } = await SessionService.cleanup();
        if (closed || purged) logger.info(`[CRON] Sessions: ${closed} closed as expired, ${purged} older than 90 days removed`);
    } catch (err: any) {
        logger.error('[CRON] Session cleanup failed', { error: err.message });
    }
}

// ==================== JOB 7: ASSIGNMENT TIMEOUT ====================
/**
 * PHASE 6: Auto-revert stale ASSIGNED bookings to CREATED.
 * If an employee doesn't accept within PARTNER_ACCEPT_TIMEOUT_HOURS (default: 4h),
 * the assignment is reverted so admin can reassign.
 * Runs every 15 minutes.
 */
/** Bookings among these that the customer chose an expert for: tell the customer it is being reassigned. */
async function tellCustomersChoiceNotTaken(ids: number[]) {
    if (!ids.length) return;
    const rows = await db.execute(sql`
        SELECT sr.id, e.full_name AS name FROM service_requests sr
        LEFT JOIN employees e ON e.id = sr.chosen_expert_id
        WHERE sr.id IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)}) AND sr.chosen_provider_type = 'expert'
    `) as any;
    for (const r of (rows?.rows ?? rows ?? []) as Array<{ id: number; name: string | null }>) {
        void BookingNotifications.choiceNotTaken(r.id, r.name);
    }
}

/**
 * The expert a CUSTOMER chose gets a shorter window to accept than one staff
 * assigned (OPERATIONAL_CONFIG.CHOSEN_EXPERT_ACCEPT_MINUTES, default 60): the
 * customer picked them and is waiting. Then it is back in the queue.
 */
async function revertUnacceptedChosenExperts(): Promise<void> {
    try {
        const { configService } = await import("./config.service");
        const minutes = Math.max(10, Number(await configService.get<number>('OPERATIONAL_CONFIG.CHOSEN_EXPERT_ACCEPT_MINUTES', 60)) || 60);
        const cutoff = new Date(Date.now() - minutes * 60_000);
        const result = await db.execute(sql`
            UPDATE service_requests
            SET status = 'created', provider_id = NULL, assigned_at = NULL,
                admin_notes = COALESCE(admin_notes, '') || ${`\n[AUTO_REVERT ${new Date().toISOString()}] The expert the customer chose did not accept within ${minutes} min — reverted to CREATED`},
                updated_at = NOW()
            WHERE status = 'assigned' AND chosen_provider_type = 'expert'
              AND provider_id = chosen_expert_id AND assigned_at IS NOT NULL AND assigned_at <= ${cutoff}
            RETURNING id, chosen_expert_id
        `) as any;
        const rows = (result?.rows ?? []) as Array<{ id: number; chosen_expert_id: number }>;
        if (!rows.length) return;
        logger.warn(`[CRON] ${rows.length} customer-chosen expert(s) did not accept within ${minutes} min: ${rows.map(r => r.id).join(', ')}`);
        for (const r of rows) void BookingNotifications.assignmentRevoked(r.chosen_expert_id, r.id, `not accepted within ${minutes} min`);
        await tellCustomersChoiceNotTaken(rows.map(r => r.id));
        void NotificationService.sendToAdmins(
            `${rows.length} customer-chosen expert(s) did not accept`,
            `Bookings ${rows.map(r => r.id).join(', ')} are back in the Assignment Queue.`,
            { bookingIds: rows.map(r => r.id) },
        );
    } catch (err: any) {
        logger.error('[CRON] Chosen-expert timeout job failed', { error: err.message });
    }
}

export async function revertStaleAssignments(): Promise<void> {
    try {
        await revertUnacceptedChosenExperts();
        // Get timeout from config (default 4 hours)
        const { configService } = await import("./config.service");
        const timeoutHoursStr = await configService.get<string>('OPERATIONAL_CONFIG.PARTNER_ACCEPT_TIMEOUT_HOURS');
        const timeoutHours = parseInt(timeoutHoursStr || '4');
        const cutoffMs = timeoutHours * 60 * 60 * 1000;
        const cutoff = new Date(Date.now() - cutoffMs);

        // Read the affected rows first: the UPDATE nulls provider_id, so
        // RETURNING would hand back the already-cleared value and there would be
        // no way to tell the expert their job was taken back.
        const staleRows = await db.execute(sql`
            SELECT id, provider_id
            FROM service_requests
            WHERE status = 'assigned'
              AND assigned_at IS NOT NULL
              AND assigned_at <= ${cutoff}
        `) as any;
        const stale = (Array.isArray(staleRows) ? staleRows : staleRows?.rows || []) as Array<{
            id: number;
            provider_id: number | null;
        }>;

        if (stale.length === 0) return;

        const result = await db.execute(sql`
            UPDATE service_requests
            SET status = 'created',
                provider_id = NULL,
                assigned_at = NULL,
                admin_notes = COALESCE(admin_notes, '') || ${`\n[AUTO_REVERT ${new Date().toISOString()}] Assignment expired after ${timeoutHours}h — reverted to CREATED`},
                updated_at = NOW()
            WHERE status = 'assigned'
              AND assigned_at IS NOT NULL
              AND assigned_at <= ${cutoff}
        `);

        const count = (result as any).rowCount || stale.length;
        logger.warn(`[CRON] Auto-reverted ${count} stale ASSIGNED booking(s) (>${timeoutHours}h)`);
        await tellCustomersChoiceNotTaken(stale.map(r => r.id));

        for (const row of stale) {
            if (row.provider_id) {
                void BookingNotifications.assignmentRevoked(
                    row.provider_id,
                    row.id,
                    `not accepted within ${timeoutHours}h`,
                );
            }
        }

        void NotificationService.sendToAdmins(
            `${count} assignment(s) timed out`,
            `Bookings ${stale.map((r) => r.id).join(', ')} were not accepted within ${timeoutHours}h and are back in the queue.`,
            { bookingIds: stale.map((r) => r.id) },
        );
    } catch (err: any) {
        logger.error('[CRON] Assignment timeout job failed', { error: err.message });
    }
}

// ==================== JOB 8: ASSIGNMENT ACCEPTANCE REMINDER ====================
/**
 * Nudge experts sitting on an unaccepted assignment.
 *
 * Without this, the only assignment push an expert ever gets is the one at the
 * moment of assignment — if their phone was off or the app had no token yet,
 * the job silently ages out via revertStaleAssignments() and the customer waits
 * hours for nothing. Reminders go out once per interval between 30 minutes old
 * and the timeout, so a job is never both reminded and expired in the same tick.
 * Runs every 15 minutes.
 */
async function remindPendingAssignments(): Promise<void> {
    try {
        const { configService } = await import("./config.service");
        const timeoutHoursStr = await configService.get<string>('OPERATIONAL_CONFIG.PARTNER_ACCEPT_TIMEOUT_HOURS');
        const timeoutHours = parseInt(timeoutHoursStr || '4');

        const olderThan = new Date(Date.now() - 30 * 60 * 1000);              // assigned >30m ago
        const notYetExpired = new Date(Date.now() - timeoutHours * 60 * 60 * 1000);

        const rows = await db.execute(sql`
            SELECT sr.id, sr.service_id, sr.service_type, e.user_id AS expert_user_id
            FROM service_requests sr
            JOIN employees e ON e.id = sr.provider_id
            WHERE sr.status = 'assigned'
              AND sr.assigned_at IS NOT NULL
              AND sr.assigned_at <= ${olderThan}
              AND sr.assigned_at > ${notYetExpired}
        `) as any;

        const pending = (Array.isArray(rows) ? rows : rows?.rows || []) as Array<{
            id: number;
            service_id: string;
            service_type: string | null;
            expert_user_id: number;
        }>;

        if (pending.length === 0) return;

        logger.info(`[CRON] Reminding ${pending.length} expert(s) about unaccepted assignments`);

        for (const row of pending) {
            NotificationService.notify(
                row.expert_user_id,
                'Job still waiting for you',
                `${row.service_type || 'A job'} — ${row.service_id} is still unaccepted. It will be reassigned if you don't accept it.`,
                'assignment_reminder',
                { serviceId: row.id, serviceRef: row.service_id, role: 'expert' },
            );
        }
    } catch (err: any) {
        logger.error('[CRON] Assignment reminder job failed', { error: err.message });
    }
}

// ==================== SCHEDULER ====================

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const SIX_HOURS = 6 * HOUR;
const FIFTEEN_MINUTES = 15 * 60 * 1000;

let intervals: NodeJS.Timeout[] = [];

/**
 * Start all background jobs.
 * Call this from server startup after DB is ready.
 */

/**
 * Remove bookings whose fee was never paid.
 *
 * The service_requests row has to exist before payment — the Razorpay order is
 * raised against it — so a customer who dismisses the payment sheet leaves a
 * created/pending row behind. The app tries to clean that up itself, but only
 * if it is still alive to do it: kill the app on the payment screen, or lose
 * signal, and the row survives. It then sits in the customer's list as a
 * booking they cannot pay for and cannot cancel.
 *
 * Thirty minutes is deliberately generous — a Razorpay payment resolves in
 * seconds, so anything still unpaid after half an hour was abandoned. Only
 * created/pending rows are touched: once a booking is assigned, or the fee is
 * paid, or the fee was zero, it is out of scope.
 */
/**
 * An app booking left at the payment sheet: created, fee unpaid, over 30
 * minutes old. Not a call booking — that waits days for its payment link
 * (closed after 7 days, below). Exported so a test can check one row against it.
 */
export const abandonedUnpaidBooking = () => and(
    eq(serviceRequests.status, 'created' as any),
    eq(serviceRequests.bookingFeeStatus, 'pending' as any),
    sql`${serviceRequests.createdAt} < NOW() - INTERVAL '30 minutes'`,
    sql`${serviceRequests.bookedVia} IS DISTINCT FROM 'call'`,
);

async function expireAbandonedBookings(): Promise<void> {
    try {
        /**
         * The cutoff is computed by POSTGRES, not by Node.
         *
         * created_at is `timestamp without time zone` and is written by the
         * database default, so it holds server-local wall clock. Drizzle
         * serialises a JS Date as UTC, so passing `new Date(Date.now() - 30m)`
         * compared IST against UTC and the job silently deleted nothing —
         * the effective cutoff drifted by the whole timezone offset.
         */
        // Cancelled, not deleted — see the cancel route for why. Nine tables
        // hold a NO ACTION foreign key to service_requests, and a booking that
        // reached the payment sheet already has a payment_transactions row, so
        // a bulk DELETE failed on the first such row and abandoned the whole
        // sweep. Nothing was ever cleaned up.
        const result = await db
            .update(serviceRequests)
            .set({ status: 'cancelled' as any, updatedAt: new Date() })
            .where(abandonedUnpaidBooking());

        const removed = (result as any).rowCount || 0;
        if (removed > 0) {
            logger.info(`[CRON] Cancelled ${removed} abandoned unpaid booking(s)`);
        }

        // Call bookings: staff can resend the link for a week; still unpaid after that, it is closed.
        const stale = await db
            .update(serviceRequests)
            .set({ status: 'cancelled' as any, cancelReason: 'Payment link not paid within 7 days', cancelledAt: new Date(), paymentLinkStatus: 'expired', updatedAt: new Date() } as any)
            .where(
                and(
                    eq(serviceRequests.status, 'created' as any),
                    eq(serviceRequests.bookingFeeStatus, 'pending' as any),
                    eq(serviceRequests.bookedVia, 'call'),
                    sql`${serviceRequests.createdAt} < NOW() - INTERVAL '7 days'`,
                )
            );
        const closed = (stale as any).rowCount || 0;
        if (closed > 0) logger.info(`[CRON] Closed ${closed} call booking(s) whose payment link was not paid in 7 days`);
    } catch (error: any) {
        logger.error('[CRON] Abandoned-booking cleanup failed', { error: error.message });
    }
}

// ==================== FTTH RENEWAL REMINDERS ====================
/**
 * Each of the last 5 days of a broadband recharge, once a day, from 9 AM IST —
 * see ftth-reminders.service.ts. (It used to send at 7, 3 and 1 days on a
 * 24-hour timer that restarted, and re-sent, with every deploy.)
 */
async function remindFtthRenewals(): Promise<void> {
    try {
        const { sendFtthRenewalReminders } = await import("./ftth-reminders.service");
        await sendFtthRenewalReminders();
    } catch (error: any) {
        logger.error('[CRON] FTTH renewal reminders failed', { error: error.message });
    }
}

/**
 * Close the loop on abandoned recharges.
 *
 * A `created`/`pending` recharge with no payment after 30 minutes was abandoned
 * at the payment sheet — the same shape as expireAbandonedBookings. Leaving them
 * open matters here because /recharges/initiate refuses a second order while one
 * is in flight, so a customer who dismissed the sheet would be locked out of
 * recharging until this runs.
 */
async function expireAbandonedFtthRecharges(): Promise<void> {
    try {
        const result = await db.execute(sql`
            UPDATE ftth_recharges
            SET status = 'failed',
                failure_reason = COALESCE(failure_reason, 'Abandoned at payment'),
                updated_at = NOW()
            WHERE status IN ('created', 'pending')
              AND created_at < NOW() - INTERVAL '30 minutes'
        `) as any;

        const closed = result?.rowCount ?? 0;
        if (closed > 0) logger.info(`[CRON] Closed ${closed} abandoned FTTH recharge(s)`);
    } catch (error: any) {
        logger.error('[CRON] FTTH recharge cleanup failed', { error: error.message });
    }
}

export function startBackgroundJobs(): void {
    logger.info('[CRON] Starting background job scheduler');

    // Security 3.1: encrypted copies of identity and bank numbers. Does nothing
    // unless PII_SEAL=1 and PII_ENCRYPTION_KEY are set (the approved data step).
    if (process.env.PII_SEAL === '1') {
        const seal = () => { import('./pii-seal.service').then(m => m.PiiSeal.run()).then(r => { if (r.skipped) logger.warn('[PII] sealing skipped', { reason: r.skipped }); }).catch(e => logger.error('[JOBS] PII sealing failed', { error: e?.message })); };
        intervals.push(setTimeout(seal, 60_000));   // first run a minute after start (clearInterval clears it too)
        intervals.push(setInterval(seal, 10 * 60_000));
    }

    // Cashfree payments whose webhook never arrived (open links and pay-link orders, every 10 minutes).
    intervals.push(setInterval(() => { import('./cashfree-pg-webhook.service').then(m => m.CashfreePgWebhook.sweep()).catch(e => logger.error('[JOBS] Cashfree sweep failed', { error: e?.message })); }, 10 * 60_000));

    // Safety: a critical case nobody picked up in 2 minutes goes to the safety lead (every minute).
    intervals.push(setInterval(() => { import('./safety.service').then(m => m.SafetyService.escalate()).catch(e => logger.error('[JOBS] safety escalation failed', { error: e?.message })); }, 60_000));
    // Trips: the evening-before reminder and the late-driver alert (every 15 minutes).
    intervals.push(setInterval(() => { import('./travel.service').then(m => m.TravelService.tripDayJobs()).catch(e => logger.error('[JOBS] trip day jobs failed', { error: e?.message })); }, FIFTEEN_MINUTES));

    // Trips on the road: no signal, off the route, long stop, night driving (every 5 minutes).
    intervals.push(setInterval(() => { import('./trip-live.service').then(m => m.TripLiveService.liveAlerts()).catch(e => logger.error('[JOBS] live trip alerts failed', { error: e?.message })); }, 5 * 60_000));
    // Trip locations older than 30 days (kept when the trip has a safety case), daily.
    intervals.push(setInterval(() => { import('./trip-live.service').then(m => m.TripLiveService.prune()).catch(e => logger.error('[JOBS] trip location prune failed', { error: e?.message })); }, DAY));

    // Store: lapsed stock holds back on the shelf (every minute); payments the app and webhook
    // both missed applied from Razorpay, and receipt vouchers not issued at payment (every 5 minutes).
    // Each is idempotent, so a second server instance running them too is harmless.
    intervals.push(setInterval(() => { import('./store/checkout.service').then(m => m.StoreCheckout.expireHolds()).catch(e => logger.error('[JOBS] store hold expiry failed', { error: e?.message })); }, 60 * 1000));
    intervals.push(setInterval(() => { import('./store/checkout.service').then(async m => { await m.StoreCheckout.reconcile(); await m.StoreCheckout.backfillVouchers(); }).catch(e => logger.error('[JOBS] store reconcile failed', { error: e?.message })); }, 5 * 60 * 1000));
    // India Post: where each open parcel is (the webhook brings most events sooner; this catches the rest).
    intervals.push(setInterval(() => { import('./store/parcels.service').then(m => m.StoreParcels.syncTracking()).catch(e => logger.error('[JOBS] India Post tracking failed', { error: e?.message })); }, 30 * 60 * 1000));

    // Partner payouts on each partner's schedule (acts once a day per partner; idempotent).
    intervals.push(setInterval(() => { import('./partner-payouts.service').then(m => m.PartnerPayouts.runScheduled()).catch(e => logger.error('[JOBS] partner payouts failed', { error: e?.message })); }, HOUR));

    // Run wallet release every hour
    intervals.push(setInterval(releaseHeldWalletFunds, HOUR));
    // Run initial check after 30 seconds (give server time to start)
    setTimeout(releaseHeldWalletFunds, 30000);

    // Run return window expiry every hour
    intervals.push(setInterval(expireReturnWindows, HOUR));
    setTimeout(expireReturnWindows, 35000);

    // Run OTP cleanup daily
    intervals.push(setInterval(cleanupExpiredOtps, DAY));

    // Runs on the same cadence as the assignment sweeps; abandoned payments are
    // discovered quickly enough that a customer retrying is not blocked by one.
    void expireAbandonedBookings();
    intervals.push(setInterval(expireAbandonedBookings, FIFTEEN_MINUTES));
    setTimeout(cleanupExpiredOtps, 40000);

    // Run notification cleanup weekly
    intervals.push(setInterval(cleanupOldNotifications, WEEK));
    setTimeout(cleanupOldNotifications, 45000);

    // Run low stock alerts every 6 hours
    intervals.push(setInterval(checkLowStockAlerts, SIX_HOURS));
    setTimeout(checkLowStockAlerts, 50000);

    // B2B orders waiting on a person, every 6 hours, offset from the stock job.
    intervals.push(setInterval(alertStaleB2bOrders, SIX_HOURS));
    intervals.push(setInterval(issueMonthlyFeeInvoices, SIX_HOURS));
    setTimeout(issueMonthlyFeeInvoices, 80000);
    intervals.push(setInterval(issueMonthlySubcontractInvoices, SIX_HOURS));
    setTimeout(issueMonthlySubcontractInvoices, 85000);
    // Partner jobs past their assign-by time, and job values past their hold.
    intervals.push(setInterval(partnerFieldTick, FIFTEEN_MINUTES));
    // Hall holds run in hours, so a lapsed one is released within five minutes.
    intervals.push(setInterval(celebrationsTick, 5 * 60 * 1000));
    setTimeout(celebrationsTick, 115000);
    intervals.push(setInterval(newsTick, 60 * 60 * 1000));
    // Newspapers: scheduled editions go live on the minute they were set for.
    intervals.push(setInterval(() => { import('./news.service').then(m => m.NewsService.releaseDue()).catch(e => logger.error('[JOBS] news release failed', { error: e?.message })); }, 60 * 1000));
    setTimeout(newsTick, 125000);
    intervals.push(setInterval(billDueRetainers, SIX_HOURS));
    // Withdrawals sent to Cashfree and still "processing": ask Cashfree how each ended, and
    // put the money back in the expert's wallet if it failed (services/payout-sync.service.ts).
    intervals.push(setInterval(() => { import('./payout-sync.service').then(m => m.syncProcessingPayouts()).catch(e => logger.error('[JOBS] payout sync failed', { error: e?.message })); }, FIFTEEN_MINUTES));
    intervals.push(setInterval(marketplaceTick, SIX_HOURS));
    setTimeout(marketplaceTick, 100000);
    intervals.push(setInterval(marketplaceScores, DAY));
    setTimeout(marketplaceScores, 110000);
    setTimeout(billDueRetainers, 95000);
    setTimeout(partnerFieldTick, 75000);
    setTimeout(alertStaleB2bOrders, 70000);

    // Run refresh token cleanup daily
    intervals.push(setInterval(cleanupExpiredRefreshTokens, DAY));
    setTimeout(cleanupExpiredRefreshTokens, 55000);

    // PHASE 6: Revert stale assignments every 15 minutes
    intervals.push(setInterval(revertStaleAssignments, FIFTEEN_MINUTES));
    setTimeout(revertStaleAssignments, 60000);

    // Nudge experts on unaccepted assignments every 15 minutes. Offset from the
    // revert job so a booking is reverted before it can be reminded again.
    intervals.push(setInterval(remindPendingAssignments, FIFTEEN_MINUTES));
    setTimeout(remindPendingAssignments, 90000);

    // Wallet reconciliation, every six hours.
    //
    // The balance is a parallel number to the ledger, written by twelve code
    // paths, and nothing enforced that they agree. Drift was therefore silent:
    // a live partner was found holding money the ledger could not explain, and
    // only because he complained about something unrelated. This is what makes
    // the next one loud instead.
    //
    // Read-only. It reports and never repairs.
    intervals.push(setInterval(reconciliationSweep, SIX_HOURS));
    setTimeout(reconciliationSweep, 180000);

    // Broadband renewal reminders: each of the last 5 days, from 9 AM IST.
    // Every 15 minutes is safe: each reminder is claimed once in
    // ftth_renewal_reminders, so restarts and repeat runs send nothing twice.
    intervals.push(setInterval(remindFtthRenewals, FIFTEEN_MINUTES));
    setTimeout(remindFtthRenewals, 120000);

    // Release recharges abandoned at the payment sheet, so a customer who
    // dismissed it is not locked out of recharging by the in-flight guard.
    intervals.push(setInterval(expireAbandonedFtthRecharges, FIFTEEN_MINUTES));
    setTimeout(expireAbandonedFtthRecharges, 150000);

    logger.info('[CRON] Background jobs scheduled: wallet-release(1h), return-expiry(1h), otp-cleanup(24h), notification-cleanup(7d), low-stock-alerts(6h), refresh-token-cleanup(24h), assignment-timeout(15m), assignment-reminder(15m), abandoned-bookings(15m), ftth-renewal-reminders(15m, once per day each), ftth-abandoned-recharges(15m), wallet-reconciliation(6h)');
}

/**
 * Stop all background jobs.
 * Call this during graceful shutdown.
 */
export function stopBackgroundJobs(): void {
    logger.info('[CRON] Stopping background jobs');
    for (const interval of intervals) {
        clearInterval(interval);
    }
    intervals = [];
}
