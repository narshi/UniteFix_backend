/**
 * Broadband plans sold in DAYS: an operator sells "30 days" next to "1 month";
 * a days plan counts the recharge day as day 1 and ends at 11:59:59 PM IST on
 * its last day, whatever time it was paid. Recharged on the 1st at any hour, 30
 * days ends on the 30th at 11:59 PM. Renewed early, the new days follow on from
 * the old end; renewed after it lapsed, they start today. Months plans keep
 * running to the same moment N months on. Razorpay is stubbed; nothing is paid.
 *
 *   npm run smoke:ftth-days
 */

import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { eq } from 'drizzle-orm';
import { bootServer, client, check, summary, db } from './lib/hub-test-kit';
import { users, adminUsers, ftthOperators, ftthOperatorPincodes, serviceablePincodes, ftthConnections, ftthRecharges } from '../shared/schema';
import { FtthService } from '../server/services/ftth.service';
import { daysPlanEnd, durationLabel, durationKey, monthsForDays } from '../shared/ftth-duration';

const stamp = Date.now().toString(36);
const AREA = `96${String(Date.now()).slice(-4)}`;   // this test's own area pincode
const n9 = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
const userIds: number[] = [], adminIds: number[] = [];
let operatorId = 0;
const ist = (s: string) => new Date(`${s}+05:30`);
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : String(d));
/** IST wall clock of a moment: "2026-12-30 23:59:59". */
const istWall = (d: Date) => new Date(new Date(d).getTime() + 330 * 60_000).toISOString().replace('T', ' ').slice(0, 19);
const istDate = (d: Date) => istWall(d).slice(0, 10);
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function main() {
    // ── the rule, on fixed dates ──
    const at = (start: string, days: number) => istWall(daysPlanEnd(ist(start), days));
    check('30 days recharged on 1 Dec at 9:15 AM ends 30 Dec, 11:59:59 PM', at('2026-12-01T09:15:00', 30) === '2026-12-30 23:59:59', at('2026-12-01T09:15:00', 30));
    check('…recharged just after midnight: the same end', at('2026-12-01T00:00:30', 30) === '2026-12-30 23:59:59');
    check('…recharged at 11:58 PM: still the same end', at('2026-12-01T23:58:00', 30) === '2026-12-30 23:59:59');
    check('1 day ends the same night', at('2026-12-01T10:00:00', 1) === '2026-12-01 23:59:59');
    check('renewing from an end (11:59:59 PM) starts the next day: 30 more → 29 Jan', at('2026-12-30T23:59:59', 30) === '2027-01-29 23:59:59', at('2026-12-30T23:59:59', 30));
    check('across February in a leap year', at('2028-02-01T08:00:00', 30) === '2028-03-01 23:59:59', at('2028-02-01T08:00:00', 30));
    check('a recharge late at night UTC is still the IST date (1 Dec 2:00 AM IST)', at('2026-12-01T02:00:00', 30) === '2026-12-30 23:59:59');
    check('days plans store the nearest month count, at least 1', monthsForDays(30) === 1 && monthsForDays(15) === 1 && monthsForDays(90) === 3 && monthsForDays(365) === 12);
    check('labels and keys keep days and months apart', durationLabel({ durationMonths: 1, durationDays: 30 }) === '30 days' && durationLabel({ durationMonths: 1 }) === '1 month'
        && durationKey({ durationMonths: 1, durationDays: 30 }) !== durationKey({ durationMonths: 1 }));

    // ── operator and customer, through the real routes ──
    for (const k of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET']) process.env[k] = process.env[k] || 'rzp_test_qa';
    let orders = 0;
    (FtthService as any).getRazorpay = async () => ({ orders: { create: async () => ({ id: `order_qa_${stamp}_${++orders}` }) } });
    const { base, close } = await bootServer();
    const api = client(base);
    const SECRET = process.env.JWT_SECRET as string;
    try {
        const [admin] = await db.insert(adminUsers).values({ username: `qa_fd_${stamp}`, email: `qa_fd_${stamp}@example.test`, password: await bcrypt.hash('x-pass-123', 10), role: 'operator', isActive: true } as any).returning();
        adminIds.push(admin.id);
        const [op] = await db.insert(ftthOperators).values({ adminUserId: admin.id, companyName: 'QA Days ISP', contactEmail: `qa_fd_${stamp}@example.test`, contactPhone: `9${n9()}`, status: 'active' } as any).returning();
        operatorId = op.id;
        await db.insert(serviceablePincodes).values({ pincode: AREA, area: 'QA Days Area', isActive: true } as any).onConflictDoNothing();
        await db.insert(ftthOperatorPincodes).values({ operatorId, pincode: AREA });
        const T = jwt.sign({ userId: admin.id, role: 'operator' }, SECRET, { expiresIn: '1h' });

        const d30 = await api.post('/api/ftth/admin/plans', { name: '50 Mbps · 30 days', speedMbps: 50, durationDays: 30, priceRupees: 499 }, T);
        check('the operator adds a 30-day plan', d30.status === 201 && d30.body.data.durationDays === 30 && d30.body.data.durationMonths === 1 && d30.body.data.durationLabel === '30 days', JSON.stringify(d30.body));
        const m1 = await api.post('/api/ftth/admin/plans', { name: '50 Mbps · 1 month', speedMbps: 50, durationMonths: 1, priceRupees: 520 }, T);
        check('…and still a 1-month plan at the same speed (they do not clash)', m1.status === 201 && m1.body.data.durationDays === null, JSON.stringify(m1.body));
        const dup = await api.post('/api/ftth/admin/plans', { name: 'again', speedMbps: 50, durationDays: 30, priceRupees: 450 }, T);
        check('a second 30-day plan at 50 Mbps is refused, in days', dup.status === 409 && /30 days/.test(dup.body.message), JSON.stringify(dup.body));
        const none = await api.post('/api/ftth/admin/plans', { name: 'no length', speedMbps: 60, priceRupees: 450 }, T);
        const tooLong = await api.post('/api/ftth/admin/plans', { name: 'too long', speedMbps: 60, durationDays: 5000, priceRupees: 450 }, T);
        check('a plan needs a duration, and days stay within 3 years', none.status === 400 && tooLong.status === 400, `${none.status} ${tooLong.status}`);
        const p28 = await api.post('/api/ftth/admin/plans', { name: '100 Mbps · 28 days', speedMbps: 100, durationDays: 28, priceRupees: 699 }, T);
        const moved = await api.patch(`/api/ftth/admin/plans/${p28.body.data.id}`, { durationDays: 45 }, T);
        check('editing a plan to 45 days stores 2 as its month count', moved.status === 200 && moved.body.data.durationDays === 45 && moved.body.data.durationMonths === 2, JSON.stringify(moved.body));
        const priced = await api.patch(`/api/ftth/admin/plans/${p28.body.data.id}`, { priceRupees: 799 }, T);
        check('…and a price edit leaves its days alone', priced.body.data?.durationDays === 45, JSON.stringify(priced.body));
        const bulk = await api.post('/api/ftth/admin/plans/bulk', { plans: [
            { name: '40 Mbps · 30 days', speedMbps: 40, durationDays: 30, priceRupees: 399 },
            { name: '40 Mbps · 1 month', speedMbps: 40, durationMonths: 1, priceRupees: 420 },
        ] }, T);
        const again = await api.post('/api/ftth/admin/plans/bulk', { plans: [{ name: '40 Mbps · 30 days', speedMbps: 40, durationDays: 30, priceRupees: 389 }] }, T);
        check('a price list with 30 days and 1 month imports both; re-importing updates the days plan', bulk.body.data?.created === 2 && again.body.data?.updated === 1 && again.body.data?.created === 0, JSON.stringify([bulk.body, again.body]));

        const [u] = await db.insert(users).values({ phone: `+919${n9()}`, username: 'QA Days Customer', role: 'user', isActive: true, pinCode: AREA, email: `qa.fd.${stamp}@example.test` } as any).returning();
        userIds.push(u.id);
        const C = jwt.sign({ userId: u.id, role: 'user' }, SECRET, { expiresIn: '1h' });
        const listed = await api.get(`/api/ftth/operators/${operatorId}/plans`, C);
        const flat = JSON.stringify(listed.body);
        check('the app gets the days plan with its days', listed.status === 200 && /"durationDays":30/.test(flat) && /"durationLabel":"30 days"/.test(flat), flat.slice(0, 300));

        const conn = await api.post('/api/ftth/admin/connections', { ispConnectionId: `QAFD-${stamp}`, customerName: 'QA Days', customerPhone: u.phone!.slice(3) }, T);
        const connectionId = conn.body.data.id;
        const pay = async (planId: number) => {
            const r = await api.post('/api/ftth/recharges/initiate', { connectionId, planId }, C);
            const id = r.body?.data?.rechargeId ?? r.body?.rechargeId;
            if (!id) throw new Error(`initiate failed: ${r.status} ${JSON.stringify(r.body)}`);
            const applied = await FtthService.applyCapture({ rechargeId: id, razorpayPaymentId: `pay_qa_${stamp}_${id}` });
            const [row] = await db.select().from(ftthRecharges).where(eq(ftthRecharges.id, id));
            return { applied, row };
        };
        const validTill = async () => (await db.select().from(ftthConnections).where(eq(ftthConnections.id, connectionId)))[0].validTill!;

        const today = istDate(new Date());
        const first = await pay(d30.body.data.id);
        check('the recharge freezes the plan\'s days', first.row.durationDays === 30 && first.row.durationMonths === 1, JSON.stringify({ d: first.row.durationDays, m: first.row.durationMonths }));
        check(`paid today, 30 days ends on day 30 (${addDays(today, 29)}) at 11:59:59 PM`, first.applied.applied && istWall(first.row.periodEnd!) === `${addDays(today, 29)} 23:59:59`, istWall(first.row.periodEnd!));
        check('…and that is the connection\'s validity', iso(await validTill()) === iso(first.row.periodEnd));
        const listedConn = ((await api.get('/api/ftth/connections', C)).body?.data?.connections ?? []).find((c: any) => c.id === connectionId);
        check('the app shows "30 days left" (today counts) and not expired', listedConn?.daysRemaining === 30 && listedConn?.isExpired === false, JSON.stringify(listedConn && { d: listedConn.daysRemaining, x: listedConn.isExpired }));

        // Renewing opens 15 days before expiry: say 5 days are left.
        await db.update(ftthConnections).set({ validTill: ist(`${addDays(today, 5)}T23:59:59`) }).where(eq(ftthConnections.id, connectionId));
        const second = await pay(d30.body.data.id);
        check(`renewed early with 5 days left: 30 more days after them (${addDays(today, 35)}, 11:59:59 PM)`, istWall(second.row.periodEnd!) === `${addDays(today, 35)} 23:59:59`, istWall(second.row.periodEnd!));

        await db.update(ftthConnections).set({ validTill: ist(`${addDays(today, -5)}T23:59:59`) }).where(eq(ftthConnections.id, connectionId));
        const lapsed = await pay(d30.body.data.id);
        check('renewed after it lapsed: day 1 is today again', istWall(lapsed.row.periodEnd!) === `${addDays(today, 29)} 23:59:59`, istWall(lapsed.row.periodEnd!));

        await db.update(ftthConnections).set({ validTill: null }).where(eq(ftthConnections.id, connectionId));
        const before = Date.now();
        const monthly = await pay(m1.body.data.id);
        const expect = FtthService.addMonths(monthly.row.periodStart!, 1);
        check('a months plan is unchanged: one month on from the moment it starts', monthly.row.durationDays === null && iso(monthly.row.periodEnd) === iso(expect) && new Date(monthly.row.periodStart!).getTime() >= before - 5000, `${iso(monthly.row.periodStart)} → ${iso(monthly.row.periodEnd)}`);

        // ── "Change to days" in the partner panel: the same plan, sold in days from now on ──
        const clash = await api.patch(`/api/ftth/admin/plans/${m1.body.data.id}`, { durationDays: 30, priceRupees: 520, name: '50 Mbps · 30 days' }, T);
        check('changing 1 month to 30 days is refused when a 30-day plan at that speed exists', clash.status === 409 && /30 days/.test(clash.body.message ?? ''), JSON.stringify(clash.body));
        const q3 = await api.post('/api/ftth/admin/plans', { name: '200 Mbps · 3 months', speedMbps: 200, durationMonths: 3, priceRupees: 1499 }, T);
        await db.update(ftthConnections).set({ validTill: null }).where(eq(ftthConnections.id, connectionId));   // renewal open
        const inFlight = await api.post('/api/ftth/recharges/initiate', { connectionId, planId: q3.body.data.id }, C);
        const inFlightId = inFlight.body?.data?.rechargeId ?? inFlight.body?.rechargeId;
        if (!inFlightId) throw new Error(`initiate failed: ${inFlight.status} ${JSON.stringify(inFlight.body)}`);
        const conv = await api.patch(`/api/ftth/admin/plans/${q3.body.data.id}`, { durationDays: 90, priceRupees: 1399, name: '200 Mbps · 90 days' }, T);
        check('a 3-month plan changed to 90 days keeps its id, with the new days, price and name', conv.status === 200 && conv.body.data.id === q3.body.data.id && conv.body.data.durationDays === 90 && conv.body.data.price === 1399 && conv.body.data.name === '200 Mbps · 90 days', JSON.stringify(conv.body));
        const appNow = JSON.stringify((await api.get(`/api/ftth/operators/${operatorId}/plans`, C)).body);
        check('…and the app offers it as 90 days', /"durationDays":90/.test(appNow) && /200 Mbps · 90 days/.test(appNow));
        await db.update(ftthConnections).set({ validTill: null }).where(eq(ftthConnections.id, connectionId));
        const paidLater = await FtthService.applyCapture({ rechargeId: inFlightId, razorpayPaymentId: `pay_qa_${stamp}_${inFlightId}` });
        const [paidRow] = await db.select().from(ftthRecharges).where(eq(ftthRecharges.id, inFlightId));
        check('a payment started before the change still gets the 3 months it was bought for', paidLater.applied && paidRow.durationDays === null && paidRow.durationMonths === 3 && iso(paidRow.periodEnd) === iso(FtthService.addMonths(paidRow.periodStart!, 3)), JSON.stringify({ d: paidRow.durationDays, m: paidRow.durationMonths, end: istWall(paidRow.periodEnd!) }));
        await db.update(ftthConnections).set({ validTill: null }).where(eq(ftthConnections.id, connectionId));
        const after = await pay(q3.body.data.id);
        check(`the next recharge is 90 days: ends ${addDays(today, 89)} at 11:59:59 PM`, after.row.durationDays === 90 && istWall(after.row.periodEnd!) === `${addDays(today, 89)} 23:59:59`, istWall(after.row.periodEnd!));
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const op = operatorId || 0, uids = userIds.join(',') || '0';
    const { sql } = await import('drizzle-orm');
    for (const q of [
        `DELETE FROM ftth_connection_phones WHERE connection_id IN (SELECT id FROM ftth_connections WHERE operator_id = ${op})`,
        `DELETE FROM ftth_operator_ledger WHERE operator_id = ${op}`,
        `DELETE FROM payment_transactions WHERE ftth_recharge_id IN (SELECT r.id FROM ftth_recharges r JOIN ftth_connections c ON c.id = r.connection_id WHERE c.operator_id = ${op})`,
        `DELETE FROM ftth_recharges WHERE connection_id IN (SELECT id FROM ftth_connections WHERE operator_id = ${op})`,
        `DELETE FROM ftth_id_requests WHERE operator_id = ${op}`,
        `DELETE FROM ftth_connections WHERE operator_id = ${op}`,
        `DELETE FROM ftth_plans WHERE operator_id = ${op}`,
        `DELETE FROM ftth_operator_pincodes WHERE operator_id = ${op}`,
        `DELETE FROM ftth_operators WHERE id = ${op}`,
        `DELETE FROM serviceable_pincodes WHERE pincode = '${AREA}'`,
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM audit_logs WHERE entity_type = 'ftth_connection' AND (metadata->>'operatorId')::int = ${op}`,
        `DELETE FROM users WHERE id IN (${uids})`,
        `DELETE FROM admin_users WHERE id IN (${adminIds.join(',') || '0'})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { console.log('cleanup:', q.slice(0, 60), e.message); } }
    process.exit(summary());
});
