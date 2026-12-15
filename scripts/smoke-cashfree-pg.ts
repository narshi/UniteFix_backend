/**
 * Cashfree payment gateway, Phase A: call-booking and trip-advance payment
 * links, the webhook, the sweep, and refunds of a Cashfree payment.
 *
 * Links are made, fetched and cancelled at the Cashfree SANDBOX for real
 * (CASHFREE_PG_APP_ID / CASHFREE_PG_SECRET_KEY must be sandbox keys). Only
 * "Cashfree says it is paid" is stood in for (the sandbox cannot pay a link
 * from a script), and the refund call is captured rather than sent. Nothing
 * reaches Razorpay, WhatsApp, SMS or email. Test rows are removed at the end.
 *
 *   npx tsx scripts/smoke-cashfree-pg.ts
 */
process.env.CASHFREE_PG_FLOWS = 'call_links,travel_links';
process.env.CASHFREE_PG_ENV = 'SANDBOX';
delete process.env.PAYMENT_LINKS_MOCK;
for (const k of ['WHATSAPP_CLOUD_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_PAYMENT_TEMPLATE']) delete process.env[k];

import crypto from 'crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { serviceCategories, services, serviceRequests, users, paymentTransactions, travelTrips } from '../shared/schema';
import { CashfreePg, type CfLink } from '../server/services/cashfree-pg.service';
import { CashfreePgWebhook } from '../server/services/cashfree-pg-webhook.service';
import { PaymentService } from '../server/services/payment.service';
import { TravelService } from '../server/services/travel.service';
import { payLinkOfCfOrder } from '../server/services/partner-pay-links.service';

const stamp = Date.now().toString(36);
const catIds: number[] = [], svcIds: number[] = [], srIds: number[] = [], userIds: number[] = [], adminIds: number[] = [], tripIds: number[] = [];
const madeLinks: string[] = [];
const rnd = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

// ── stand-ins: links we say are paid/expired, and refunds captured ──
const fake = new Map<string, { status: 'PAID' | 'EXPIRED'; amountPaise: number; orderId: string; payId: string }>();
const realFetch = CashfreePg.fetchLink.bind(CashfreePg), realPaid = CashfreePg.paidLink.bind(CashfreePg);
CashfreePg.fetchLink = async (id: string) => {
    const l = await realFetch(id);
    const f = fake.get(id);
    return f ? { ...l, link_status: f.status, link_amount_paid: f.status === 'PAID' ? f.amountPaise / 100 : 0 } as CfLink : l;
};
CashfreePg.paidLink = async (id: string) => {
    const f = fake.get(id);
    if (!f) return realPaid(id);
    if (f.status !== 'PAID') return null;
    return { link: await CashfreePg.fetchLink(id), orderId: f.orderId, paymentRef: CashfreePg.paymentRef(f.payId), amountPaise: f.amountPaise, method: 'upi' };
};
const refunds: Array<{ orderId: string; refundId: string; amountPaise: number; note: string }> = [];
CashfreePg.refund = async (orderId: string, refundId: string, amountPaise: number, note: string) => {
    refunds.push({ orderId, refundId, amountPaise, note });
    return { cf_refund_id: 1, refund_id: refundId, refund_status: 'PENDING', refund_amount: amountPaise / 100 };
};

const sign = (body: string, ts: string) => crypto.createHmac('sha256', process.env.CASHFREE_PG_SECRET_KEY!).update(ts + body).digest('base64');

