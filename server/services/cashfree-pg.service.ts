/**
 * Cashfree Payment Gateway (collections). Not the payouts client: that is
 * cashfree.service.ts, with its own keys.
 *
 * Env:
 *   CASHFREE_PG_APP_ID, CASHFREE_PG_SECRET_KEY   from Cashfree → Payment Gateway → Developers → API Keys
 *   CASHFREE_PG_ENV                              SANDBOX (default) | PRODUCTION; picks the base URL
 *   CASHFREE_PG_FLOWS                            which flows use Cashfree instead of Razorpay, comma-separated:
 *                                                  call_links  (call-booking payment links)
 *                                                  travel_links (trip advance links)
 *                                                  pay_links   (partner pay-link web page)
 *                                                  app_bookings, app_shop, app_b2b, app_ftth, app_parts
 *                                                              (in the app, 1.0.42+; see app-pay.service.ts)
 *                                                Empty: everything stays on Razorpay. Remove a flow to fall back.
 *
 * Amounts at Cashfree are rupees (decimals), not paise. Nothing is marked paid
 * on a webhook or a browser callback alone: the link or order is fetched back
 * from Cashfree first. Webhooks are signed Base64(HMAC-SHA256(timestamp + raw
 * body, secret key)).
 *
 * Stored ids: a Cashfree payment is kept as `cfpay_<cf_payment_id>` in the
 * payment-id columns (razorpay_payment_id, advance_payment_id, ...) so every
 * later step (refunds, receipts) can tell which gateway took the money; the
 * order id beside it is Cashfree's order_id, which refunds are keyed by.
 */
import crypto from 'crypto';
import logger from '../lib/logger';
import { publicAppUrl } from '../lib/public-url';

export type CashfreeFlow = 'call_links' | 'travel_links' | 'pay_links'
    // Inside the app (app-pay.service.ts), only for apps that say they can (X-Pay-Providers: cashfree).
    | 'app_bookings' | 'app_shop' | 'app_b2b' | 'app_ftth' | 'app_parts';

const API_VERSION = process.env.CASHFREE_PG_API_VERSION || '2026-01-01';
export const CF_PAYMENT_PREFIX = 'cfpay_';
/** Our link ids at Cashfree start with this, so cancel/fetch know the gateway. */
export const CF_LINK_PREFIX = 'cfl_';

export class CashfreePgError extends Error {
    constructor(message: string, public status: number, public code?: string) { super(message); }
}

export interface CfLink {
    cf_link_id: number | string; link_id: string; link_url: string; link_status: string;
    link_amount: number | string; link_amount_paid: number | string; link_notes?: Record<string, string>;
}
export interface CfOrder {
    cf_order_id: string | number; order_id: string; order_status: string; order_amount: number | string;
    payment_session_id?: string; order_tags?: Record<string, string> | null;
}
export interface CfPayment {
    cf_payment_id: string | number; order_id: string; payment_status: string; payment_amount: number | string;
    payment_group?: string; payment_time?: string;
}

const paise = (rupees: number | string) => Math.round(Number(rupees) * 100);
const rupees = (p: number) => Math.round(p) / 100;

export class CashfreePg {
    static configured(): boolean {
        return !!(process.env.CASHFREE_PG_APP_ID && process.env.CASHFREE_PG_SECRET_KEY);
    }
    static production(): boolean { return (process.env.CASHFREE_PG_ENV ?? '').toUpperCase() === 'PRODUCTION'; }
    static mode(): 'production' | 'sandbox' { return this.production() ? 'production' : 'sandbox'; }
    private static base() { return this.production() ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg'; }

    /** Whether a flow takes payments through Cashfree (and the keys are there). */
    static on(flow: CashfreeFlow): boolean {
        if (!this.configured()) return false;
        return (process.env.CASHFREE_PG_FLOWS ?? '').split(',').map(s => s.trim().toLowerCase()).includes(flow);
    }

    static isCfPayment(id: string | null | undefined): boolean { return !!id && id.startsWith(CF_PAYMENT_PREFIX); }
    static isCfLink(id: string | null | undefined): boolean { return !!id && id.startsWith(CF_LINK_PREFIX); }
    static paymentRef(cfPaymentId: string | number) { return `${CF_PAYMENT_PREFIX}${cfPaymentId}`; }
    static toPaise = paise;

    /** A 10-digit Indian mobile from whatever we hold (+91..., spaces). Cashfree requires one. */
    static phone10(p: string | null | undefined): string {
        const d = String(p ?? '').replace(/\D/g, '');
        const t = d.length > 10 ? d.slice(-10) : d;
        return /^[6-9]\d{9}$/.test(t) ? t : '9999999999';
    }
    /** Ids at Cashfree: [A-Za-z0-9_-], at most 50 characters. */
    static safeId(s: string, max = 50) { return s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, max); }

