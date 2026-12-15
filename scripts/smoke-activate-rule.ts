/**
 * Activate restores; it does not verify. And Add expert verifies only when
 * staff say they checked the documents.
 *  1. Add expert unticked → pending, cannot take jobs, nobody recorded as verifier.
 *  2. Add expert ticked → verified, with who and when, and a "Verified" record.
 *  3. Activate on pending or rejected → refused (NEEDS_VERIFY), nothing changes.
 *  4. Suspended with no record of a document check → refused; Verify works and
 *     records who; after that, suspend → Activate works.
 *  5. Suspended, verified earlier on the verification page → Activate works.
 *  6. Verified but switched off (bulk) → Activate switches them back on.
 * Local database only; cleans up after itself.
 *
 *   npm run smoke:activate-rule
 */
import { sql, eq } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { users, employees } from '../shared/schema';

const stamp = Date.now().toString(36);
const n9 = () => String(Math.floor(100000000 + Math.random() * 899999999));
const userIds: number[] = [], empIds: number[] = [];
let adminId = 0;

async function legacy(fields: Record<string, unknown>) {
    const [u] = await db.insert(users).values({ phone: `7${n9()}`, username: `QA Activate ${stamp}`, role: 'serviceman', isActive: true } as any).returning();
    userIds.push(u.id);
    const [e] = await db.insert(employees).values({ userId: u.id, fullName: `QA Activate ${stamp}`, partnerId: `SPA${n9().slice(0, 5)}`, ...fields } as any).returning();
    empIds.push(e.id);
    return e;
}
const emp = async (id: number) => (await db.select().from(employees).where(eq(employees.id, id)).limit(1))[0];

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    try {
        const sa = await makeSuperAdmin(stamp); adminId = sa.id;
        const S = await api.login(sa.username, sa.password);
        const add = async (extra: Record<string, unknown>) => {
            const r = await api.post('/api/admin/servicemen/create', { partnerName: `QA Add ${stamp}`, phone: `6${n9()}`, partnerType: 'Individual', services: [], location: '581401', ...extra }, S);
            if (r.body?.data?.id) { empIds.push(r.body.data.id); userIds.push(r.body.data.userId); }
            return r;
        };
        const audits = async (id: number) => (await db.execute(sql`SELECT action, from_state, to_state, changed_by FROM audit_logs WHERE entity_type = 'employee' AND entity_id = ${id} ORDER BY id`) as any).rows ?? [];

        // 1. unticked
        const r1 = await add({});
        const e1 = await emp(r1.body?.data?.id);
        check('Add expert without the tick: starts pending and switched off', r1.status === 201 && e1?.documentVerificationStatus === 'pending' && e1.isActive === false && !e1.documentVerifiedAt, `${r1.status} ${e1?.documentVerificationStatus} ${e1?.isActive}`);
        const [u1] = await db.select().from(users).where(eq(users.id, e1.userId)).limit(1);
        check('…they can still sign in (to upload documents), but are not marked verified', u1?.isActive === true && u1.isVerified === false);
        check('…and no "Verified" record is written', !(await audits(e1.id)).some((a: any) => a.action === 'employee_verified'));

        // 2. ticked
        const r2 = await add({ documentsChecked: true });
        const e2 = await emp(r2.body?.data?.id);
        check('Add expert with "documents checked": verified, with who and when', e2?.documentVerificationStatus === 'verified' && e2.isActive === true && !!e2.documentVerifiedAt && e2.documentVerifiedBy === sa.id, `${e2?.documentVerificationStatus} by ${e2?.documentVerifiedBy}`);
        check('…and a "Verified" record under the admin', (await audits(e2.id)).some((a: any) => a.action === 'employee_verified' && a.changed_by === sa.id));
        const d2 = (await api.get(`/api/admin/servicemen/${e2.id}/detail`, S)).body?.data;
        check('…the employee page shows who verified them', d2?.profile?.verification?.by === sa.username && d2.profile.joined.method === 'Add expert (documents checked)', JSON.stringify(d2?.profile?.joined));

        // 3. pending / rejected
        const a3 = await api.post(`/api/admin/servicemen/${e1.id}/activate`, {}, S);
        check('Activate on a pending expert is refused, pointing to Verify', a3.status === 409 && a3.body?.code === 'NEEDS_VERIFY' && /Verify/.test(a3.body?.message ?? ''), `${a3.status} ${a3.body?.message}`);
        check('…and changes nothing', (await emp(e1.id))?.documentVerificationStatus === 'pending' && (await emp(e1.id))?.isActive === false);
        const rej = await legacy({ documentVerificationStatus: 'rejected', isActive: false });
        const a3b = await api.post(`/api/admin/servicemen/${rej.id}/activate`, {}, S);
        check('Activate on a rejected expert is refused', a3b.status === 409 && (await emp(rej.id))?.documentVerificationStatus === 'rejected', `${a3b.status}`);

        // 4. suspended, never checked
        const sus = await legacy({ documentVerificationStatus: 'suspended', isActive: false });
        const a4 = await api.post(`/api/admin/servicemen/${sus.id}/activate`, {}, S);
        check('Activate on a suspended expert with no record of a document check is refused', a4.status === 409 && a4.body?.code === 'NEEDS_VERIFY' && (await emp(sus.id))?.documentVerificationStatus === 'suspended', `${a4.status} ${a4.body?.message}`);
        const v4 = await api.post(`/api/admin/servicemen/${sus.id}/approve`, {}, S);
        const e4 = await emp(sus.id);
        check('…Verify works, and records who', v4.status === 200 && e4?.documentVerificationStatus === 'verified' && e4.documentVerifiedBy === sa.id);
        await api.post(`/api/admin/servicemen/${sus.id}/suspend`, { reason: 'QA' }, S);
        const a4b = await api.post(`/api/admin/servicemen/${sus.id}/activate`, {}, S);
        check('…after that, suspend then Activate works', a4b.status === 200 && (await emp(sus.id))?.documentVerificationStatus === 'verified', `${a4b.status}`);
        const trail = (await audits(sus.id)).map((a: any) => `${a.action}:${a.from_state}>${a.to_state}`);
        check('…and the record shows verified, suspended, activated in order', trail.join(' ') === 'employee_verified:suspended>verified employee_suspended:verified>suspended employee_activated:suspended>verified', trail.join(' '));

        // 5. suspended, verified earlier on the verification page
        const sus2 = await legacy({ documentVerificationStatus: 'suspended', isActive: false, documentVerifiedAt: new Date(Date.now() - 30 * 86_400_000), documentVerifiedBy: sa.id });
        const a5 = await api.post(`/api/admin/servicemen/${sus2.id}/activate`, {}, S);
        check('Activate on a suspended expert who was verified earlier works', a5.status === 200 && (await emp(sus2.id))?.documentVerificationStatus === 'verified' && (await emp(sus2.id))?.isActive === true, `${a5.status} ${a5.body?.message}`);

        // 6. verified, switched off in bulk
        const off = await legacy({ documentVerificationStatus: 'verified', isActive: false });
        const a6 = await api.post(`/api/admin/servicemen/${off.id}/activate`, {}, S);
        check('a verified expert switched off in bulk can be switched back on', a6.status === 200 && (await emp(off.id))?.isActive === true && (await emp(off.id))?.documentVerificationStatus === 'verified', `${a6.status}`);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    for (const id of empIds) {
        await db.execute(sql`DELETE FROM audit_logs WHERE entity_type = 'employee' AND entity_id = ${id}`);
        await db.execute(sql`DELETE FROM notifications WHERE user_id IN (SELECT user_id FROM employees WHERE id = ${id})`).catch(() => {});
        await db.execute(sql`DELETE FROM partner_wallets WHERE partner_id = ${id}`).catch(() => {});
        await db.execute(sql`DELETE FROM employees WHERE id = ${id}`);
    }
    for (const id of userIds) {
        await db.execute(sql`DELETE FROM notifications WHERE user_id = ${id}`).catch(() => {});
        await db.execute(sql`DELETE FROM auth_sessions WHERE user_id = ${id}`).catch(() => {});
        await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
    }
    if (adminId) {
        await db.execute(sql`DELETE FROM audit_logs WHERE changed_by = ${adminId}`).catch(() => {});
        await db.execute(sql`DELETE FROM auth_sessions WHERE admin_user_id = ${adminId}`).catch(() => {});
        await db.execute(sql`DELETE FROM admin_users WHERE id = ${adminId}`).catch(() => {});
    }
    process.exit(summary());
});