async function main() {
    if (!CashfreePg.configured()) { check('Cashfree sandbox keys are set (CASHFREE_PG_APP_ID / CASHFREE_PG_SECRET_KEY)', false); return; }
    const { base, close } = await bootServer();
    const api = client(base);
    const hook = async (event: unknown, opts: { ts?: string; sig?: string } = {}) => {
        const body = JSON.stringify(event), ts = opts.ts ?? String(Date.now());
        const r = await fetch(`${base}/api/webhooks/cashfree-pg`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': ts, 'x-webhook-signature': opts.sig ?? sign(body, ts) }, body });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const linkEvent = (linkId: string, status = 'PAID') => ({ type: 'PAYMENT_LINK_EVENT', version: 1, event_time: new Date().toISOString(), data: { link_id: linkId, link_status: status, link_amount_paid: '99999.00', order: { order_id: 'CFPay_forged', transaction_status: 'SUCCESS' } } });
    try {
        // ── pieces ──
        const ts = String(Date.now()), body = '{"a":1}';
        check('webhook signature: a correct one passes', CashfreePg.verifyWebhook(body, ts, sign(body, ts)));
        check('webhook signature: a changed body fails', !CashfreePg.verifyWebhook('{"a":2}', ts, sign(body, ts)));
        check('webhook signature: hex instead of base64 fails', !CashfreePg.verifyWebhook(body, ts, crypto.createHmac('sha256', process.env.CASHFREE_PG_SECRET_KEY!).update(ts + body).digest('hex')));
        const old = String(Date.now() - 3 * 86_400_000);
        check('webhook signature: a 3-day-old replay fails', !CashfreePg.verifyWebhook(body, old, sign(body, old)));
        check('phone: +91 and spaces dropped; junk becomes a placeholder', CashfreePg.phone10('+91 98765 43210') === '9876543210' && CashfreePg.phone10('123') === '9999999999');
        check('pay-link order ids map back to their link, nothing else does', payLinkOfCfOrder('pl_42_mxyz1') === 42 && payLinkOfCfOrder('CFPay_42_x') === null && payLinkOfCfOrder('pl_x_1') === null);
        check('a flow is on only when listed', CashfreePg.on('call_links') && !CashfreePg.on('pay_links'));

        // ── a call booking, by Cashfree link ──
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const S = await api.login(sa.username, sa.password);
        const [cat] = await db.insert(serviceCategories).values({ name: `QA CF ${stamp}`, sortOrder: -903, isActive: true } as any).returning(); catIds.push(cat.id);
        const [tap] = await db.insert(services).values({ categoryId: cat.id, name: `QA CF Tap ${stamp}`, basePrice: 349, status: 'ACTIVE', isActive: true } as any).returning(); svcIds.push(tap.id);
        let phone = '6' + rnd();
        while ((await db.select({ id: users.id }).from(users).where(eq(users.phone, phone))).length) phone = '6' + rnd();
        const P = '/api/admin/call-bookings';
        const book = async (extra: Record<string, unknown> = {}) => {
            const r = await api.post(P, { phone, name: `QA CF ${stamp}`, catalogServiceId: tap.id, quantity: 1, address: '1, QA Street', pincode: '560011', preferredDate: today, preferredTimeSlot: 'Morning (9–12)', ...extra }, S);
            if (r.body?.data?.id) { srIds.push(r.body.data.id); if (!userIds.includes(r.body.data.userId)) userIds.push(r.body.data.userId); }
            return r;
        };
        const row = async (id: number) => (await db.select().from(serviceRequests).where(eq(serviceRequests.id, id)))[0];

        const b1 = await book({ email: 'qa.cf.caller@example.com' });
        const fee = b1.body?.data?.payment?.amount;
        check('by link: booked, with a Cashfree sandbox link', b1.status === 201 && b1.body.data.payment.mode === 'link' && fee > 0 && /^https:\/\/payments-test\.cashfree\.com\/links\//.test(b1.body.data.payment.url ?? ''), JSON.stringify(b1.body).slice(0, 300));
        const sr1 = await row(b1.body.data.id);
        madeLinks.push(sr1.paymentLinkId!);
        check('…stored: link id cfl_, status created, expiry set; fee pending', /^cfl_SR/.test(sr1.paymentLinkId ?? '') && sr1.paymentLinkStatus === 'created' && !!sr1.paymentLinkExpiresAt && sr1.bookingFeeStatus === 'pending', `${sr1.paymentLinkId} ${sr1.paymentLinkStatus}`);
        check('…SMS and email reported as sent by Cashfree', (b1.body.data.payment.sends as any[]).filter(s => s.channel !== 'whatsapp').every(s => s.ok && s.detail === 'Sent by Cashfree'));
        const at = await CashfreePg.fetchLink(sr1.paymentLinkId!);
        check('…at Cashfree: ACTIVE, for the fee in rupees, tagged with the booking', at.link_status === 'ACTIVE' && Number(at.link_amount) === fee && at.link_notes?.service_request_id === String(sr1.id), JSON.stringify(at).slice(0, 300));

        // ── the webhook does not take the body's word ──
        check('webhook: a bad signature is refused', (await hook(linkEvent(sr1.paymentLinkId!), { sig: 'x'.repeat(44) })).status === 401);
        check('webhook: no timestamp is refused', (await hook(linkEvent(sr1.paymentLinkId!), { ts: '' })).status === 401);
        const forged = await hook(linkEvent(sr1.paymentLinkId!));
        check('webhook: a signed "PAID" for a link Cashfree still has ACTIVE changes nothing', forged.status === 200 && (await row(sr1.id)).bookingFeeStatus === 'pending', JSON.stringify(forged.body));
        check('webhook: a link that is not ours is ignored', (await hook(linkEvent('plink_someone_else'))).status === 200);

        // ── resend ──
        const wa = await api.post(`${P}/${sr1.id}/resend-link`, { channels: ['whatsapp'] }, S);
        check('resend by WhatsApp only: the same link', wa.status === 200 && wa.body.data.newLink === false && (await row(sr1.id)).paymentLinkId === sr1.paymentLinkId, JSON.stringify(wa.body).slice(0, 200));
        const sms = await api.post(`${P}/${sr1.id}/resend-link`, { channels: ['sms'] }, S);
        const sr1b = await row(sr1.id);
        madeLinks.push(sr1b.paymentLinkId!);
        check('resend by SMS: a fresh Cashfree link (Cashfree cannot re-send one)', sms.status === 200 && sms.body.data.newLink === true && sr1b.paymentLinkId !== sr1.paymentLinkId && /^cfl_/.test(sr1b.paymentLinkId ?? ''));
        check('…and the old one is cancelled at Cashfree', (await realFetch(sr1.paymentLinkId!)).link_status === 'CANCELLED');

        // ── paid ──
        const payId = `qa${stamp}1`, orderId = `CFPay_qa_${stamp}_1`;
        fake.set(sr1b.paymentLinkId!, { status: 'PAID', amountPaise: Math.round(fee * 100), orderId, payId });
        const paid = await hook(linkEvent(sr1b.paymentLinkId!));
        const sr1c = await row(sr1.id);
        check('webhook: Cashfree says PAID: fee paid, link paid', paid.status === 200 && sr1c.bookingFeeStatus === 'paid' && sr1c.paymentLinkStatus === 'paid', JSON.stringify(paid.body));
        const caps = async () => db.select().from(paymentTransactions).where(and(eq(paymentTransactions.serviceRequestId, sr1.id), eq(paymentTransactions.eventType, 'payment_captured' as any)));
        const c1 = await caps();
        check('…the money is on record: cfpay_ id, Cashfree order, amount in paise, tagged Cashfree', c1.length === 1 && c1[0].razorpayPaymentId === `cfpay_${payId}` && c1[0].razorpayOrderId === orderId && c1[0].amount === Math.round(fee * 100) && (c1[0].metadata as any)?.provider === 'cashfree', JSON.stringify(c1));
        await hook(linkEvent(sr1b.paymentLinkId!));
        await CashfreePgWebhook.linkEvent(sr1b.paymentLinkId!);
        check('…a redelivered event (and the sweep) records it once', (await caps()).length === 1);

        // ── refund of a Cashfree payment ──
        const rf = await PaymentService.refundBookingCharge(sr1.id, { reason: 'QA cancel' });
        check('refund: sent to Cashfree by the order, in paise → rupees, with our refund id', refunds.length === 1 && refunds[0].orderId === orderId && refunds[0].amountPaise === Math.round(fee * 100) && /^rf_sr\d+_/.test(refunds[0].refundId) && rf.refundId === refunds[0].refundId, JSON.stringify(refunds));
        const again = await PaymentService.refundBookingCharge(sr1.id, { reason: 'QA cancel' });
        check('refund: a second refund is not sent', again.alreadyRefunded === true && refunds.length === 1);
        const refundEvent = { type: 'REFUND_STATUS_WEBHOOK', data: { refund: { refund_id: refunds[0].refundId, order_id: orderId, refund_amount: fee, refund_status: 'SUCCESS', refund_arn: `ARNQA${stamp}` } } };
        const done = () => db.select().from(paymentTransactions).where(and(eq(paymentTransactions.eventType, 'refund_processed' as any), sql`${paymentTransactions.metadata}->>'refundId' = ${refunds[0].refundId}`));
        // No refund webhook (not every Cashfree account can subscribe to one): the sweep asks Cashfree.
        let asked: string[] = [];
        CashfreePg.fetchRefund = async (o: string, r: string) => { asked.push(`${o}/${r}`); return { ...refundEvent.data.refund, refund_status: 'PENDING' }; };
        await CashfreePgWebhook.sweep();
        check('sweep: a Cashfree refund still pending is asked about, nothing recorded yet', asked.includes(`${orderId}/${refunds[0].refundId}`) && (await done()).length === 0, JSON.stringify(asked));
        CashfreePg.fetchRefund = async () => refundEvent.data.refund;
        await CashfreePgWebhook.sweep();
        const d1 = await done();
        check('sweep: once Cashfree says SUCCESS, the refund is recorded against the booking, with the bank reference', d1.length === 1 && d1[0].serviceRequestId === sr1.id && (d1[0].metadata as any)?.reference === `ARNQA${stamp}`, JSON.stringify(d1));
        asked = [];
        CashfreePg.fetchRefund = async (o: string, r: string) => { asked.push(r); return refundEvent.data.refund; };
        await CashfreePgWebhook.sweep();
        check('sweep: a recorded refund is not asked about again', !asked.includes(refunds[0].refundId));
        const rh = await hook(refundEvent);
        await hook(refundEvent);
        check('refund webhook too (if it is ever subscribed): still recorded once', rh.status === 200 && (await done()).length === 1);
        check('refund webhook: PENDING is acknowledged and ignored', (await hook({ type: 'REFUND_STATUS_WEBHOOK', data: { refund: { refund_id: 'rf_x', refund_status: 'PENDING' } } })).status === 200);

        // ── expired, and the sweep ──
        const b2 = await book();
        const sr2 = await row(b2.body.data.id); madeLinks.push(sr2.paymentLinkId!);
        fake.set(sr2.paymentLinkId!, { status: 'EXPIRED', amountPaise: 0, orderId: '', payId: '' });
        await hook(linkEvent(sr2.paymentLinkId!, 'EXPIRED'));
        check('webhook: an expired link is marked expired, the fee still pending', (await row(sr2.id)).paymentLinkStatus === 'expired' && (await row(sr2.id)).bookingFeeStatus === 'pending');
        const b3 = await book();
        const sr3 = await row(b3.body.data.id); madeLinks.push(sr3.paymentLinkId!);
        fake.set(sr3.paymentLinkId!, { status: 'PAID', amountPaise: Math.round(fee * 100), orderId: `CFPay_qa_${stamp}_3`, payId: `qa${stamp}3` });
        const sw = await CashfreePgWebhook.sweep();
        check('sweep: a paid link whose webhook never came is applied', sw.changed >= 1 && (await row(sr3.id)).bookingFeeStatus === 'paid', JSON.stringify(sw));

        // ── pay after service instead: the Cashfree link is cancelled ──
        const b4 = await book();
        const sr4 = await row(b4.body.data.id); madeLinks.push(sr4.paymentLinkId!);
        const pa = await api.post(`${P}/${sr4.id}/pay-after-service`, {}, S);
        check('switching to pay after the service cancels the link at Cashfree', pa.status === 200 && (await realFetch(sr4.paymentLinkId!)).link_status === 'CANCELLED', JSON.stringify(pa.body).slice(0, 200));

        // ── trip advance ──
        const custId = b1.body.data.userId;
        const [trip] = await db.insert(travelTrips).values({ code: `TR-CF${stamp.slice(-5).toUpperCase()}`, customerUserId: custId, contactName: 'QA Traveller', contactPhone: '9000012345', adults: 2, tripType: 'round_trip', status: 'quoted', quoteAmount: 10000, advancePercent: 20, quoteValidUntil: new Date(Date.now() + 48 * 3600_000) } as any).returning(); tripIds.push(trip.id);
        const adv = await TravelService.startAdvance(custId, trip.id);
        const t1 = (await db.select().from(travelTrips).where(eq(travelTrips.id, trip.id)))[0]; madeLinks.push(t1.paymentLinkId!);
        check('trip advance: a Cashfree link for 20% of the quotation', /^https:\/\/payments-test\.cashfree\.com\/links\//.test(adv.url) && adv.amount === 2000 && /^cfl_TR-CF/.test(t1.paymentLinkId ?? ''), JSON.stringify(adv));
        const tl = await realFetch(t1.paymentLinkId!);
        check('…at Cashfree: ₹2000, tagged with the trip', Number(tl.link_amount) === 2000 && tl.link_notes?.travel_trip_id === String(trip.id));
        fake.set(t1.paymentLinkId!, { status: 'PAID', amountPaise: 200000, orderId: `CFPay_qa_${stamp}_t`, payId: `qa${stamp}t` });
        await hook(linkEvent(t1.paymentLinkId!));
        const t2 = (await db.select().from(travelTrips).where(eq(travelTrips.id, trip.id)))[0];
        check('…paid: the trip is booked, the payment id kept as cfpay_', t2.advanceStatus === 'paid' && t2.status === 'confirmed' && t2.advancePaymentId === `cfpay_qa${stamp}t` && t2.paymentLinkStatus === 'paid', `${t2.advanceStatus} ${t2.status} ${t2.advancePaymentId}`);

        // ── with the flow off, Razorpay is used again (checked without making a Razorpay link) ──
        process.env.CASHFREE_PG_FLOWS = '';
        check('flows off: Cashfree is not used', !CashfreePg.on('call_links') && !CashfreePg.on('travel_links'));
        process.env.CASHFREE_PG_FLOWS = 'call_links,travel_links';
        await close();
    } finally { /* cleanup below */ }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    await new Promise(r => setTimeout(r, 2500));   // background notifications land first
    // Links still open at the sandbox are cancelled so nothing is left payable.
    for (const id of madeLinks) { if (!id) continue; try { const l = await realFetch(id); if (l.link_status === 'ACTIVE') await CashfreePg.cancelLink(id); } catch { /* already gone */ } }
    const ids = srIds.length ? srIds.join(',') : '0';
    await db.execute(sql.raw(`DELETE FROM payment_transactions WHERE service_request_id IN (${ids}) OR razorpay_payment_id LIKE 'cfpay_qa${stamp}%' OR metadata->>'refundId' LIKE 'rf_sr%' AND service_request_id IN (${ids})`)).catch(e => console.error('cleanup tx', e.message));
    await db.execute(sql.raw(`DELETE FROM audit_logs WHERE (entity_type = 'service_request' AND entity_id IN (${ids})) OR (entity_type = 'travel' AND entity_id IN (${tripIds.length ? tripIds.join(',') : '0'}))`)).catch(() => {});
    await db.execute(sql.raw(`DELETE FROM notifications WHERE user_id IN (${userIds.length ? userIds.join(',') : '0'})`)).catch(() => {});
    if (tripIds.length) await db.delete(travelTrips).where(inArray(travelTrips.id, tripIds)).catch(e => console.error('cleanup trips', e.message));
    if (srIds.length) await db.delete(serviceRequests).where(inArray(serviceRequests.id, srIds)).catch(e => console.error('cleanup sr', e.message));
    if (svcIds.length) await db.delete(services).where(inArray(services.id, svcIds)).catch(() => {});
    if (catIds.length) await db.delete(serviceCategories).where(inArray(serviceCategories.id, catIds)).catch(() => {});
    await db.execute(sql.raw(`DELETE FROM customers WHERE user_id IN (${userIds.join(',') || '0'})`)).catch(() => {});
    if (userIds.length) await db.delete(users).where(inArray(users.id, userIds)).catch(e => console.error('cleanup users', e.message));
    if (adminIds.length) await db.execute(sql.raw(`DELETE FROM admin_users WHERE id IN (${adminIds.join(',')})`)).catch(e => console.error('cleanup admins', e.message));
    process.exit(summary());
});