    private static async call<T>(method: 'GET' | 'POST', path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
        if (!this.configured()) throw new CashfreePgError('Cashfree payment gateway keys are not set', 503, 'NOT_CONFIGURED');
        const res = await fetch(this.base() + path, {
            method,
            headers: {
                'x-client-id': process.env.CASHFREE_PG_APP_ID!,
                'x-client-secret': process.env.CASHFREE_PG_SECRET_KEY!,
                'x-api-version': API_VERSION,
                'Content-Type': 'application/json',
                Accept: 'application/json',
                ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(20_000),
        });
        const text = await res.text();
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        if (!res.ok) {
            const msg = json?.message ?? (text.slice(0, 200) || res.statusText);
            logger.warn(`[CASHFREE_PG] ${method} ${path} → ${res.status} ${json?.code ?? ''}: ${msg}`);
            throw new CashfreePgError(msg, res.status, json?.code);
        }
        return json as T;
    }

    // ── Payment links ────────────────────────────────────────────────────

    static async createLink(p: {
        linkId: string; amountPaise: number; purpose: string;
        customer: { name?: string | null; phone?: string | null; email?: string | null };
        expiresAt: Date; notify: { sms: boolean; email: boolean }; reminders?: boolean;
        notes: Record<string, string>; returnUrl?: string | null;
    }): Promise<CfLink> {
        const notifyUrl = this.webhookUrl();
        // Cashfree wants the expiry in the future with an offset, e.g. 2026-12-18T10:00:00+05:30.
        return this.call<CfLink>('POST', '/links', {
            link_id: p.linkId,
            link_amount: rupees(p.amountPaise),
            link_currency: 'INR',
            link_purpose: p.purpose.slice(0, 500),
            customer_details: {
                customer_phone: this.phone10(p.customer.phone),
                ...(p.customer.name ? { customer_name: p.customer.name.slice(0, 100) } : {}),
                ...(p.customer.email ? { customer_email: p.customer.email } : {}),
            },
            link_partial_payments: false,
            link_expiry_time: istIso(p.expiresAt),
            link_auto_reminders: !!p.reminders,
            link_notify: { send_sms: p.notify.sms, send_email: p.notify.email },
            link_meta: {
                ...(notifyUrl ? { notify_url: notifyUrl } : {}),
                ...(p.returnUrl ? { return_url: p.returnUrl } : {}),
                upi_intent: false,
            },
            link_notes: Object.fromEntries(Object.entries(p.notes).slice(0, 5)),
        }, `link:${p.linkId}`);
    }

    static fetchLink(linkId: string) { return this.call<CfLink>('GET', `/links/${encodeURIComponent(linkId)}`); }
    static cancelLink(linkId: string) { return this.call<CfLink>('POST', `/links/${encodeURIComponent(linkId)}/cancel`); }
    static linkOrders(linkId: string) { return this.call<CfOrder[]>('GET', `/links/${encodeURIComponent(linkId)}/orders?status=PAID`); }

    /**
     * A link's payment as Cashfree has it, fetched back (never taken from a
     * webhook body): null until the link is fully paid.
     */
    static async paidLink(linkId: string): Promise<null | { link: CfLink; orderId: string; paymentRef: string; amountPaise: number; method: string | null }> {
        const link = await this.fetchLink(linkId);
        if (link.link_status !== 'PAID') return null;
        const orders = await this.linkOrders(linkId);
        const order = (orders ?? []).find(o => o.order_status === 'PAID');
        if (!order) return null;
        const pay = await this.successfulPayment(order.order_id);
        if (!pay) return null;
        return { link, orderId: order.order_id, paymentRef: this.paymentRef(pay.cf_payment_id), amountPaise: paise(pay.payment_amount), method: pay.payment_group ?? null };
    }

    // ── Orders (web checkout) ────────────────────────────────────────────

    static async createOrder(p: {
        orderId: string; amountPaise: number; customer: { id: string; name?: string | null; phone?: string | null; email?: string | null };
        returnUrl?: string; note?: string; tags?: Record<string, string>; expiresAt?: Date;
    }): Promise<CfOrder> {
        const notifyUrl = this.webhookUrl();
        return this.call<CfOrder>('POST', '/orders', {
            order_id: p.orderId,
            order_amount: rupees(p.amountPaise),
            order_currency: 'INR',
            customer_details: {
                customer_id: this.safeId(p.customer.id),
                customer_phone: this.phone10(p.customer.phone),
                ...(p.customer.name ? { customer_name: p.customer.name.slice(0, 100) } : {}),
                ...(p.customer.email ? { customer_email: p.customer.email } : {}),
            },
            order_meta: { ...(p.returnUrl ? { return_url: p.returnUrl } : {}), ...(notifyUrl ? { notify_url: notifyUrl } : {}) },
            ...(p.note ? { order_note: p.note.slice(0, 200) } : {}),
            ...(p.tags ? { order_tags: p.tags } : {}),
            ...(p.expiresAt ? { order_expiry_time: istIso(p.expiresAt) } : {}),
        }, `order:${p.orderId}`);
    }

    static fetchOrder(orderId: string) { return this.call<CfOrder>('GET', `/orders/${encodeURIComponent(orderId)}`); }
    static orderPayments(orderId: string) { return this.call<CfPayment[]>('GET', `/orders/${encodeURIComponent(orderId)}/payments`); }

    static async successfulPayment(orderId: string): Promise<CfPayment | null> {
        const pays = await this.orderPayments(orderId);
        return (pays ?? []).find(p => p.payment_status === 'SUCCESS') ?? null;
    }

    /** An order as Cashfree has it: null until it is PAID. */
    static async paidOrder(orderId: string): Promise<null | { order: CfOrder; paymentRef: string; amountPaise: number; method: string | null }> {
        const order = await this.fetchOrder(orderId);
        if (order.order_status !== 'PAID') return null;
        const pay = await this.successfulPayment(orderId);
        if (!pay) return null;
        return { order, paymentRef: this.paymentRef(pay.cf_payment_id), amountPaise: paise(pay.payment_amount), method: pay.payment_group ?? null };
    }

    // ── Refunds ──────────────────────────────────────────────────────────

    /** Refunds are keyed by order at Cashfree; refundId is ours and must be unique. */
    static async refund(orderId: string, refundId: string, amountPaise: number, note: string) {
        return this.call<{ cf_refund_id: string | number; refund_id: string; refund_status: string; refund_amount: number }>(
            'POST', `/orders/${encodeURIComponent(orderId)}/refunds`,
            { refund_id: this.safeId(refundId, 40), refund_amount: rupees(amountPaise), refund_note: note.slice(0, 100) },
            `refund:${refundId}`,
        );
    }
    static fetchRefund(orderId: string, refundId: string) {
        return this.call<{ refund_id: string; order_id: string; refund_status: string; refund_amount: number | string; refund_arn?: string | null }>(
            'GET', `/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}`);
    }
    static newRefundId(tag: string) { return this.safeId(`rf_${tag}_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`, 40); }

    // ── Webhooks ─────────────────────────────────────────────────────────

    static webhookUrl(): string | null {
        // app.unitefix.com in production (it serves /api too); never the onrender.com address, which is being closed.
        const base = (process.env.CASHFREE_PG_WEBHOOK_BASE || publicAppUrl() || '').trim().replace(/\/+$/, '');
        return /^https:\/\//.test(base) ? `${base}/api/webhooks/cashfree-pg` : null;
    }

    /** Base64(HMAC-SHA256(timestamp + rawBody)), compared in constant time; stale timestamps refused. */
    static verifyWebhook(rawBody: string, timestamp: string | undefined, signature: string | undefined, now = Date.now()): boolean {
        const secret = process.env.CASHFREE_PG_SECRET_KEY;
        if (!secret || !timestamp || !signature) return false;
        const ts = Number(timestamp);
        // Cashfree sends milliseconds; allow a day of redelivery lag but no replays older than that.
        if (Number.isFinite(ts) && Math.abs(now - (ts < 1e12 ? ts * 1000 : ts)) > 24 * 3600_000) return false;
        const expected = crypto.createHmac('sha256', secret).update(timestamp + rawBody).digest('base64');
        const a = Buffer.from(expected), b = Buffer.from(signature);
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
}

/** 2026-12-18T15:30:00+05:30 for a Date. */
function istIso(d: Date): string {
    const ist = new Date(d.getTime() + 5.5 * 3600_000);
    return ist.toISOString().replace(/\.\d{3}Z$/, '+05:30');
}
