/**
 * Broadband operators by area: a customer is offered only the operators that
 * cover their pincode, where UniteFix has the area switched on and the
 * operator's partner is active — in the list, and on every route that takes
 * an operator (plans, lookup, new connection, account-link request). A member
 * keeps reaching the operator they already have a connection with.
 *
 * Uses its own test pincodes (99xxxx), created and removed here.
 *
 *   npm run smoke:ftth-area
 */

import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { bootServer, client, check, summary, db } from './lib/hub-test-kit';
import { users, adminUsers, ftthOperators, ftthOperatorPincodes, serviceablePincodes, businessPartners, ftthConnections } from '../shared/schema';

const stamp = Date.now().toString(36);
const n9 = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
const base5 = String(Date.now()).slice(-4);
const P = { mine: `99${base5}`, other: `98${base5}`, off: `97${base5}` };
const userIds: number[] = [], adminIds: number[] = [], opIds: number[] = [], bpIds: number[] = [];

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    const SECRET = process.env.JWT_SECRET as string;
    try {
        await db.insert(serviceablePincodes).values([
            { pincode: P.mine, area: 'QA Area Mine', isActive: true },
            { pincode: P.other, area: 'QA Area Other', isActive: true },
            { pincode: P.off, area: 'QA Area Switched Off', isActive: false },
        ] as any);

        const operator = async (name: string, pincodes: string[], partner?: 'active' | 'disabled') => {
            const [admin] = await db.insert(adminUsers).values({ username: `qa_ar_${stamp}_${opIds.length}`, email: `qa_ar_${stamp}_${opIds.length}@example.test`, password: await bcrypt.hash('x-pass-123', 10), role: 'operator', isActive: true } as any).returning();
            adminIds.push(admin.id);
            let bpId: number | null = null;
            if (partner) {
                const [bp] = await db.insert(businessPartners).values({ partnerCode: `QAAR-${stamp}-${opIds.length}`, legalName: name, displayName: name, contactPhone: `9${n9()}`, status: partner } as any).returning();
                bpIds.push(bp.id); bpId = bp.id;
            }
            const [op] = await db.insert(ftthOperators).values({ adminUserId: admin.id, companyName: name, contactEmail: `qa_ar_${stamp}_${opIds.length}@example.test`, contactPhone: `9${n9()}`, status: 'active', businessPartnerId: bpId } as any).returning();
            opIds.push(op.id);
            if (pincodes.length) await db.insert(ftthOperatorPincodes).values(pincodes.map(pincode => ({ operatorId: op.id, pincode })));
            const T = jwt.sign({ userId: admin.id, role: 'operator' }, SECRET, { expiresIn: '1h' });
            await api.post('/api/ftth/admin/plans', { name: '50 Mbps · 1 month', speedMbps: 50, durationMonths: 1, priceRupees: 499 }, T);
            return { id: op.id, T };
        };
        const local = await operator(`QA Local Net ${stamp}`, [P.mine], 'active');
        const away = await operator(`QA Faraway Fibre ${stamp}`, [P.other], 'active');
        const shut = await operator(`QA Disabled Partner ISP ${stamp}`, [P.mine], 'disabled');
        const offArea = await operator(`QA Off Area ISP ${stamp}`, [P.off], 'active');
        const legacy = await operator(`QA Legacy ISP ${stamp}`, [P.mine]);     // from before business partners

        const customer = async (pinCode: string | null) => {
            const [u] = await db.insert(users).values({ phone: `+919${n9()}`, username: 'QA Area Customer', role: 'user', isActive: true, email: `qa.ar.${stamp}.${userIds.length}@example.test`, pinCode } as any).returning();
            userIds.push(u.id);
            return { id: u.id, T: jwt.sign({ userId: u.id, role: 'user' }, SECRET, { expiresIn: '1h' }), phone: u.phone! };
        };
        const ids = (r: any) => (r.body?.data ?? []).map((o: any) => o.id).filter((id: number) => opIds.includes(id)).sort();

        // ── the list ──
        const c = await customer(P.mine);
        const list = await api.get('/api/ftth/operators', c.T);
        check('a customer sees only the operators covering their pincode (not the other area\'s)', JSON.stringify(ids(list)) === JSON.stringify([local.id, legacy.id].sort()), JSON.stringify(ids(list)));
        check('…not one whose partner is disabled', !ids(list).includes(shut.id));
        const there = await api.get(`/api/ftth/operators?pincode=${P.other}`, c.T);
        check('another pincode shows that area\'s operators', JSON.stringify(ids(there)) === JSON.stringify([away.id]), JSON.stringify(ids(there)));
        const off = await api.get(`/api/ftth/operators?pincode=${P.off}`, c.T);
        check('an area UniteFix has switched off shows no operators', ids(off).length === 0, JSON.stringify(ids(off)));
        const none = await customer(null);
        const np = await api.get('/api/ftth/operators', none.T);
        check('no pincode on the profile: none, and the app is told why', (np.body?.data ?? []).length === 0 && np.body?.meta?.reason === 'NO_PINCODE');

        // ── routes that take an operator ──
        const plansLocal = await api.get(`/api/ftth/operators/${local.id}/plans`, c.T);
        const plansAway = await api.get(`/api/ftth/operators/${away.id}/plans`, c.T);
        const plansShut = await api.get(`/api/ftth/operators/${shut.id}/plans`, c.T);
        check('plans: their area\'s operator yes; another area\'s or a disabled partner\'s no', plansLocal.status === 200 && plansAway.status === 404 && plansAway.body?.code === 'NOT_IN_AREA' && /does not serve your pincode/.test(plansAway.body?.message ?? '') && plansShut.status === 404,
            `${plansLocal.status} ${plansAway.status}:${plansAway.body?.code} ${plansShut.status}`);
        const lookAway = await api.post('/api/ftth/customers/lookup', { operatorId: away.id, query: 'QA-123' }, c.T);
        check('looking up a customer ID with an operator outside their area is refused', lookAway.status === 404 && lookAway.body?.code === 'NOT_IN_AREA', `${lookAway.status} ${JSON.stringify(lookAway.body)}`);
        const lead = { name: 'QA Area', phone: c.phone.slice(3), address: '1 Test Road' };
        const leadAway = await api.post('/api/ftth/leads', { ...lead, operatorId: away.id, pincode: P.mine }, c.T);
        const leadOk = await api.post('/api/ftth/leads', { ...lead, operatorId: local.id, pincode: P.mine }, c.T);
        check('a new-connection request goes only to an operator serving that address\'s pincode', leadAway.status === 404 && leadAway.body?.code === 'NOT_IN_AREA' && leadOk.status === 201, `${leadAway.status} ${leadOk.status} ${JSON.stringify(leadOk.body)}`);
        const linkAway = await api.post('/api/ftth/id-requests', { operatorId: away.id, claimedName: 'QA Area', claimedPhone: c.phone.slice(3) }, c.T);
        check('an account-link request to an operator outside their area is refused', linkAway.status === 404 && linkAway.body?.code === 'NOT_IN_AREA', `${linkAway.status} ${JSON.stringify(linkAway.body)}`);

        // ── a member keeps their own operator ──
        await db.insert(ftthConnections).values({ operatorId: away.id, ispConnectionId: `QAAR-${stamp}`, customerName: 'QA', userId: c.id, status: 'active' } as any);
        const ownPlans = await api.get(`/api/ftth/operators/${away.id}/plans`, c.T);
        check('a customer with a connection there still gets its plans to recharge (they moved, say)', ownPlans.status === 200, String(ownPlans.status));
        const stillList = await api.get('/api/ftth/operators', c.T);
        check('…while the list of operators to join stays their area\'s', !ids(stillList).includes(away.id));
        void offArea;
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const { sql } = await import('drizzle-orm');
    const ops = opIds.join(',') || '0', uids = userIds.join(',') || '0';
    for (const q of [
        `DELETE FROM ftth_leads WHERE operator_id IN (${ops})`,
        `DELETE FROM ftth_id_requests WHERE operator_id IN (${ops})`,
        `DELETE FROM ftth_connection_phones WHERE connection_id IN (SELECT id FROM ftth_connections WHERE operator_id IN (${ops}))`,
        `DELETE FROM ftth_connections WHERE operator_id IN (${ops})`,
        `DELETE FROM ftth_plans WHERE operator_id IN (${ops})`,
        `DELETE FROM ftth_operator_pincodes WHERE operator_id IN (${ops})`,
        `DELETE FROM ftth_operators WHERE id IN (${ops})`,
        `DELETE FROM business_partners WHERE id IN (${bpIds.join(',') || '0'})`,
        `DELETE FROM serviceable_pincodes WHERE pincode IN ('${P.mine}', '${P.other}', '${P.off}')`,
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
        `DELETE FROM admin_users WHERE id IN (${adminIds.join(',') || '0'})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { console.log('cleanup:', q.slice(0, 70), e.message); } }
    process.exit(summary());
});
