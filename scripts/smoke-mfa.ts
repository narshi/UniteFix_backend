/**
 * Two-step login (TOTP) for website logins: setup by QR, sign-in with a code
 * or backup code, replay refused, wrong codes lock, step-up before sensitive
 * actions, MFA_REQUIRED forces setup at sign-in, can't switch off while
 * required, super-admin reset, secrets never sent to the browser.
 *
 *   npm run smoke:mfa
 */

import bcrypt from 'bcrypt';
import { eq, inArray, and, or } from 'drizzle-orm';
import { bootServer, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { adminUsers, authSessions, auditLogs } from '../shared/schema';
import { codeAt, currentStep } from '../server/lib/totp';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];

async function main() {
    const { base, close } = await bootServer();
    const call = async (method: string, path: string, body?: any, token?: string | null) => {
        const r = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const login = (u: string, p: string) => call('POST', '/api/admin/auth/login', { username: u, password: p });
    const code = (secret: string, offset = 0) => codeAt(secret, currentStep() + offset);
    const reset = (id: number) => db.update(adminUsers).set({ failedLoginCount: 0, lockedUntil: null }).where(eq(adminUsers.id, id));

    try {
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);

        // ── without two-step: unchanged ──
        const plain = await login(sa.username, sa.password);
        check('without two-step, sign-in works exactly as before', plain.status === 200 && !!plain.body?.token && !plain.body?.mfaRequired);
        check('the sign-in answer carries no password or two-step secrets', plain.body?.admin && !('password' in plain.body.admin) && !('mfaSecret' in plain.body.admin) && !('mfaBackupCodes' in plain.body.admin) && plain.body.admin.mfaEnabled === false, Object.keys(plain.body?.admin ?? {}).filter(k => /pass|mfa/i.test(k)).join(','));
        const T0 = plain.body.token;
        const schemaNoMfa = await call('GET', '/api/admin/db/schema', undefined, T0);
        check('a login without two-step isn\'t stopped at sensitive actions (until required)', schemaNoMfa.status !== 403 || schemaNoMfa.body?.code !== 'MFA_STEP_UP', `${schemaNoMfa.status} ${schemaNoMfa.body?.code}`);

        // ── setup ──
        const setup = await call('POST', '/api/admin/auth/mfa/setup', {}, T0);
        const secret: string = setup.body?.data?.secret;
        check('setup gives a QR code and the key to type in', setup.status === 200 && /^data:image\/png;base64,/.test(setup.body?.data?.qr ?? '') && /^otpauth:\/\/totp\/UniteFix/.test(setup.body?.data?.otpauthUrl ?? '') && secret?.length === 32);
        const wrongConfirm = await call('POST', '/api/admin/auth/mfa/setup/confirm', { code: '000000' }, T0);
        check('a wrong first code doesn\'t switch it on', wrongConfirm.status === 400 && !(await db.select().from(adminUsers).where(eq(adminUsers.id, sa.id)))[0].mfaEnabledAt);
        const confirm = await call('POST', '/api/admin/auth/mfa/setup/confirm', { code: code(secret) }, T0);
        const backups: string[] = confirm.body?.backupCodes ?? [];
        const [row] = await db.select().from(adminUsers).where(eq(adminUsers.id, sa.id));
        check('the right code switches it on and gives 10 backup codes (shown once)', confirm.status === 200 && backups.length === 10 && backups.every(b => /^[a-z2-9]{4}-[a-z2-9]{4}$/.test(b)) && !!row.mfaEnabledAt, `${confirm.status} ${backups.length}`);
        check('stored encrypted (not the key itself), backup codes stored hashed', !!row.mfaSecret && !row.mfaSecret.includes(secret) && row.mfaSecret.startsWith('v1:') && !(row.mfaBackupCodes ?? []).some(h => backups.includes(h)));
        const st = await call('GET', '/api/admin/auth/mfa/status', undefined, T0);
        check('status: on, 10 backup codes left, not required', st.body?.data?.enabled === true && st.body.data.backupCodesLeft === 10 && st.body.data.required === false);

        // ── sign-in with two-step ──
        const pw = await login(sa.username, sa.password);
        check('now the password alone doesn\'t sign in: it asks for a code', pw.status === 200 && pw.body?.mfaRequired === true && !pw.body?.token && !!pw.body?.mfaToken);
        const half = pw.body.mfaToken;
        check('the half sign-in token opens nothing else', (await call('GET', '/api/admin/admins', undefined, half)).status === 403 && (await call('GET', '/api/hub/me', undefined, half)).status >= 401);
        const replay = await call('POST', '/api/admin/auth/mfa/verify', { mfaToken: half, code: code(secret) });
        check('the code used to switch it on can\'t be used again (replay)', replay.status === 401 && replay.body?.code === 'MFA_WRONG');
        const ok = await call('POST', '/api/admin/auth/mfa/verify', { mfaToken: half, code: code(secret, 1) });
        check('the next code (within the 30-second drift allowance) signs in', ok.status === 200 && !!ok.body?.token && ok.body.admin?.mfaEnabled === true, `${ok.status} ${ok.body?.message}`);
        const T1 = ok.body.token;
        check('…and the same code a second time is refused', (await call('POST', '/api/admin/auth/mfa/verify', { mfaToken: half, code: code(secret, 1) })).status === 401);

        const pw2 = await login(sa.username, sa.password);
        const bk = await call('POST', '/api/admin/auth/mfa/verify', { mfaToken: pw2.body.mfaToken, code: backups[0].toUpperCase().replace('-', ' ') });
        check('a backup code signs in (any case, spaces fine) and says how many are left', bk.status === 200 && !!bk.body?.token && bk.body.backupCodesLeft === 9, `${bk.status} ${bk.body?.backupCodesLeft}`);
        const pw3 = await login(sa.username, sa.password);
        check('…once only', (await call('POST', '/api/admin/auth/mfa/verify', { mfaToken: pw3.body.mfaToken, code: backups[0] })).status === 401);
        await reset(sa.id);

        // ── wrong codes lock ──
        const pw4 = await login(sa.username, sa.password);
        const wrongs = [];
        for (let i = 0; i < 5; i++) wrongs.push((await call('POST', '/api/admin/auth/mfa/verify', { mfaToken: pw4.body.mfaToken, code: '123456' })).status);
        const locked = await call('POST', '/api/admin/auth/mfa/verify', { mfaToken: pw4.body.mfaToken, code: code(secret, 1) });
        check('5 wrong codes lock the login like wrong passwords do', wrongs.every(s => s === 401) && locked.status === 429 && locked.body?.code === 'LOGIN_LOCKED', `${wrongs} ${locked.status}`);
        check('…and the password step is locked too', (await login(sa.username, sa.password)).status === 429);
        await reset(sa.id);
        check('an expired or made-up half token is refused', (await call('POST', '/api/admin/auth/mfa/verify', { mfaToken: 'x.y.z', code: code(secret) })).body?.code === 'MFA_EXPIRED');

        // ── step-up ──
        const recent = await call('GET', '/api/admin/db/schema', undefined, T1);
        check('right after signing in with a code, sensitive actions go through', !(recent.status === 403 && recent.body?.code === 'MFA_STEP_UP'), `${recent.status}`);
        const sid1 = JSON.parse(Buffer.from(T1.split('.')[1], 'base64url').toString()).sid;
        await db.update(authSessions).set({ mfaAt: new Date(Date.now() - 11 * 60_000) }).where(eq(authSessions.id, sid1));
        const stale = await call('GET', '/api/admin/db/schema', undefined, T1);
        check('11 minutes later the database console asks for a code again', stale.status === 403 && stale.body?.code === 'MFA_STEP_UP');
        check('payout approval asks too', (await call('POST', '/api/admin/withdrawals/999999999/approve', {}, T1)).body?.code === 'MFA_STEP_UP');
        check('a wrong step-up code is refused', (await call('POST', '/api/admin/auth/mfa/step-up', { code: '000000' }, T1)).status === 401);
        await reset(sa.id);
        // (as if the earlier codes were used a minute ago: the person enters the one showing now)
        await db.update(adminUsers).set({ mfaLastStep: currentStep() - 2 }).where(eq(adminUsers.id, sa.id));
        const up = await call('POST', '/api/admin/auth/mfa/step-up', { code: code(secret) }, T1);
        const after = await call('GET', '/api/admin/db/schema', undefined, T1);
        check('entering the code lets it through for the next 10 minutes', up.status === 200 && !(after.status === 403 && after.body?.code === 'MFA_STEP_UP'), `${up.status} ${up.body?.message} ${after.status}`);

        // ── required ──
        const staffPw = `St-${stamp}-pw!`;
        const [staff] = await db.insert(adminUsers).values({ username: `qa_mfa_st_${stamp}`, email: `qa_mfa_st_${stamp}@example.test`, password: await bcrypt.hash(staffPw, 10), role: 'support', isActive: true } as any).returning();
        adminIds.push(staff.id);
        const sa2 = await makeSuperAdmin(`${stamp}b`); adminIds.push(sa2.id);
        process.env.MFA_REQUIRED = 'super_admin';
        const forced = await login(sa2.username, sa2.password);
        check('MFA_REQUIRED=super_admin: a super admin without it must set it up at sign-in', forced.status === 200 && forced.body?.mfaSetupRequired === true && !forced.body?.token);
        check('…a support login is not covered and signs in as usual', !!(await login(staff.username, staffPw)).body?.token);
        const fs = await call('POST', '/api/admin/auth/mfa/setup', { mfaToken: forced.body.mfaToken });
        const fsc = await call('POST', '/api/admin/auth/mfa/setup/confirm', { mfaToken: forced.body.mfaToken, code: code(fs.body?.data?.secret) });
        check('…setting it up then signs them in, with backup codes', fsc.status === 200 && !!fsc.body?.token && fsc.body.backupCodes?.length === 10, `${fs.status} ${fsc.status} ${fsc.body?.message}`);
        check('a "verify" half token can\'t be used to set up a new phone', (await call('POST', '/api/admin/auth/mfa/setup', { mfaToken: (await login(sa.username, sa.password)).body.mfaToken })).status === 401);
        const off = await call('POST', '/api/admin/auth/mfa/disable', { code: code(secret, 1) }, T1);
        check('while required it can\'t be switched off', off.status === 403 && off.body?.code === 'MFA_REQUIRED');
        process.env.MFA_REQUIRED = '';

        // ── reset by a super admin ──
        const T2 = fsc.body.token;
        const rs = await call('POST', `/api/admin/admins/${sa.id}/mfa/reset`, {}, T2);
        check('a super admin resets a lost phone: two-step off, signed out everywhere', rs.status === 200 && !(await db.select().from(adminUsers).where(eq(adminUsers.id, sa.id)))[0].mfaEnabledAt && (await call('GET', '/api/admin/admins', undefined, T1)).status === 401);
        check('…the next sign-in is password only again', !!(await login(sa.username, sa.password)).body?.token);
        check('a support login can\'t reset anyone', (await call('POST', `/api/admin/admins/${sa2.id}/mfa/reset`, {}, (await login(staff.username, staffPw)).body.token)).status === 403);
        const audits = await db.select({ a: auditLogs.action }).from(auditLogs).where(and(eq(auditLogs.entityType, 'admin_user'), inArray(auditLogs.entityId, [sa.id, sa2.id])));
        check('switching on, backup code use and reset are all audited', ['mfa_enabled', 'mfa_backup_code_used', 'mfa_reset'].every(x => audits.some(r => r.a === x)), audits.map(r => r.a).join(','));
    } finally {
        process.env.MFA_REQUIRED = '';
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    try {
        if (adminIds.length) {
            await db.delete(auditLogs).where(or(and(eq(auditLogs.entityType, 'admin_user'), inArray(auditLogs.entityId, adminIds)), inArray(auditLogs.changedBy, adminIds)));
            await db.delete(authSessions).where(inArray(authSessions.adminUserId, adminIds));
            await db.delete(adminUsers).where(inArray(adminUsers.id, adminIds));
        }
    } catch (e: any) { console.log('cleanup:', e.message); }
    process.exit(summary());
});
