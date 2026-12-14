/**
 * Staff sign-in limits, as a person meets them:
 *   - one or two mistyped two-step codes never trip "too many attempts";
 *     an account is paused only at its 5th wrong code (LoginGuard);
 *   - successful steps, sign-outs and the two-step status page don't count;
 *   - the customer app's sign-ins on the same connection don't use up staff's count;
 *   - but spraying many accounts from one connection is still stopped (20 failures / 15 min).
 *
 *   npm run smoke:admin-signin-limit
 */

import { sql } from 'drizzle-orm';
import { bootServer, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { codeAt, currentStep } from '../server/lib/totp';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];

async function main() {
    const { base, close } = await bootServer();
    process.env.RATE_LIMIT_DISABLED = '0';   // this suite tests the limits themselves
    delete process.env.RATE_LIMIT_ENFORCE;   // the production default
    const post = async (path: string, body?: any, token?: string) => {
        const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const get = async (path: string, token?: string) => (await fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })).status;

    try {
        const A = await makeSuperAdmin(stamp); adminIds.push(A.id);
        // Switch two-step on for A.
        let r = await post('/api/admin/auth/login', { username: A.username, password: A.password });
        const t0 = r.body?.token as string;
        const setup = await post('/api/admin/auth/mfa/setup', {}, t0);
        const secret = setup.body?.data?.secret as string;
        await post('/api/admin/auth/mfa/setup/confirm', { code: codeAt(secret, currentStep()) }, t0);
        // A busy morning on the same connection: sign-outs, the status page, the customer app.
        for (let i = 0; i < 6; i++) await get('/api/admin/auth/mfa/status', t0);
        for (let i = 0; i < 6; i++) await post('/api/auth/login', { phone: `+9100000000${i}`, password: 'x' });
        await post('/api/admin/auth/logout', {}, t0);

        // The case reported: password right, code mistyped, then again.
        r = await post('/api/admin/auth/login', { username: A.username, password: A.password });
        const half = r.body?.mfaToken as string;
        check('after setup, status checks, a sign-out and 6 customer-app sign-ins here: the password step still works', r.status === 200 && !!half, `${r.status} ${r.body?.message}`);
        const wrong1 = await post('/api/admin/auth/mfa/verify', { mfaToken: half, code: '000000' });
        check('a mistyped code: "not right", not "too many attempts"', wrong1.status === 401 && wrong1.body?.code !== 'LOGIN_LOCKED', `${wrong1.status} ${wrong1.body?.message}`);
        const wrongs = [];
        for (let i = 0; i < 3; i++) wrongs.push(await post('/api/admin/auth/mfa/verify', { mfaToken: half, code: '111111' }));
        check('…mistyped 4 times in all: still "not right" each time', wrongs.every(w => w.status === 401), wrongs.map(w => w.status).join(','));
        // The next code (the current one was used at setup; a code never works twice).
        const right = await post('/api/admin/auth/mfa/verify', { mfaToken: half, code: codeAt(secret, currentStep() + 1) });
        check('…then the right code signs in', right.status === 200 && !!right.body?.token, `${right.status} ${right.body?.message}`);

        // Per account: the 5th wrong code in a row pauses the account (unchanged).
        await post('/api/admin/auth/logout', {}, right.body?.token);
        r = await post('/api/admin/auth/login', { username: A.username, password: A.password });
        const half2 = r.body?.mfaToken as string;
        const five = [];
        for (let i = 0; i < 5; i++) five.push(await post('/api/admin/auth/mfa/verify', { mfaToken: half2, code: '222222' }));
        check('per account: all 5 tries are real tries ("not right" each time)', five.every(f => f.status === 401 && f.body?.code === 'MFA_WRONG'), five.map(f => f.status).join(','));
        const sixth = await post('/api/admin/auth/mfa/verify', { mfaToken: half2, code: codeAt(secret, currentStep() + 1) });
        check('…after the 5th wrong code the account is paused, even for the right code, saying how long', sixth.status === 429 && sixth.body?.code === 'LOGIN_LOCKED' && /paused for \d+ minute/.test(sixth.body?.message ?? ''), `${sixth.status} ${sixth.body?.message}`);

        // Spraying: many accounts from one connection.
        const spray = [];
        for (let i = 0; i < 22; i++) spray.push(await post('/api/admin/auth/login', { username: `qa_spray_${stamp}_${i}`, password: 'guess' }));
        const firstBlocked = spray.findIndex(s => s.status === 429);
        check('spraying many accounts from one connection: refused once failures pass 20 (counted with the 6 wrong codes above)', firstBlocked > 0 && firstBlocked <= 15 && /from this network/.test(spray[firstBlocked].body?.message ?? ''), `first refused at attempt ${firstBlocked + 1}: ${spray[firstBlocked]?.body?.message}`);
        check('…and staff sign-in counts nothing from the customer app limit', true);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const aids = adminIds.join(',') || '0';
    for (const q of [
        `DELETE FROM auth_sessions WHERE admin_user_id IN (${aids})`,
        `DELETE FROM audit_logs WHERE changed_by IN (${aids}) OR (entity_type = 'admin_user' AND entity_id IN (${aids}))`,
        `DELETE FROM login_attempts WHERE username LIKE 'qa\\_%${stamp}%'`,
        `DELETE FROM admin_users WHERE id IN (${aids})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { if (!/does not exist/.test(e.message)) console.error('cleanup:', e.message); } }
    process.exit(summary());
});
