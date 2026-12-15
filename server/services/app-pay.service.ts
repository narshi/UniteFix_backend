/**
 * Payments inside the UniteFix app through Cashfree (Phase B).
 *
 * Which gateway: Cashfree only when BOTH
 *   - the flow is switched on: CASHFREE_PG_FLOWS lists app_bookings, app_shop,
 *     app_b2b, app_ftth or app_parts; and
 *   - the app says it can: header X-Pay-Providers contains "cashfree" (sent by
 *     app 1.0.42 and later). Older apps never send it and keep Razorpay.
 *
 * An app order at Cashfree is `app_<kind>_<time><random>`. It carries the same
 * notes a Razorpay order does, as Cashfree order tags, and is recorded as an
 * order_created row (metadata.provider = 'cashfree') so the sweep can find it.
 *
 * Settling: the order is fetched back from Cashfree; only a PAID one is run
 * through PaymentService.handleWebhook('payment.captured', …) — the same,
 * idempotent path a Razorpay capture takes — with the payment stored as
 * cfpay_<id>. The app's verify call, Cashfree's webhook and the sweep all
 * settle this way, so whichever comes first wins and the rest change nothing.
 */
import crypto from 'crypto';
import type { Request } from 'express';
import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '../db';
import { paymentTransactions, users } from '@shared/schema';
import logger from '../lib/logger';
import { publicAppUrl } from '../lib/public-url';
import { CashfreePg, type CashfreeFlow } from './cashfree-pg.service';

export type AppFlow = Extract<CashfreeFlow, `app_${string}`>;
export const CF_APP_ORDER = /^app_[a-z]+_[a-z0-9]+$/;

export interface CashfreeCheckout { orderId: string; paymentSessionId: string; environment: 'SANDBOX' | 'PRODUCTION' }

export class AppPay {
    /** Whether this request's payment goes through Cashfree. */
    static useCashfree(req: Pick<Request, 'get'> | null | undefined, flow: AppFlow): boolean {
        if (!req || !CashfreePg.on(flow)) return false;
        return String(req.get('x-pay-providers') ?? '').toLowerCase().split(/[\s,]+/).includes('cashfree');
    }

