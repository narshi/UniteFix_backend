/**
 * What a service expert sees of the customer, by how far the job has gone.
 *
 * Before accepting (created, assigned): the area only (locality, town,
 * pincode); no name, phone, door address, map pin or customer id. After
 * accepting: everything needed to get there. Never the start code, at any
 * stage: the customer reads it out at the door. A job cancelled before the
 * expert reached the customer stays hidden.
 *
 * Runs against the local database only (RENDER_DATABASE_URL empty) and
 * removes everything it creates.
 *
 *   RENDER_DATABASE_URL= npx tsx scripts/smoke-expert-customer-privacy.ts
 */
import 'dotenv/config';
import jwt from 'jsonwebtoken';
import { sql } from 'drizzle-orm';
import { bootServer, client, check, summary, db } from './lib/hub-test-kit';
import { users, employees, serviceRequests, partnerWallets } from '../shared/schema';
import { DatabaseStorage } from '../server/storage';

const stamp = Date.now().toString(36);
const userIds: number[] = [];
let n = 0;
const newPhone = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

const ADDRESS = '12, 3rd Cross, Shanti Apartments, Vidyanagar, Hubli, Karnataka 580031';
const NAME = `QA Privacy Customer ${stamp}`;

async function main() {
    const SECRET = process.env.JWT_SECRET as string;
    const { base, close } = await bootServer();
    const api = client(base);
    try {
        const custPhone = newPhone();
        const [cust] = await db.insert(users).values({ phone: custPhone, username: NAME, role: 'user', phoneVerified: true } as any).returning();
        userIds.push(cust.id);
        const [eu] = await db.insert(users).values({ phone: newPhone(), username: `QA Privacy Expert ${stamp}`, role: 'serviceman', phoneVerified: true } as any).returning();
        userIds.push(eu.id);
        const [emp] = await db.insert(employees).values({ userId: eu.id, fullName: 'QA Privacy Expert', isActive: true, documentVerificationStatus: 'verified' as any } as any).returning();
        await db.insert(partnerWallets).values({ partnerId: emp.id, balanceAvailable: '0.00', balanceHold: '0.00' } as any);
        const T = jwt.sign({ userId: eu.id, role: 'serviceman' }, SECRET, { expiresIn: '1h' });

        const mk = async (status: string, extra: Record<string, unknown> = {}) => {
            const [b] = await db.insert(serviceRequests).values({
                userId: cust.id, serviceId: `QA-PRV-${stamp}-${++n}`, serviceType: 'QA privacy', brand: 'x', model: 'x', description: 'QA',
                address: ADDRESS, pincode: '580031', customerLocation: 'POINT(75.12 15.36)', handshakeOtp: '482913',
                status, providerId: emp.id, bookingFee: 99, bookingFeeStatus: 'paid', assignedAt: new Date(), ...extra,
            } as any).returning();
            return b;
        };
        const assigned = await mk('assigned');
        const accepted = await mk('accepted');
        const reached = await mk('reached', { reachedAt: new Date() });
        const cancelledEarly = await mk('cancelled', { cancelledAt: new Date() });
        const cancelledAfterVisit = await mk('cancelled', { cancelledAt: new Date(), reachedAt: new Date() });

        const leaks = (row: any) => {
            const s = JSON.stringify(row);
            return [NAME, custPhone, custPhone.slice(-10), '3rd Cross', 'Shanti Apartments', 'POINT(', '482913'].filter(x => s.includes(x));
        };

        for (const [label, path] of [['full list', '/api/serviceman/assignments'], ['paged list', '/api/serviceman/assignments?status=active&page=1&limit=50']] as const) {
            const r = await api.get(path, T);
            const byId = new Map<number, any>((r.body?.data ?? []).map((x: any) => [x.id, x]));
            const a = byId.get(assigned.id), c = byId.get(accepted.id), rc = byId.get(reached.id);
            check(`${label}: answers`, r.status === 200 && !!a && !!c && !!rc, `status ${r.status}`);
            check(`${label}: assigned job carries no name, phone, door address, pin or start code`, !!a && leaks(a).length === 0 && a.customerPhone === null && a.userId === null, a ? leaks(a).join(', ') : 'missing');
            check(`${label}: assigned job shows the area`, a?.detailsHidden === true && a?.area === 'Vidyanagar, Hubli 580031', a?.area);
            check(`${label}: accepted job shows name, phone, address and pin`, c?.detailsHidden === false && c?.customerName === NAME && c?.customerPhone === custPhone && c?.address === ADDRESS && !!c?.customerLocation);
            check(`${label}: no start code on any job`, (r.body?.data ?? []).every((x: any) => !('handshakeOtp' in x)) && !JSON.stringify(r.body).includes('482913'));
            check(`${label}: reached job keeps the details`, rc?.detailsHidden === false && rc?.address === ADDRESS);
        }

        const past = await api.get('/api/serviceman/assignments?status=past&page=1&limit=50', T);
        const pById = new Map<number, any>((past.body?.data ?? []).map((x: any) => [x.id, x]));
        const ce = pById.get(cancelledEarly.id), cv = pById.get(cancelledAfterVisit.id);
        check('past: job cancelled before the visit stays hidden', !!ce && ce.detailsHidden === true && leaks(ce).length === 0 && /cancelled/i.test(ce.customerName), ce ? leaks(ce).join(', ') : 'missing');
        check('past: job cancelled after the visit keeps name and address, not the phone', !!cv && cv.detailsHidden === false && cv.customerName === NAME && cv.address === ADDRESS && cv.customerPhone === null);

        // Accepting reveals the details.
        const acc = await api.post(`/api/serviceman/requests/${assigned.id}/accept`, {}, T);
        const after = await api.get('/api/serviceman/assignments', T);
        const a2 = (after.body?.data ?? []).find((x: any) => x.id === assigned.id);
        check('after Accept: details appear', acc.status === 200 && a2?.detailsHidden === false && a2?.customerName === NAME && a2?.customerPhone === custPhone && a2?.address === ADDRESS, `accept ${acc.status}`);
        check('after Accept: still no start code', !!a2 && !('handshakeOtp' in a2));

        // The area wording on its own.
        check('area: house number and street dropped', DatabaseStorage.approxArea('Flat 3B, 2nd Main, Vidyanagar, Hubli 580031', null) === 'Vidyanagar, Hubli 580031');
        check('area: pincode column used', DatabaseStorage.approxArea('Main road, Sirsi', '581401') === 'Main road, Sirsi 581401');
        check('area: nothing usable gives a placeholder', DatabaseStorage.approxArea('', null) === 'Area shown after you accept');
    } finally {
        const uids = userIds.join(',') || '0';
        const emps = `SELECT id FROM employees WHERE user_id IN (${uids})`;
        const srs = `SELECT id FROM service_requests WHERE user_id IN (${uids})`;
        for (const s of [
            `DELETE FROM audit_logs WHERE entity_type = 'service_request' AND entity_id IN (${srs})`,
            `DELETE FROM booking_state_history WHERE service_request_id IN (${srs})`,
            `DELETE FROM notifications WHERE user_id IN (${uids})`,
            `DELETE FROM service_requests WHERE user_id IN (${uids})`,
            `DELETE FROM partner_wallets WHERE partner_id IN (${emps})`,
            `DELETE FROM employees WHERE user_id IN (${uids})`,
            `DELETE FROM refresh_tokens WHERE user_id IN (${uids})`,
            `DELETE FROM users WHERE id IN (${uids})`,
        ]) {
            try { await db.execute(sql.raw(s)); } catch (e: any) { if (e?.code !== '42P01') console.error('cleanup:', s.slice(0, 80), e?.message); }
        }
        await close();
    }
    process.exit(summary());
}

main().catch(e => { console.error(e); process.exit(1); });
