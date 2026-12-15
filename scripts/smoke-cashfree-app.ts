/**
 * Cashfree payment gateway, Phase B: payments inside the app (app 1.0.42+).
 *
 * Orders are made and read at the Cashfree SANDBOX for real (sandbox keys in
 * CASHFREE_PG_APP_ID / CASHFREE_PG_SECRET_KEY). Only "Cashfree says it is
 * paid" is stood in for (a script cannot pay in the sandbox), and the refund
 * call is captured rather than sent. Razorpay keys are blanked, so nothing
 * reaches Razorpay. Test rows are removed at the end.
 *
 *   npx tsx scripts/smoke-cashfree-app.ts
 */
process.env.CASHFREE_PG_FLOWS = 'app_bookings,app_shop,app_b2b,app_ftth,app_parts';
process.env.CASHFREE_PG_ENV = 'SANDBOX';
for (const k of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'WHATSAPP_CLOUD_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']) delete process.env[k];

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { bootServer, check, summary, db } from './lib/hub-test-kit';
import { serviceRequests, users, paymentTransactions } from '../shared/schema';
import { CashfreePg } from '../server/services/cashfree-pg.service';
import { AppPay } from '../server/services/app-pay.service';
import { PaymentService } from '../server/services/payment.service';

const stamp = Date.now().toString(36);
const srIds: number[] = [], userIds: number[] = [], orders: string[] = [];
const rnd = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0');

// ── stand-ins: orders we say are paid; refunds captured ──
const paid = new Map<string, { payId: string; amountPaise: number }>();
const realPaidOrder = CashfreePg.paidOrder.bind(CashfreePg);
CashfreePg.paidOrder = async (orderId: string) => {
    const f = paid.get(orderId);
    if (!f) return realPaidOrder(orderId);
    const order = await CashfreePg.fetchOrder(orderId); // the real one: its tags are what settling reads
    return { order: { ...order, order_status: 'PAID' }, paymentRef: CashfreePg.paymentRef(f.payId), amountPaise: f.amountPaise, method: 'upi' };
};
const refunds: Array<{ orderId: string; refundId: string; amountPaise: number }> = [];
CashfreePg.refund = async (orderId: string, refundId: string, amountPaise: number) => {
    refunds.push({ orderId, refundId, amountPaise });
    return { cf_refund_id: 1, refund_id: refundId, refund_status: 'PENDING', refund_amount: amountPaise / 100 };
};
const sign = (body: string, ts: string) => crypto.createHmac('sha256', process.env.CASHFREE_PG_SECRET_KEY!).update(ts + body).digest('base64');

