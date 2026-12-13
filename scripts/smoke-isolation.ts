/**
 * Security 3.5: one customer (or technician) can't reach another's records,
 * and the audit log is append-only.
 *
 * Isolation: user A's booking, order, address and notification; technician
 * A's job. User B / technician B asks for each by id: the answer must be a
 * refusal or "not found" — never A's data, never a change to A's rows.
 *
 * Audit lock: installed inside a transaction that is rolled back, so the test
 * database is left as it was.
 *
 *   npm run smoke:isolation
 */

import jwt from 'jsonwebtoken';
import { eq, sql } from 'drizzle-orm';
import { bootServer, check, summary, db } from './lib/hub-test-kit';
import { pool } from '../server/db';
import { users, employees, serviceRequests, productOrders, storeAddresses, notifications, auditLogs } from '../shared/schema';
import { AUDIT_LOCK_INSTALL, auditLockAction } from '../server/lib/audit-lock';

const stamp = Date.now().toString(36);
let ph = 0;
const phone = () => `+916${String(Date.now()).slice(-8)}${ph++ % 10}`;
const userIds: number[] = [];

async function main() {
    for (const k of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET']) delete process.env[k];
    const { base, close } = await bootServer();
    const SECRET = process.env.JWT_SECRET as string;
    const call = async (method: string, path: string, tok: string, body?: unknown) => {
        const r = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    /** B was turned away: refused or not found, and the route itself exists. */
    const refused = (r: { status: number; body: any }) => [401, 403, 404].includes(r.status) && r.body?.message !== 'API endpoint not found';
    try {
        const person = async (name: string, role: string) => {
            const [u] = await db.insert(users).values({ phone: phone(), username: `${name} ${stamp}`, role, isActive: true, phoneVerified: true, email: `qa.iso.${stamp}.${userIds.length}@example.test` } as any).returning();
            userIds.push(u.id);
            return { u, t: jwt.sign({ userId: u.id, role }, SECRET, { expiresIn: '1h' }) };
        };
        const A = await person('QA Iso A', 'user'), B = await person('QA Iso B', 'user');
        const techA = await person('QA Iso Tech A', 'serviceman'), techB = await person('QA Iso Tech B', 'serviceman');
        const [empA] = await db.insert(employees).values({ userId: techA.u.id, fullName: 'QA Iso Tech A', isActive: true, documentVerificationStatus: 'verified' } as any).returning();
        await db.insert(employees).values({ userId: techB.u.id, fullName: 'QA Iso Tech B', isActive: true, documentVerificationStatus: 'verified' } as any);

        // A's booking, done by technician A.
        const [bk] = await db.insert(serviceRequests).values({
            userId: A.u.id, serviceId: `QA-ISO-${stamp}`, serviceType: 'QA isolation', brand: 'x', model: 'x', description: 'QA', address: 'Main road, Sirsi 581401',
            status: 'in_progress', providerId: empA.id, bookingFee: 149, bookingFeeStatus: 'paid',
        } as any).returning();
        const own = await call('GET', `/api/bookings/${bk.id}/billing`, A.t);
        check('control: A can open their own booking\'s bill', own.status === 200, `${own.status} ${own.body?.message}`);
        for (const p of ['billing', 'warranty', 'parts', 'support-link', 'part-requests']) {
            const r = await call('GET', `/api/bookings/${bk.id}/${p}`, B.t);
            check(`B can't open A's booking ${p}`, refused(r), `${r.status} ${r.body?.message}`);
        }
        let r = await call('GET', `/api/customer/services/${bk.id}/invoice`, B.t);
        check('B can\'t download A\'s invoice', refused(r), `${r.status} ${r.body?.message}`);
        for (const p of ['create-booking-payment', 'create-final-payment', 'cancel-final-payment']) {
            r = await call('POST', `/api/customer/services/${bk.id}/${p}`, B.t, {});
            check(`B can't ${p.replace(/-/g, ' ')} on A's booking`, refused(r) || r.status === 400 && !/razorpay|order_/i.test(JSON.stringify(r.body)), `${r.status} ${r.body?.message}`);
        }

        // The rightful people still get in.
        check('control: A sees their booking\'s parts and support link', (await call('GET', `/api/bookings/${bk.id}/parts`, A.t)).status === 200 && (await call('GET', `/api/bookings/${bk.id}/support-link`, A.t)).status === 200);
        check('control: technician A sees the parts on their job', (await call('GET', `/api/partner/bookings/${bk.id}/parts`, techA.t)).status === 200);

        // Technician B on technician A's job.
        r = await call('GET', `/api/partner/bookings/${bk.id}/parts`, techB.t);
        check('technician B can\'t see technician A\'s job parts', refused(r), `${r.status} ${r.body?.message}`);
        r = await call('GET', `/api/partner/bookings/${bk.id}/part-requests`, techB.t);
        check('…or its part requests', refused(r), `${r.status} ${r.body?.message}`);
        r = await call('PATCH', `/api/bookings/${bk.id}/arrive`, techB.t, { latitude: 14.62, longitude: 74.84 });
        check('…or mark themselves arrived on it', refused(r), `${r.status} ${r.body?.message}`);
        check('…and the job is unchanged', (await db.select().from(serviceRequests).where(eq(serviceRequests.id, bk.id)))[0].status === 'in_progress');

        // A's product order.
        const [order] = await db.insert(productOrders).values({ orderId: `QA-ISO-${stamp}`, userId: A.u.id, totalAmount: 500, address: 'Main road, Sirsi 581401' } as any).returning();
        check('control: A sees their own order', (await call('GET', `/api/orders/${order.id}`, A.t)).status === 200);
        r = await call('GET', `/api/orders/${order.id}`, B.t);
        check('B can\'t see A\'s order', refused(r), `${r.status}`);

        // A's saved address.
        const [addr] = await db.insert(storeAddresses).values({ userId: A.u.id, name: 'QA A', phone: A.u.phone, line1: 'House 1', city: 'Sirsi', pincode: '581401', stateCode: '29' } as any).returning();
        r = await call('PUT', `/api/store/addresses/${addr.id}`, B.t, { name: 'Thief', phone: '9999999999', line1: 'Elsewhere road', city: 'Bengaluru', pincode: '560001', stateCode: '29' });
        const [addrAfter] = await db.select().from(storeAddresses).where(eq(storeAddresses.id, addr.id));
        check('B can\'t edit A\'s address', r.status >= 400 && addrAfter?.name === 'QA A' && addrAfter.userId === A.u.id, `${r.status} ${r.body?.message}`);
        r = await call('DELETE', `/api/store/addresses/${addr.id}`, B.t);
        check('B can\'t delete A\'s address', (await db.select().from(storeAddresses).where(eq(storeAddresses.id, addr.id))).length === 1, `${r.status}`);

        // A's notification.
        const [note] = await db.insert(notifications).values({ userId: A.u.id, title: 'QA', body: 'QA iso', type: 'system', isRead: false } as any).returning();
        await call('PUT', `/api/notifications/${note.id}/read`, B.t);
        check('B can\'t mark A\'s notification read', (await db.select().from(notifications).where(eq(notifications.id, note.id)))[0].isRead === false);

        // ── the audit log is append-only (in a rolled-back transaction) ──
        check('the lock is on in production, off on test databases unless asked', auditLockAction({ NODE_ENV: 'production' } as any) === 'install' && auditLockAction({ NODE_ENV: 'production', AUDIT_LOG_LOCK: '0' } as any) === 'remove' && auditLockAction({} as any) === null);
        const [row] = await db.insert(auditLogs).values({ entityType: 'qa_iso', entityId: 1, action: 'qa_iso_check', metadata: { stamp } } as any).returning();
        const client = await pool.connect();
        const tryIt = async (q: string) => { await client.query('SAVEPOINT s'); try { await client.query(q); await client.query('RELEASE SAVEPOINT s'); return 'ok'; } catch (e: any) { await client.query('ROLLBACK TO SAVEPOINT s'); return e.message as string; } };
        try {
            await client.query('BEGIN');
            await client.query(AUDIT_LOCK_INSTALL);
            const ins = await tryIt(`INSERT INTO audit_logs (entity_type, entity_id, action) VALUES ('qa_iso', 2, 'qa_iso_insert')`);
            check('with the lock: new audit entries are still written', ins === 'ok', ins);
            const upd = await tryIt(`UPDATE audit_logs SET action = 'tampered' WHERE id = ${row.id}`);
            check('…an audit entry can\'t be changed', /append-only/.test(upd), upd);
            const del = await tryIt(`DELETE FROM audit_logs WHERE id = ${row.id}`);
            check('…or deleted', /append-only/.test(del), del);
            const tru = await tryIt(`TRUNCATE audit_logs`);
            check('…or wiped', /append-only/.test(tru), tru);
            await client.query(`SET LOCAL unitefix.audit_maintenance = 'on'`);
            const maint = await tryIt(`UPDATE audit_logs SET action = 'qa_iso_maint' WHERE id = ${row.id}`);
            check('…except deliberate maintenance (SET LOCAL unitefix.audit_maintenance)', maint === 'ok', maint);
        } finally {
            await client.query('ROLLBACK');
            client.release();
        }
        const [still] = await db.select().from(auditLogs).where(eq(auditLogs.id, row.id));
        check('the lock test left nothing behind (rolled back)', still?.action === 'qa_iso_check');
        const trig: any = await db.execute(sql`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname IN ('audit_logs_no_change', 'audit_logs_no_truncate')`);
        check('…and the test database has no lock installed', (trig.rows ?? trig)[0].n === 0);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const uids = userIds.join(',') || '0';
    for (const q of [
        `DELETE FROM audit_logs WHERE entity_type = 'qa_iso'`,
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM store_addresses WHERE user_id IN (${uids})`,
        `DELETE FROM product_orders WHERE user_id IN (${uids})`,
        `DELETE FROM audit_logs WHERE entity_type IN ('service_request', 'booking') AND entity_id IN (SELECT id FROM service_requests WHERE user_id IN (${uids}))`,
        `DELETE FROM service_requests WHERE user_id IN (${uids})`,
        `DELETE FROM employees WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { console.error('cleanup:', e.message); } }
    process.exit(summary());
});