    /**
     * A Cashfree order for an app payment. notes are the Razorpay notes the flow
     * already uses (payment_type, ids); they come back as tags when settling.
     */
    static async createOrder(p: {
        kind: string; amountPaise: number; notes: Record<string, string>;
        customer: { id: string | number; name?: string | null; phone?: string | null; email?: string | null };
        link?: { serviceRequestId?: number; ftthRechargeId?: number; b2bOrderId?: number; partnerDepositId?: number };
        note?: string;
    }): Promise<CashfreeCheckout> {
        const orderId = `app_${p.kind.replace(/[^a-z]/g, '')}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
        // Cashfree requires the customer's phone: taken from their account when the caller has only the id.
        if (!p.customer.phone && /^\d+$/.test(String(p.customer.id))) {
            const [u] = await db.select({ phone: users.phone, email: users.email, name: users.username }).from(users).where(eq(users.id, Number(p.customer.id))).limit(1);
            if (u) p = { ...p, customer: { ...p.customer, phone: u.phone, email: p.customer.email ?? u.email, name: p.customer.name ?? u.name } };
        }
        const tags = Object.fromEntries(Object.entries(p.notes).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v).slice(0, 200)]));
        const o = await CashfreePg.createOrder({
            orderId, amountPaise: p.amountPaise,
            customer: { id: `u${p.customer.id}`, name: p.customer.name ?? null, phone: p.customer.phone ?? null, email: p.customer.email ?? null },
            // The app SDK returns to the app itself; this page is only used if a bank step escapes to a browser.
            // Only if a bank step ever escapes to a browser; the app's SDK returns to the app.
            returnUrl: /^https:\/\//.test(publicAppUrl()) ? `${publicAppUrl()}/?cf_order={order_id}` : undefined,
            note: p.note, tags,
        });
        if (!o.payment_session_id) throw new Error('Cashfree did not return a payment session');
        await db.insert(paymentTransactions).values({
            serviceRequestId: p.link?.serviceRequestId ?? null, ftthRechargeId: p.link?.ftthRechargeId ?? null,
            b2bOrderId: p.link?.b2bOrderId ?? null, partnerDepositId: p.link?.partnerDepositId ?? null,
            razorpayOrderId: orderId, amount: Math.round(p.amountPaise), currency: 'INR',
            eventType: 'order_created' as any, status: 'pending' as any,
            metadata: { provider: 'cashfree', paymentType: p.notes.payment_type ?? null, ...(p.notes.customer_id ? { customerId: Number(p.notes.customer_id) } : {}) },
        });
        return { orderId, paymentSessionId: o.payment_session_id, environment: CashfreePg.production() ? 'PRODUCTION' : 'SANDBOX' };
    }

    /**
     * Settle an app order if Cashfree says it is paid. null while it is not.
     * Returns the ids to carry on with, as a Razorpay verify would have them.
     */
    static async settle(orderId: string): Promise<null | { orderId: string; paymentId: string; amountPaise: number; method: string | null; notes: Record<string, string> }> {
        if (!CF_APP_ORDER.test(orderId)) return null;
        const paid = await CashfreePg.paidOrder(orderId);
        if (!paid) return null;
        const notes = (paid.order.order_tags ?? {}) as Record<string, string>;
        const { PaymentService } = await import('./payment.service');
        await PaymentService.handleWebhook('payment.captured', {
            payment: { entity: { id: paid.paymentRef, order_id: orderId, amount: paid.amountPaise, method: paid.method, notes, provider: 'cashfree' } },
        });
        return { orderId, paymentId: paid.paymentRef, amountPaise: paid.amountPaise, method: paid.method, notes };
    }

    /**
     * The app's verify body, for either gateway. Cashfree: { cf_order_id }, settled
     * as above. Razorpay: the three signed values, checked by the caller's own
     * signature check (passed in, so each flow keeps its rules).
     */
    static async verified(body: any, razorpaySignatureOk: (orderId: string, paymentId: string, signature: string) => boolean):
        Promise<{ ok: true; provider: 'cashfree' | 'razorpay'; orderId: string; paymentId: string; signature: string | null } | { ok: false; code: 'PENDING' | 'BAD_SIGNATURE' | 'MISSING'; message: string }> {
        if (typeof body?.cf_order_id === 'string') {
            if (!CF_APP_ORDER.test(body.cf_order_id)) return { ok: false, code: 'MISSING', message: 'Unknown payment.' };
            const s = await this.settle(body.cf_order_id);
            if (!s) return { ok: false, code: 'PENDING', message: 'We have not received this payment yet. If money left your account, it will show here within a few minutes.' };
            return { ok: true, provider: 'cashfree', orderId: s.orderId, paymentId: s.paymentId, signature: null };
        }
        const { razorpay_order_id: o, razorpay_payment_id: p, razorpay_signature: sg } = body ?? {};
        if (!o || !p || !sg) return { ok: false, code: 'MISSING', message: 'Missing payment details.' };
        if (!razorpaySignatureOk(String(o), String(p), String(sg))) return { ok: false, code: 'BAD_SIGNATURE', message: 'Payment could not be verified.' };
        return { ok: true, provider: 'razorpay', orderId: String(o), paymentId: String(p), signature: String(sg) };
    }

    /** App orders from the last two days, not yet settled, older than two minutes: asked about. */
    static async sweep(): Promise<{ checked: number; settled: number }> {
        const rows = await db.select({ orderId: paymentTransactions.razorpayOrderId }).from(paymentTransactions).where(and(
            eq(paymentTransactions.eventType, 'order_created' as any),
            sql`${paymentTransactions.metadata}->>'provider' = 'cashfree'`,
            sql`${paymentTransactions.razorpayOrderId} LIKE 'app\\_%'`,
            gt(paymentTransactions.createdAt, sql`NOW() - INTERVAL '2 days'`),
            sql`${paymentTransactions.createdAt} < NOW() - INTERVAL '2 minutes'`,
            sql`NOT EXISTS (SELECT 1 FROM payment_transactions c WHERE c.razorpay_order_id = ${paymentTransactions.razorpayOrderId}
                 AND c.event_type = 'payment_captured' AND c.amount > 0)`,
        )).limit(100);
        let settled = 0;
        for (const r of rows) {
            try { if (r.orderId && await this.settle(r.orderId)) settled++; }
            catch (e: any) { logger.warn(`[CASHFREE_PG] sweep: app order ${r.orderId} not checked: ${e?.message}`); }
        }
        return { checked: rows.length, settled };
    }
}
