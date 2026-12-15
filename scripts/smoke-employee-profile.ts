/**
 * The admin employee page's "About" and "Activity" (GET /api/admin/servicemen/:id/detail).
 *  1. Added by staff (Add expert): recorded, with who; then Suspend / Activate /
 *     Verify each leave an audit row with who and the status before, and Verify
 *     saves verified-by and verified-at.
 *  2. Older accounts with nothing recorded: how they joined is worked out
 *     (SP id → staff; no SP id → app; 'Partner staff' → Partner Hub), marked inferred.
 *  3. A partner's technician: partner name, code, how and since, commission.
 *  4. Devices and sign-ins; jobs; masked identity numbers only.
 * Local database only; cleans up after itself.
 *
 *   npm run smoke:employee-profile
 */

import { sql } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { users, employees, businessPartners, authSessions, serviceRequests, partnerTechnicianInvites } from '../shared/schema';

const stamp = Date.now().toString(36);
const n9 = () => String(Math.floor(100000000 + Math.random() * 899999999));
const userIds: number[] = [], empIds: number[] = [], bpIds: number[] = [];
let adminId = 0;

async function legacyExpert(fields: Record<string, unknown>) {
    const [u] = await db.insert(users).values({ phone: `7${n9()}`, username: `QA Profile ${stamp}`, role: 'serviceman', isActive: true, phoneVerified: true } as any).returning();
    userIds.push(u.id);
    const [e] = await db.insert(employees).values({ userId: u.id, fullName: `QA Profile ${stamp}`, isActive: true, ...fields } as any).returning();
    empIds.push(e.id);
    return { u, e };
}

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    try {
        const sa = await makeSuperAdmin(stamp); adminId = sa.id;
        const S = await api.login(sa.username, sa.password);
        const detail = async (id: number) => (await api.get(`/api/admin/servicemen/${id}/detail`, S)).body?.data;

        // ── 1. added by staff, then suspend / activate / verify ──
        const phone = `6${n9()}`;
        const c = await api.post('/api/admin/servicemen/create', { partnerName: `QA Staff Added ${stamp}`, phone, partnerType: 'Individual', services: ['AC repair'], location: '581401', documentsChecked: true }, S);
        const id1 = c.body?.data?.id; if (id1) { empIds.push(id1); userIds.push(c.body.data.userId); }
        check('staff can add an expert', c.status === 201 && !!id1, `${c.status} ${JSON.stringify(c.body).slice(0, 160)}`);
        let d1 = await detail(id1);
        check('…the page says they were added by staff, and by whom (recorded, not guessed)', d1?.profile?.joined?.via === 'admin' && d1.profile.joined.by === sa.username && d1.profile.joined.inferred === false, JSON.stringify(d1?.profile?.joined));
        check('…and the timeline starts with "Account created"', d1?.activity?.some((a: any) => a.title === 'Account created' && a.by === sa.username));

        await api.post(`/api/admin/servicemen/${id1}/suspend`, { reason: 'QA documents unclear' }, S);
        await api.post(`/api/admin/servicemen/${id1}/activate`, {}, S);
        await api.post(`/api/admin/servicemen/${id1}/approve`, {}, S);
        d1 = await detail(id1);
        const titles = (d1?.activity ?? []).map((a: any) => `${a.title}|${a.detail ?? ''}|${a.by ?? ''}`);
        check('Suspend is recorded with who, the reason and the status before', titles.some((t: string) => t.startsWith('Suspended|"QA documents unclear"|' + sa.username)), titles.join(' / '));
        check('Activate is recorded with the status it came from', titles.some((t: string) => t === `Activated (unsuspended)|suspended → verified|${sa.username}`), titles.join(' / '));
        check('Verify is recorded with who', titles.some((t: string) => t.startsWith('Verified|') && t.endsWith(sa.username)));
        check('…and the Verification panel names who verified and when', d1?.profile?.verification?.by === sa.username && !!d1.profile.verification.at && d1.profile.verification.recorded === true, JSON.stringify(d1?.profile?.verification));

        // ── 2. older accounts: worked out, marked inferred ──
        const { e: staffOld } = await legacyExpert({ partnerId: `SPQ${stamp.slice(-5)}`, partnerType: 'Individual', documentVerificationStatus: 'verified' });
        const dOld = await detail(staffOld.id);
        check('an older expert with an SP id is shown as added by staff, marked as worked out', dOld?.profile?.joined?.via === 'admin' && dOld.profile.joined.inferred === true, JSON.stringify(dOld?.profile?.joined));
        check('…and the page says nobody recorded who verified them', dOld?.profile?.verification?.recorded === false && dOld.profile.verification.by === null);
        const { e: appOld } = await legacyExpert({ partnerType: 'Individual', documentVerificationStatus: 'pending' });
        check('an older expert without an SP id signed up in the app', (await detail(appOld.id))?.profile?.joined?.via === 'app_signup');

        // ── 3. a partner's technician ──
        const [bp] = await db.insert(businessPartners).values({ partnerCode: `QAPF-${stamp}`, legalName: `QA Profile Partner ${stamp}`, displayName: `QA Fixers ${stamp}`, contactName: 'QA Owner', contactPhone: `9${n9()}`, status: 'active' } as any).returning();
        bpIds.push(bp.id);
        const { e: tech } = await legacyExpert({ partnerId: `SPR${stamp.slice(-5)}`, partnerType: 'Partner staff', managedByPartnerId: bp.id, partnerCommissionType: 'percent', partnerCommissionValue: '20', documentVerificationStatus: 'pending' });
        const dT = await detail(tech.id);
        check('a technician added in Partner Hub shows as such', dT?.profile?.joined?.via === 'partner_hub', JSON.stringify(dT?.profile?.joined));
        check('…with the partner\'s name, code, how they joined and the commission', dT?.profile?.partner?.displayName === `QA Fixers ${stamp}` && dT.profile.partner.partnerCode === `QAPF-${stamp}`
            && dT.profile.partner.how === 'added' && dT.profile.partner.commission?.type === 'percent' && dT.profile.partner.contactName === 'QA Owner', JSON.stringify(dT?.profile?.partner));
        // An expert who joined with a joining code.
        const { e: joiner } = await legacyExpert({ partnerType: 'Individual', managedByPartnerId: bp.id, documentVerificationStatus: 'verified' });
        const joinedAt = new Date(Date.now() - 3 * 86_400_000);
        await db.insert(partnerTechnicianInvites).values({ businessPartnerId: bp.id, employeeId: joiner.id, codeHash: 'x', status: 'accepted', expiresAt: new Date(), acceptedAt: joinedAt } as any);
        const dJ = await detail(joiner.id);
        check('an expert who joined with a joining code: "how" and "since" come from the code', dJ?.profile?.partner?.how === 'joining_code' && new Date(dJ.profile.partner.since).getTime() === joinedAt.getTime(), JSON.stringify(dJ?.profile?.partner));
        check('…and it is in the timeline', dJ?.activity?.some((a: any) => a.kind === 'partner' && /joining code/.test(a.title)));

        // ── 4. devices, jobs, masking ──
        await db.insert(authSessions).values({ userId: tech.userId, kind: 'app', role: 'serviceman', platform: 'android', appVersion: '1.0.41', city: 'Sirsi', country: 'IN', createdAt: new Date(Date.now() - 86_400_000), lastSeenAt: new Date() } as any);
        const [cust] = await db.insert(users).values({ phone: `5${n9()}`, username: 'QA Profile Customer', role: 'user', isActive: true } as any).returning(); userIds.push(cust.id);
        await db.insert(serviceRequests).values({ userId: cust.id, serviceId: `QA-PF-${stamp}`, serviceType: 'AC repair', brand: 'x', model: 'x', description: 'QA', address: 'Sirsi 581401', status: 'completed', providerId: tech.id, completedAt: new Date() } as any);
        await db.update(employees).set({ aadhaarNumber: '123412341234', aadhaarDocUrl: 'https://example.test/a.jpg' } as any).where(sql`id = ${tech.id}`);
        const d4 = await detail(tech.id);
        check('devices in use are listed (platform, app version, place)', d4?.profile?.account?.devices?.[0]?.platform === 'android' && d4.profile.account.devices[0].appVersion === '1.0.41' && d4.profile.account.devices[0].place === 'Sirsi, IN', JSON.stringify(d4?.profile?.account?.devices));
        check('…last seen and the sign-in count', !!d4?.profile?.account?.lastSeenAt && d4.profile.account.signIns === 1);
        check('work: one job, completed', d4?.profile?.work?.total === 1 && d4.profile.work.completed === 1 && !!d4.profile.work.lastCompletedAt, JSON.stringify(d4?.profile?.work));
        check('the timeline has the sign-in and the job', d4?.activity?.some((a: any) => a.kind === 'sign_in') && d4.activity.some((a: any) => a.kind === 'job' && a.title.startsWith('Completed')));
        check('identity numbers stay masked', d4?.profile?.verification?.aadhaar === '••••1234' && d4.profile.verification.documents.aadhaar === true && !JSON.stringify(d4).includes('123412341234'), d4?.profile?.verification?.aadhaar);
        const times = (d4?.activity ?? []).map((a: any) => a.at);
        check('the timeline is newest first', times.every((t: string, i: number) => i === 0 || times[i - 1] >= t));
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    for (const id of empIds) {
        await db.execute(sql`DELETE FROM audit_logs WHERE entity_type = 'employee' AND entity_id = ${id}`);
        await db.execute(sql`DELETE FROM partner_technician_invites WHERE employee_id = ${id}`);
        await db.execute(sql`DELETE FROM service_requests WHERE provider_id = ${id}`);
        await db.execute(sql`DELETE FROM notifications WHERE user_id IN (SELECT user_id FROM employees WHERE id = ${id})`).catch(() => {});
        await db.execute(sql`DELETE FROM partner_wallets WHERE partner_id = ${id}`);
        await db.execute(sql`DELETE FROM employees WHERE id = ${id}`);
    }
    for (const id of userIds) {
        await db.execute(sql`DELETE FROM auth_sessions WHERE user_id = ${id}`);
        await db.execute(sql`DELETE FROM notifications WHERE user_id = ${id}`).catch(() => {});
        await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
    }
    for (const id of bpIds) await db.execute(sql`DELETE FROM business_partners WHERE id = ${id}`);
    if (adminId) {
        await db.execute(sql`DELETE FROM audit_logs WHERE changed_by = ${adminId}`).catch(() => {});
        await db.execute(sql`DELETE FROM auth_sessions WHERE admin_user_id = ${adminId}`).catch(() => {});
        await db.execute(sql`DELETE FROM admin_users WHERE id = ${adminId}`).catch(() => {});
    }
    process.exit(summary());
});