async function main() {
    if (!CashfreePg.configured()) { check('Cashfree sandbox keys are set', false); return; }
    const { base, close } = await bootServer();
    const call = async (path: string, body: unknown, token: string, cashfreeApp = true) => {
        const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(cashfreeApp ? { 'X-Pay-Providers': 'cashfree' } : {}) }, body: JSON.stringify(body ?? {}) });
        return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    const hook = async (event: unknown) => {
        const body = JSON.stringify(event), ts = String(Date.now());
        const r = await fetch(`${base}/api/webhooks/cashfree-pg`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': ts, 'x-webhook-signature': sign(body, ts) }, body });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    try {
        // ── which gateway ──
        const req = (h?: string) => ({ get: (n: string) => (n.toLowerCase() === 'x-pay-providers' ? h : undefined) }) as any;
        check('an app that says "cashfree" pays with Cashfree when the flow is on', AppPay.useCashfree(req('cashfree'), 'app_bookings') && AppPay.useCashfree(req('razorpay, cashfree'), 'app_shop'));
        check('an older app (no header) keeps Razorpay', !AppPay.useCashfree(req(undefined), 'app_bookings') && !AppPay.useCashfree(null, 'app_bookings'));
        const flows = process.env.CASHFREE_PG_FLOWS;
        process.env.CASHFREE_PG_FLOWS = 'pay_links';
        check('a flow not switched on keeps Razorpay even for a new app', !AppPay.useCashfree(req('cashfree'), 'app_bookings'));
        process.env.CASHFREE_PG_FLOWS = flows;

        // ── a customer and two bookings waiting for the booking fee ──
        let phone = '6' + rnd();
        while ((await db.select({ id: users.id }).from(users).where(eq(users.phone, phone))).length) phone = '6' + rnd();
        const mk = async (p: string) => {
            const [u] = await db.insert(users).values({ phone: p, username: `QA CFA ${stamp}`, role: 'user', homeAddress: 'QA', pinCode: '560011', phoneVerified: true } as any).returning();
            userIds.push(u.id);
            return { u, t: jwt.sign({ userId: u.id, role: 'user' }, process.env.JWT_SECRET as string, { expiresIn: '1h' }) };
        };
        const cust = await mk(phone);
        let phone2 = '7' + rnd();
        while ((await db.select({ id: users.id }).from(users).where(eq(users.phone, phone2))).length) phone2 = '7' + rnd();
        const other = await mk(phone2);
        const booking = async () => {
            const [sr] = await db.insert(serviceRequests).values({
                serviceId: `SR-QA-CFA-${stamp}-${srIds.length}`, userId: cust.u.id, serviceType: 'QA', description: 'qa', address: 'qa', status: 'created',
                bookingFee: 99, bookingFeeStatus: 'pending',
            } as any).returning();
            srIds.push(sr.id);
            return sr;
        };
        const row = async (id: number) => (await db.select().from(serviceRequests).where(eq(serviceRequests.id, id)))[0];
        const caps = async (orderId: string) => db.select().from(paymentTransactions).where(and(eq(paymentTransactions.razorpayOrderId, orderId), eq(paymentTransactions.eventType, 'payment_captured' as any)));

        const sr1 = await booking();
        const old = await call(`/api/customer/services/${sr1.id}/create-booking-payment`, {}, cust.t, false);
        check('older app: no Cashfree order made (Razorpay path; keys blank here so it errors)', old.status !== 200 && !(await db.select().from(paymentTransactions).where(eq(paymentTransactions.serviceRequestId, sr1.id))).length, JSON.stringify(old.body).slice(0, 160));

        const r1 = await call(`/api/customer/services/${sr1.id}/create-booking-payment`, {}, cust.t);
        const cf1 = r1.body?.razorpayOrder?.cashfree;
        if (cf1?.orderId) orders.push(cf1.orderId);
        check('new app: a Cashfree order with a payment session, sandbox', r1.status === 200 && /^app_booking_[a-z0-9]+$/.test(cf1?.orderId ?? '') && !!cf1?.paymentSessionId && cf1?.environment === 'SANDBOX', JSON.stringify(r1.body).slice(0, 300));
        const at = await CashfreePg.fetchOrder(cf1.orderId);
        check('…at Cashfree: ACTIVE, ₹99 in rupees, tagged with the booking and its kind', at.order_status === 'ACTIVE' && Number(at.order_amount) === 99
            && (at as any).order_tags?.service_request_id === String(sr1.id) && (at as any).order_tags?.payment_type === 'booking_charge', JSON.stringify(at).slice(0, 300));
        const [oc] = await db.select().from(paymentTransactions).where(and(eq(paymentTransactions.razorpayOrderId, cf1.orderId), eq(paymentTransactions.eventType, 'order_created' as any)));
        check('…recorded: order_created, linked to the booking, 9900 paise, provider cashfree', oc?.serviceRequestId === sr1.id && oc.amount === 9900 && (oc.metadata as any)?.provider === 'cashfree' && (oc.metadata as any)?.paymentType === 'booking_charge');

        const v0 = await call('/api/payments/verify', { cf_order_id: cf1.orderId }, cust.t);
        check('verify before paying: 409 PENDING, fee still pending', v0.status === 409 && v0.body?.code === 'PENDING' && (await row(sr1.id)).bookingFeeStatus === 'pending', JSON.stringify(v0.body));
        check('verify: a made-up order id is refused', (await call('/api/payments/verify', { cf_order_id: 'order_abc' }, cust.t)).status === 400);

        paid.set(cf1.orderId, { payId: `qa${stamp}1`, amountPaise: 9900 });
        const vx = await call('/api/payments/verify', { cf_order_id: cf1.orderId }, other.t);
        check("verify: someone else's booking is refused (403)", vx.status === 403, JSON.stringify(vx.body));
        const v1 = await call('/api/payments/verify', { cf_order_id: cf1.orderId }, cust.t);
        const c1 = await caps(cf1.orderId);
        const real = c1.filter(c => c.amount > 0);
        check('verify after paying: 200, booking fee paid', v1.status === 200 && (await row(sr1.id)).bookingFeeStatus === 'paid', JSON.stringify(v1.body));
        check('…money on record once: cfpay_ id, 9900 paise, linked to the booking', real.length === 1 && real[0].razorpayPaymentId === `cfpay_qa${stamp}1` && real[0].serviceRequestId === sr1.id && real[0].amount === 9900, JSON.stringify(c1.map(c => [c.amount, c.razorpayPaymentId])));
        const v2 = await call('/api/payments/verify', { cf_order_id: cf1.orderId }, cust.t);
        const w1 = await hook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: cf1.orderId } } });
        check('a repeated verify and the webhook change nothing more', v2.status === 200 && w1.status === 200 && (await caps(cf1.orderId)).length === c1.length);

        // ── paid, app closed: the webhook settles it ──
        const sr2 = await booking();
        const r2 = await call(`/api/customer/services/${sr2.id}/create-booking-payment`, {}, cust.t);
        const o2 = r2.body?.razorpayOrder?.cashfree?.orderId; if (o2) orders.push(o2);
        const w0 = await hook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: o2 } } });
        check('webhook for an app order Cashfree still has ACTIVE: nothing changes', w0.status === 200 && (await row(sr2.id)).bookingFeeStatus === 'pending', JSON.stringify(w0.body));
        paid.set(o2, { payId: `qa${stamp}2`, amountPaise: 9900 });
        const w2 = await hook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: o2 } } });
        check('webhook once Cashfree says paid: fee paid without the app', w2.status === 200 && (await row(sr2.id)).bookingFeeStatus === 'paid' && (await caps(o2)).filter(c => c.amount > 0).length === 1, JSON.stringify(w2.body));

        // ── paid, app closed, webhook lost: the sweep settles it ──
        const sr3 = await booking();
        const r3 = await call(`/api/customer/services/${sr3.id}/create-booking-payment`, {}, cust.t);
        const o3 = r3.body?.razorpayOrder?.cashfree?.orderId; if (o3) orders.push(o3);
        await db.update(paymentTransactions).set({ createdAt: new Date(Date.now() - 5 * 60_000) } as any).where(eq(paymentTransactions.razorpayOrderId, o3));
        const s0 = await AppPay.sweep();
        check('sweep: an unpaid app order is asked about and left alone', s0.checked >= 1 && (await row(sr3.id)).bookingFeeStatus === 'pending', JSON.stringify(s0));
        paid.set(o3, { payId: `qa${stamp}3`, amountPaise: 9900 });
        const s1 = await AppPay.sweep();
        check('sweep: once paid, it settles it; the next sweep skips it', s1.settled >= 1 && (await row(sr3.id)).bookingFeeStatus === 'paid' && !(await AppPay.sweep()).settled, JSON.stringify(s1));

        // ── refunds go back the way they came ──
        await PaymentService.refundAtGateway(`cfpay_qa${stamp}1`, null, 9900, 'qa refund', `sr${sr1.id}`);
        check('refund of an app payment: to Cashfree, by its order (looked up), in full', refunds.length === 1 && refunds[0].orderId === cf1.orderId && refunds[0].amountPaise === 9900, JSON.stringify(refunds));

        await close();
    } finally { /* cleanup below */ }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    if (srIds.length) await db.delete(paymentTransactions).where(inArray(paymentTransactions.serviceRequestId, srIds)).catch(e => console.error('cleanup tx', e.message));
    if (orders.length) await db.delete(paymentTransactions).where(inArray(paymentTransactions.razorpayOrderId, orders)).catch(e => console.error('cleanup tx2', e.message));
    if (srIds.length) await db.delete(serviceRequests).where(inArray(serviceRequests.id, srIds)).catch(e => console.error('cleanup sr', e.message));
    if (userIds.length) await db.execute(sql.raw(`DELETE FROM users WHERE id IN (${userIds.join(',')})`)).catch(e => console.error('cleanup users', e.message));
    process.exit(summary());
});
