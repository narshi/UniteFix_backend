/**
 * Cashfree payment-gateway events (POST /api/webhooks/cashfree-pg), and the
 * sweep that catches anything a webhook missed.
 *
 * The signature only proves Cashfree sent it; what was paid is always fetched
 * back from Cashfree before anything is marked paid. Every step is idempotent:
 * Cashfree delivers at least once, and the sweep may get there first.
 *
 *   PAYMENT_LINK_EVENT        call-booking fee / trip advance links (cfl_...)
 *   PAYMENT_SUCCESS_WEBHOOK   partner pay-link orders (pl_<id>_...); link orders are left to the link event
 *   REFUND_STATUS_WEBHOOK     refunds made through Cashfree (SUCCESS / CANCELLED)
 */
import { and, eq, isNotNull, like, sql } from 'drizzle-orm';
import { db } from '../db';
import { partnerPayLinks, serviceRequests, travelTrips } from '@shared/schema';
import logger from '../lib/logger';
import { CashfreePg } from './cashfree-pg.service';
import { CF_APP_ORDER } from './app-pay.service';

export class CashfreePgWebhook {
    static async handle(event: any): Promise<string> {
        const type = String(event?.type ?? '');
        const data = event?.data ?? {};
        if (type === 'PAYMENT_LINK_EVENT') return this.linkEvent(String(data.link_id ?? ''));
        if (type === 'PAYMENT_SUCCESS_WEBHOOK') {
            const orderId = String(data?.order?.order_id ?? '');
            if (CF_APP_ORDER.test(orderId)) {
                const { AppPay } = await import('./app-pay.service');
                const s = await AppPay.settle(orderId);
                return `app order ${orderId}: ${s ? 'settled' : 'not paid yet'}`;
            }
            const { PartnerPayLinkService } = await import('./partner-pay-links.service');
            const r = await PartnerPayLinkService.applyCashfreeOrder(orderId);
            return r.handled ? `pay link order ${orderId}: ${r.paid ? 'applied' : 'not paid yet'}` : `order ${orderId} is not a pay-link order`;
        }
        if (type === 'REFUND_STATUS_WEBHOOK') return this.refundEvent(data?.refund ?? {});
        return `ignored ${type || 'unknown'}`;
    }

    /** A link changed: fetch it back and act on what Cashfree says now. */
    static async linkEvent(linkId: string): Promise<string> {
        if (!CashfreePg.isCfLink(linkId)) return `link ${linkId || '?'} is not ours`;
        const link = await CashfreePg.fetchLink(linkId);
        const notes = link.link_notes ?? {};
        if (link.link_status === 'PAID') {
            const paid = await CashfreePg.paidLink(linkId);
            if (!paid) return `link ${linkId} PAID but no successful payment found yet`;
            const pay = { id: paid.paymentRef, order_id: paid.orderId, amount: paid.amountPaise, method: paid.method };
            if (notes.travel_trip_id) {
                const { TravelService } = await import('./travel.service');
                const r = await TravelService.advancePaid(Number(notes.travel_trip_id), { paymentId: pay.id, amountPaise: pay.amount, linkId });
                return `trip advance ${r.handled ? 'recorded' : 'not matched'}`;
            }
            const { CallBookingService } = await import('./call-booking.service');
            const r = await CallBookingService.linkPaidWith({ serviceRequestId: Number(notes.service_request_id), linkId, provider: 'cashfree', pay });
            return `booking fee ${r.handled ? 'recorded' : 'not matched'}`;
        }
        if (link.link_status === 'EXPIRED' || link.link_status === 'CANCELLED') {
            const status = link.link_status === 'EXPIRED' ? 'expired' : 'cancelled';
            const { CallBookingService } = await import('./call-booking.service');
            const { TravelService } = await import('./travel.service');
            await CallBookingService.linkEndedById(linkId, status);
            await TravelService.linkEndedById(linkId, status);
            return `link ${status}`;
        }
        return `link ${link.link_status}`;
    }

    /** REFUND_STATUS_WEBHOOK, recorded like Razorpay's refund.processed / refund.failed. */
    static async refundEvent(refund: any): Promise<string> {
        const status = String(refund?.refund_status ?? '');
        const kind = status === 'SUCCESS' ? 'processed' : status === 'CANCELLED' ? 'failed' : null;
        if (!kind || !refund?.refund_id) return `refund ${refund?.refund_id ?? '?'} ${status || 'unknown'}`;
        const { RefundStatusService } = await import('./refund-status.service');
        const r = await RefundStatusService.applyWebhook(kind, {
            id: String(refund.refund_id), amount: CashfreePg.toPaise(refund.refund_amount ?? 0), payment_id: null,
            status: status.toLowerCase(), acquirer_data: { arn: refund.refund_arn ?? null }, notes: null,
        });
        if (r) {
            const { BookingNotifications } = await import('./booking-notifications');
            if (kind === 'processed') void BookingNotifications.refundCompleted(r.serviceRequestId, r.amountRupees, r.reference);
            else void BookingNotifications.refundFailed(r.serviceRequestId, r.amountRupees);
        }
        return `refund ${kind}`;
    }

