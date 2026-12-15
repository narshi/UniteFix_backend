/**
 * Partner Hub two-step login by date (PARTNER_MFA_FROM).
 *  1. Not set: nothing changes; status has no date.
 *  2. Date ahead: still nothing enforced, but the status carries the date for
 *     the partner with payouts (banner), not for the one without.
 *  3. Date reached: the partner with payouts must set it up at sign-in; a
 *     login that signed in BEFORE the date is held to "who am I" in the Hub and
 *     on the B2B routes, until it sets two-step up. The partner without
 *     payouts is unaffected.
 *  4. Staff: the business's logins with two-step on/off and the rule; a super
 *     admin can reset a lost phone.
 * Local database only; cleans up after itself.
 *
 *   npm run smoke:partner-two-step
 */
import { eq } from 'drizzle-orm';
import { bootServer, check, summary, makeSuperAdmin, cleanupPartners, db, ownPasswordChosen } from './lib/hub-test-kit';
import { adminUsers, businessPartners } from '../shared/schema';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerHubService } from '../server/services/partner-hub.service';
import { codeAt, currentStep } from '../server/lib/totp';

const stamp = Date.now().toString(36);
const bpIds: number[] = [], adminIds: number[] = [];
const ist = (offsetDays: number) => new Date(Date.now() + 5.5 * 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);