    /**
     * Open Cashfree links and pay-link orders, checked with Cashfree: anything
     * paid whose webhook never arrived is applied. Every 10 minutes; cheap
     * when nothing is open.
     */
    static async sweep(): Promise<{ checked: number; changed: number }> {
        if (!CashfreePg.configured()) return { checked: 0, changed: 0 };
        let checked = 0, changed = 0;
        const recent = sql`NOW() - INTERVAL '8 days'`;
        const links = [
            ...(await db.select({ id: serviceRequests.paymentLinkId }).from(serviceRequests).where(and(
                like(serviceRequests.paymentLinkId, 'cfl\\_%'), eq(serviceRequests.paymentLinkStatus, 'created'), sql`${serviceRequests.updatedAt} > ${recent}`)).limit(200)),
            ...(await db.select({ id: travelTrips.paymentLinkId }).from(travelTrips).where(and(
                like(travelTrips.paymentLinkId, 'cfl\\_%'), eq(travelTrips.paymentLinkStatus, 'created'), sql`${travelTrips.updatedAt} > ${recent}`)).limit(200)),
        ];
        for (const { id } of links) {
            if (!id) continue;
            checked++;
            try { const r = await this.linkEvent(id); if (/recorded|expired|cancelled/.test(r)) changed++; }
            catch (e: any) { logger.warn(`[CASHFREE_PG] sweep: link ${id} not checked: ${e?.message}`); }
        }
        const orders = await db.select({ orderId: partnerPayLinks.razorpayOrderId }).from(partnerPayLinks).where(and(
            eq(partnerPayLinks.status, 'open'), isNotNull(partnerPayLinks.razorpayOrderId), like(partnerPayLinks.razorpayOrderId, 'pl\\_%'))).limit(200);
        if (orders.length) {
            const { PartnerPayLinkService } = await import('./partner-pay-links.service');
            for (const { orderId } of orders) {
                // pl_<link>_<time in base 36>: an order is only payable for 30 minutes, so stop asking after a day.
                const made = parseInt(String(orderId).split('_')[2] ?? '', 36);
                if (!Number.isFinite(made) || Date.now() - made > 86_400_000) continue;
                checked++;
                try { const r = await PartnerPayLinkService.applyCashfreeOrder(orderId!); if (r.handled && r.paid) changed++; }
                catch (e: any) { logger.warn(`[CASHFREE_PG] sweep: order ${orderId} not checked: ${e?.message}`); }
            }
        }
        // Cashfree refunds still waiting (the dashboard offers no refund webhook for every account): asked for, and
        // recorded exactly as REFUND_STATUS_WEBHOOK would be. Refunds from the last 15 days.
        const waiting = await db.execute(sql`
            SELECT i.razorpay_order_id AS order_id, i.metadata->>'refundId' AS refund_id
              FROM payment_transactions i
             WHERE i.event_type = 'refund_initiated' AND i.razorpay_payment_id LIKE 'cfpay\\_%'
               AND i.razorpay_order_id IS NOT NULL AND i.created_at > NOW() - INTERVAL '15 days'
               AND NOT EXISTS (SELECT 1 FROM payment_transactions d
                                WHERE d.event_type IN ('refund_processed', 'refund_failed') AND d.metadata->>'refundId' = i.metadata->>'refundId')
             LIMIT 100`);
        for (const r of ((waiting as any).rows ?? waiting) as Array<{ order_id: string; refund_id: string }>) {
            if (!r.refund_id) continue;
            checked++;
            try {
                const rf = await CashfreePg.fetchRefund(r.order_id, r.refund_id);
                const res = await this.refundEvent(rf);
                if (/processed|failed/.test(res)) changed++;
            } catch (e: any) { logger.warn(`[CASHFREE_PG] sweep: refund ${r.refund_id} not checked: ${e?.message}`); }
        }
        // App payments whose app closed before it could confirm, and whose webhook never came.
        const { AppPay } = await import('./app-pay.service');
        const app = await AppPay.sweep();
        checked += app.checked; changed += app.settled;
        if (changed) logger.info(`[CASHFREE_PG] sweep applied ${changed} of ${checked} open Cashfree payment(s)`);
        return { checked, changed };
    }
}