async function main() {
    const { base, close } = await bootServer();
    const call = async (method: string, path: string, body?: any, token?: string | null) => {
        const r = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const login = (u: string, p: string) => call('POST', '/api/admin/auth/login', { username: u, password: p });
    const before = { MFA_REQUIRED: process.env.MFA_REQUIRED, PARTNER_MFA_FROM: process.env.PARTNER_MFA_FROM };
    process.env.MFA_REQUIRED = '';
    try {
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const S = (await login(sa.username, sa.password)).body?.token;
        const partner = async (name: string, upi: string | null) => {
            const bp = await BusinessPartnerService.create({ legalName: `${name} ${stamp}`, contactPhone: `6${String(Date.now()).slice(-9)}`, contactEmail: `qa_2s_${name.replace(/\W/g, '')}_${stamp}@example.test`, verticalCodes: ['electrical'], approvedByAdminId: sa.id } as any);
            bpIds.push(bp.id);
            if (upi) await db.update(businessPartners).set({ upiId: upi } as any).where(eq(businessPartners.id, bp.id));
            const ol = await PartnerHubService.createOwnerLogin(bp.id, {});
            await ownPasswordChosen(ol.username);
            const [a] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, ol.username)); adminIds.push(a.id);
            return { bp, user: ol.username, pass: ol.temporaryPassword, adminId: a.id };
        };
        await new Promise(r => setTimeout(r, 5));
        const paid = await partner('QA TwoStep Paid', 'qa2step@okaxis');
        await new Promise(r => setTimeout(r, 5));
        const free = await partner('QA TwoStep Free', null);
        const status = async (t: string) => (await call('GET', '/api/admin/auth/mfa/status', undefined, t)).body?.data;

        // 1. not set
        delete process.env.PARTNER_MFA_FROM;
        const P0 = (await login(paid.user, paid.pass)).body;
        check('PARTNER_MFA_FROM not set: a partner with payouts signs in with the password as before', !!P0?.token && !P0.mfaSetupRequired, JSON.stringify(P0).slice(0, 160));
        const s0 = await status(P0.token);
        check('…the status has no date, nothing required', s0?.required === false && s0.requiredFrom === null && s0.isPartner === true, JSON.stringify(s0));

        // 2. date ahead
        process.env.PARTNER_MFA_FROM = ist(14);
        const s1 = await status(P0.token);
        check('date ahead: the partner with payouts sees the date (for the banner)', s1?.required === false && !!s1.requiredFrom && s1.requiredFrom.startsWith(ist(13)), JSON.stringify(s1));
        check('…the Hub still works for them', (await call('GET', '/api/hub/bank', undefined, P0.token)).status === 200);
        const F0 = (await login(free.user, free.pass)).body;
        check('…the partner without payouts gets no date', (await status(F0.token))?.requiredFrom === null);

        // 3. date reached
        process.env.PARTNER_MFA_FROM = ist(0);
        const P1 = (await login(paid.user, paid.pass)).body;
        check('date reached: the partner with payouts must set it up at sign-in (no token from the password alone)', P1?.mfaSetupRequired === true && !P1.token && !!P1.mfaToken, JSON.stringify(P1).slice(0, 160));
        const held = await call('GET', '/api/hub/bank', undefined, P0.token);
        check('…a login that signed in before the date is held: Hub pages refused with MFA_SETUP_REQUIRED', held.status === 403 && held.body?.code === 'MFA_SETUP_REQUIRED', `${held.status} ${held.body?.code}`);
        check('…but "who am I" still answers, so the Hub can show the setup screen', (await call('GET', '/api/hub/me', undefined, P0.token)).status === 200);
        const b2b = await call('GET', '/api/b2b/me', undefined, P0.token);
        check('…the B2B routes hold it too', b2b.status === 403 && b2b.body?.code === 'MFA_SETUP_REQUIRED', `${b2b.status} ${b2b.body?.code}`);
        check('…its status says required', (await status(P0.token))?.required === true);
        const F1 = (await login(free.user, free.pass)).body;
        check('the partner without payouts is unaffected', !!F1?.token && !F1.mfaSetupRequired && (await call('GET', '/api/hub/bank', undefined, F1.token)).status === 200);

        // …sets it up from the held session; then the Hub opens.
        const setup = await call('POST', '/api/admin/auth/mfa/setup', {}, P0.token);
        const secret = setup.body?.data?.secret;
        const conf = await call('POST', '/api/admin/auth/mfa/setup/confirm', { code: codeAt(secret, currentStep()) }, P0.token);
        check('the held login can set two-step up', setup.status === 200 && conf.status === 200, `${setup.status} ${conf.status} ${conf.body?.message}`);
        check('…and then the Hub opens again', (await call('GET', '/api/hub/bank', undefined, P0.token)).status === 200);
        const P2 = (await login(paid.user, paid.pass)).body;
        check('…and the next sign-in asks for the code', P2?.mfaRequired === true && !P2.token);

        // 4. staff
        const lg = await call('GET', `/api/admin/business-partners/${paid.bp.id}/logins`, undefined, S);
        const row = lg.body?.data?.logins?.find((l: any) => l.adminUserId === paid.adminId);
        check('staff see the business\'s logins with two-step on, and that it is required', lg.status === 200 && !!row?.twoStepSince && lg.body.data.requiredNow === true && lg.body.data.hasPayouts === true, JSON.stringify(lg.body?.data).slice(0, 200));
        const lgFree = await call('GET', `/api/admin/business-partners/${free.bp.id}/logins`, undefined, S);
        check('…and for the partner without payouts: off, not required', lgFree.body?.data?.requiredNow === false && lgFree.body.data.logins?.[0]?.twoStepSince === null);
        const rs = await call('POST', `/api/admin/admins/${paid.adminId}/mfa/reset`, {}, S);
        const [after] = await db.select({ m: adminUsers.mfaEnabledAt }).from(adminUsers).where(eq(adminUsers.id, paid.adminId));
        check('a super admin can reset it for a lost phone', rs.status === 200 && after.m === null, `${rs.status}`);
        const P3 = (await login(paid.user, paid.pass)).body;
        check('…after which the partner sets it up again at the next sign-in', P3?.mfaSetupRequired === true);
    } finally {
        process.env.MFA_REQUIRED = before.MFA_REQUIRED ?? '';
        if (before.PARTNER_MFA_FROM === undefined) delete process.env.PARTNER_MFA_FROM; else process.env.PARTNER_MFA_FROM = before.PARTNER_MFA_FROM;
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    await cleanupPartners(bpIds, adminIds).catch(e => console.error('cleanup', e?.message));
    process.exit(summary());
});
