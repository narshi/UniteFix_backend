/**
 * End-to-end negative / critical pass against a RUNNING production build
 * (the real middleware stack: body limits, headers, session guard, two-step).
 *
 *   1. npm run build
 *   2. start dist/index.js locally with every outside service blanked (see the
 *      run notes in the security work log) on PORT=3056
 *   3. E2E_BASE=http://127.0.0.1:3056 npx tsx scripts/e2e-negative.ts
 *
 * Attacks: missing / forged / expired / "alg none" tokens, half sign-in
 * tokens, signed-out sessions, role escalation, malformed and oversized
 * bodies, hostile ids and query strings, prototype pollution, money races
 * (double withdrawals, double payouts, two-person rule, 24 h hold), hostile
 * uploads. Every answer is also checked for leaks: no 500, no stack trace,
 * no SQL text, no secrets. Test rows only; all removed at the end.
 */

import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { eq, sql } from 'drizzle-orm';
import { check, summary, db, makeSuperAdmin } from './lib/hub-test-kit';
import { users, employees, partnerWallets, withdrawalRequests, adminUsers } from '../shared/schema';
import { codeAt, currentStep } from '../server/lib/totp';

const BASE = process.env.E2E_BASE ?? 'http://127.0.0.1:3056';
const SECRET = process.env.JWT_SECRET as string;
const stamp = Date.now().toString(36);
const userIds: number[] = [], adminIds: number[] = [], withdrawalIds: number[] = [];
const leaks: string[] = [];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

type Res = { status: number; body: any; text: string; headers: Headers };
async function call(method: string, path: string, opts: { token?: string | null; body?: any; raw?: string | Buffer; type?: string; form?: FormData } = {}): Promise<Res> {
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    let body: any;
    if (opts.form) body = opts.form;
    else if (opts.raw !== undefined) { headers['Content-Type'] = opts.type ?? 'application/json'; body = opts.raw; }
    else if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
    const r = await fetch(BASE + path, { method, headers, body });
    const text = await r.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    // Leak watch on every answer.
    const where = `${method} ${path} → ${r.status}`;
    if (r.status >= 500 && r.status !== 503) leaks.push(`${where}: ${text.slice(0, 160)}`);
    if (/\bat [\w.<>]+ \(.*:\d+:\d+\)|node_modules[\\/]/.test(text)) leaks.push(`${where}: stack trace in reply`);
    if (/Failed query|\bselect .* from \b|syntax error at or near|relation ".*" does not exist/i.test(text)) leaks.push(`${where}: SQL in reply`);
    if (SECRET && text.includes(SECRET)) leaks.push(`${where}: JWT secret in reply`);
    return { status: r.status, body: json, text, headers: r.headers };
}
const denied = (r: Res) => r.status === 401 || r.status === 403;
const refusedClean = (r: Res) => r.status >= 400 && r.status < 500;

async function login(username: string, password: string) {
    const r = await call('POST', '/api/admin/auth/login', { body: { username, password } });
    return r.body?.token as string | undefined;
}

async function main() {
    // ── people ──
    const A = await makeSuperAdmin(`${stamp}a`); adminIds.push(A.id);
    const B = await makeSuperAdmin(`${stamp}b`); adminIds.push(B.id);
    const opPw = `Op-${stamp}-pw!`;
    const [op] = await db.insert(adminUsers).values({ username: `qa_op_${stamp}`, email: `qa_op_${stamp}@example.test`, password: await bcrypt.hash(opPw, 10), role: 'operator', isActive: true } as any).returning();
    adminIds.push(op.id);
    const person = async (role: string, n: number) => {
        const [u] = await db.insert(users).values({ phone: `+916${String(Date.now()).slice(-8)}${n}`, username: `QA E2E ${role} ${stamp}`, role, isActive: true, phoneVerified: true, email: `qa.e2e.${stamp}.${n}@example.test` } as any).returning();
        userIds.push(u.id);
        return { u, t: jwt.sign({ userId: u.id, role }, SECRET, { expiresIn: '1h' }) };
    };
    const cust = await person('user', 1);
    const tech = await person('serviceman', 2);
    const [emp] = await db.insert(employees).values({ userId: tech.u.id, fullName: 'QA E2E Tech', isActive: true, documentVerificationStatus: 'verified', upiId: 'qa.e2e@okaxis' } as any).returning();
    await db.insert(partnerWallets).values({ partnerId: emp.id, balanceAvailable: '1000.00', balanceHold: '0.00', totalEarned: '1000.00' } as any);

    const SA = (await login(A.username, A.password))!;
    const SB = (await login(B.username, B.password))!;
    const OP = (await login(op.username, opPw))!;
    check('control: both super admins and the operator can sign in', !!SA && !!SB && !!OP);

    const adminRoutes = ['/api/admin/withdrawals', '/api/admin/admins', '/api/admin/hub/payouts/queue', '/api/admin/auth/mfa/status'];
    for (const p of adminRoutes) check(`control: ${p} answers a super admin`, (await call('GET', p, { token: SA })).status === 200);

    // ══ 1. tokens ══
    for (const p of adminRoutes) check(`no token on ${p}: refused`, denied(await call('GET', p)));
    const forged = jwt.sign({ userId: A.id, role: 'super_admin', kind: 'admin' }, 'not-the-secret', { expiresIn: '1h' });
    check('a token signed with another key: refused', denied(await call('GET', '/api/admin/withdrawals', { token: forged })));
    const [h, p] = forged.split('.');
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    check('an "alg: none" token: refused', denied(await call('GET', '/api/admin/withdrawals', { token: none })));
    const expired = jwt.sign({ userId: cust.u.id, role: 'user' }, SECRET, { expiresIn: -10 });
    check('an expired token: refused', denied(await call('GET', '/api/notifications', { token: expired })));
    check('garbage in the Authorization header: refused, no crash', denied(await call('GET', '/api/admin/withdrawals', { token: 'x.y.z' })) && denied(await call('GET', '/api/admin/withdrawals', { token: 'a'.repeat(5000) })));
    void h;

    // ══ 2. role escalation ══
    for (const p of adminRoutes.slice(0, 3)) {
        check(`customer token on ${p}: refused`, denied(await call('GET', p, { token: cust.t })));
        check(`technician token on ${p}: refused`, denied(await call('GET', p, { token: tech.t })));
    }
    check('a customer can\'t request a technician payout', denied(await call('POST', '/api/partner/wallet/withdraw', { token: cust.t, body: { amount: 100, method: 'upi' } })));
    check('a customer token forged to say role "super_admin" (signed by us, no admin row): refused on admin routes', denied(await call('GET', '/api/admin/admins', { token: jwt.sign({ userId: cust.u.id, role: 'super_admin' }, SECRET, { expiresIn: '1h' }) })));
    check('an operator (broadband) can\'t list staff payouts', denied(await call('GET', '/api/admin/withdrawals', { token: OP })));
    check('an operator can\'t edit admins', denied(await call('GET', '/api/admin/admins', { token: OP })));
    const self = await call('PATCH', `/api/admin/admins/${op.id}`, { token: OP, body: { role: 'super_admin' } });
    const [opAfter] = await db.select({ role: adminUsers.role }).from(adminUsers).where(eq(adminUsers.id, op.id));
    check('an operator can\'t promote themselves to super admin', refusedClean(self) && opAfter.role === 'operator', `${self.status}`);

    // ══ 3. sessions and two-step ══
    const S3 = (await login(A.username, A.password))!;
    await call('POST', '/api/admin/auth/logout', { token: S3 });
    check('a signed-out token can\'t be used again', denied(await call('GET', '/api/admin/withdrawals', { token: S3 })));
    const setup = await call('POST', '/api/admin/auth/mfa/setup', { token: SB });
    const secret = setup.body?.data?.secret as string;
    if (!secret) throw new Error(`two-step setup: ${setup.status} ${setup.text.slice(0, 200)}`);
    const conf = await call('POST', '/api/admin/auth/mfa/setup/confirm', { token: SB, body: { code: codeAt(secret, currentStep()) } });
    check('control: two-step can be switched on', setup.status === 200 && conf.status === 200, `${setup.status} ${conf.status}`);
    const pw = await call('POST', '/api/admin/auth/login', { body: { username: B.username, password: B.password } });
    const half = pw.body?.mfaToken as string;
    check('with two-step on, the password alone gives no session token', pw.body?.mfaRequired === true && !pw.body?.token && !!half);
    check('the half sign-in token is useless as a session', denied(await call('GET', '/api/admin/withdrawals', { token: half })));
    const wrong = await call('POST', '/api/admin/auth/mfa/verify', { body: { mfaToken: half, code: '000000' } });
    check('a wrong code: refused', refusedClean(wrong) && !wrong.body?.token);
    const good = await call('POST', '/api/admin/auth/mfa/verify', { body: { mfaToken: half, code: codeAt(secret, currentStep() + 1) } });
    check('the right code: signed in', good.status === 200 && !!good.body?.token, `${good.status} ${good.body?.message}`);
    const SB2 = good.body?.token as string;
    const replay = await call('POST', '/api/admin/auth/mfa/verify', { body: { mfaToken: half, code: codeAt(secret, currentStep() + 1) } });
    check('the same code can\'t be used twice', !replay.body?.token);
    const tampered = half ? half.slice(0, -3) + (half.endsWith('a') ? 'bbb' : 'aaa') : 'x';
    check('a tampered half token: refused', !(await call('POST', '/api/admin/auth/mfa/verify', { body: { mfaToken: tampered, code: codeAt(secret, currentStep()) } })).body?.token);

    // ══ 4. hostile input ══
    const mal = await call('POST', '/api/admin/auth/login', { raw: '{"username": "x", "password": ' });
    check('malformed JSON: 400, not 500', mal.status === 400, `${mal.status}`);
    const huge = await call('POST', '/api/admin/auth/login', { raw: JSON.stringify({ username: 'x', password: 'y'.repeat(2 * 1024 * 1024) }) });
    check('a 2 MB JSON body: refused (413), not processed', huge.status === 413, `${huge.status}`);
    for (const id of ['abc', '-1', '0', '1e309', '99999999999999999999', '1%20OR%201%3D1', '..%2F..%2Fetc%2Fpasswd', '%00']) {
        const r1 = await call('GET', `/api/bookings/${id}/billing`, { token: cust.t });
        const r2 = await call('POST', `/api/admin/withdrawals/${id}/first-approval`, { token: SA });
        check(`hostile id "${decodeURIComponent(id)}": a clean 4xx`, refusedClean(r1) && refusedClean(r2), `${r1.status} ${r2.status}`);
    }
    for (const q of ["' OR 1=1--", "'; DROP TABLE users;--", '"><script>alert(1)</script>', '%', '\\']) {
        const r = await call('GET', `/api/admin/withdrawals?status=${encodeURIComponent(q)}&search=${encodeURIComponent(q)}`, { token: SA });
        check(`hostile query string ${JSON.stringify(q)}: no error`, r.status < 500, `${r.status}`);
    }
    const tbl: any = await db.execute(sql`SELECT count(*)::int AS n FROM users`);
    check('…and the users table is still there', ((tbl.rows ?? tbl)[0]?.n ?? 0) > 0);
    await call('POST', '/api/admin/auth/login', { body: JSON.parse('{"username":"x","password":"y","__proto__":{"isAdmin":true,"role":"super_admin"}}') });
    check('prototype pollution in a body has no effect on later requests', denied(await call('GET', '/api/admin/admins', { token: cust.t })) && ({} as any).isAdmin === undefined);
    const unknown = await call('GET', '/api/does-not-exist-' + stamp);
    check('an unknown API path: 404 JSON', unknown.status === 404 && unknown.body?.success === false);

    // ══ 5. security headers on the web app ══
    const page = await fetch(BASE + '/');
    const csp = page.headers.get('content-security-policy') ?? '';
    check('web pages send a Content-Security-Policy without inline scripts', /script-src/.test(csp) && !/script-src[^;]*'unsafe-inline'/.test(csp), csp.slice(0, 120));
    check('…nosniff and framing protection', page.headers.get('x-content-type-options') === 'nosniff' && (/frame-ancestors/.test(csp) || !!page.headers.get('x-frame-options')));
    check('…and no "X-Powered-By: Express"', !page.headers.get('x-powered-by'));

    // ══ 6. money: technician withdrawals ══
    for (const [label, amount] of [['0', 0], ['negative', -100], ['text', 'abc'], ['NaN', 'NaN'], ['huge', 1e12], ['more than the balance', 5000], ['an object', { $gt: 0 }]] as Array<[string, unknown]>) {
        const r = await call('POST', '/api/partner/wallet/withdraw', { token: tech.t, body: { amount, method: 'upi' } });
        check(`withdraw ${label}: refused`, refusedClean(r), `${r.status} ${r.body?.message}`);
    }
    check('withdraw to a method that isn\'t bank/upi: refused', refusedClean(await call('POST', '/api/partner/wallet/withdraw', { token: tech.t, body: { amount: 100, method: 'paypal' } })));
    let [w0] = await db.select().from(partnerWallets).where(eq(partnerWallets.partnerId, emp.id));
    check('…and none of those moved any money', parseFloat(w0.balanceAvailable as any) === 1000 && parseFloat(w0.balanceHold as any) === 0, `${w0.balanceAvailable} / ${w0.balanceHold}`);

    const burst = await Promise.all(Array.from({ length: 6 }, () => call('POST', '/api/partner/wallet/withdraw', { token: tech.t, body: { amount: 500, method: 'upi' } })));
    const okCount = burst.filter(r => r.status === 200).length;
    [w0] = await db.select().from(partnerWallets).where(eq(partnerWallets.partnerId, emp.id));
    const reqs = await db.select().from(withdrawalRequests).where(eq(withdrawalRequests.partnerId, emp.id));
    reqs.forEach(r => withdrawalIds.push(r.id));
    const avail = parseFloat(w0.balanceAvailable as any), hold = parseFloat(w0.balanceHold as any);
    check('6 withdrawals of ₹500 at once from ₹1,000: at most 2 go through', okCount <= 2 && okCount >= 1, `${okCount} ok`);
    // A request takes the money out of the wallet at once (under a row lock); the request row carries it.
    const inRequests = reqs.reduce((s, r) => s + parseFloat(r.amount as any), 0);
    check('…the wallet never goes negative and adds up (wallet + in requests = ₹1,000)', avail >= 0 && Math.abs(avail + hold + inRequests - 1000) < 0.001 && Math.abs(inRequests - 500 * okCount) < 0.001, `${avail} + ${hold} + ${inRequests}`);
    check('…one request row per success', reqs.length === okCount, `${reqs.length} rows`);

    // Double payout race: 8 presses by two admins on one request.
    const target = reqs[0];
    const pay = (tok: string, n: number) => {
        const fd = new FormData();
        fd.append('proof', new Blob([PNG], { type: 'image/png' }), 'proof.png');
        fd.append('mode', 'upi'); fd.append('reference', `7${stamp.slice(-4)}${n}0000`.slice(0, 12));
        return call('POST', `/api/admin/withdrawals/${target.id}/approve-manual`, { token: tok, form: fd });
    };
    const presses = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map(n => pay(n % 2 ? SA : SB2 || SA, n)));
    const paid = presses.filter(r => r.status === 200).length;
    const [after] = await db.select().from(withdrawalRequests).where(eq(withdrawalRequests.id, target.id));
    check('8 simultaneous "paid" presses by two staff: recorded once', paid === 1 && after.status === 'completed', `${paid} ok, ${after.status}; ${presses.map(r => r.status).join(',')}`);
    check('…a request already paid can\'t be rejected (refunded) afterwards', refusedClean(await call('POST', `/api/admin/withdrawals/${target.id}/reject`, { token: SA, body: { reason: 'late' } })));
    [w0] = await db.select().from(partnerWallets).where(eq(partnerWallets.partnerId, emp.id));
    check('…and the wallet is unchanged by the paying (no double debit, no refund)', Math.abs(parseFloat(w0.balanceAvailable as any) + parseFloat(w0.balanceHold as any) - (avail + hold)) < 0.001, `${w0.balanceAvailable} / ${w0.balanceHold}`);

    // Reject then try to pay.
    if (reqs[1]) {
        const rj = await call('POST', `/api/admin/withdrawals/${reqs[1].id}/reject`, { token: SA, body: { reason: 'QA' } });
        const pr = await call('POST', `/api/admin/withdrawals/${reqs[1].id}/first-approval`, { token: SA });
        const fd = new FormData(); fd.append('proof', new Blob([PNG], { type: 'image/png' }), 'p.png'); fd.append('mode', 'upi'); fd.append('reference', `8${stamp.slice(-4)}000001`.slice(0, 12));
        const pm = await call('POST', `/api/admin/withdrawals/${reqs[1].id}/approve-manual`, { token: SA, form: fd });
        check('a rejected (refunded) request can\'t then be paid', rj.status === 200 && refusedClean(pr) && refusedClean(pm), `${rj.status} ${pr.status} ${pm.status}`);
        const [wr] = await db.select().from(partnerWallets).where(eq(partnerWallets.partnerId, emp.id));
        check('…the rejection refunded exactly once (₹500 back)', Math.abs(parseFloat(wr.balanceAvailable as any) - (avail + 500)) < 0.001, `${wr.balanceAvailable}`);
        const rj2 = await call('POST', `/api/admin/withdrawals/${reqs[1].id}/reject`, { token: SA, body: { reason: 'again' } });
        const [wr2] = await db.select().from(partnerWallets).where(eq(partnerWallets.partnerId, emp.id));
        check('…rejecting it a second time refunds nothing more', refusedClean(rj2) && wr2.balanceAvailable === wr.balanceAvailable, `${rj2.status} ${wr2.balanceAvailable}`);
    }

    // 24 h hold after a UPI change, through the app.
    await call('PUT', '/api/partner/profile/upi', { token: tech.t, body: { upiId: `qa.e2e.new${stamp}@ybl` } });
    const [w2] = await db.insert(withdrawalRequests).values({ partnerId: emp.id, amount: '50.00', method: 'upi', status: 'pending' } as any).returning();
    withdrawalIds.push(w2.id);
    const fdh = new FormData(); fdh.append('proof', new Blob([PNG], { type: 'image/png' }), 'p.png'); fdh.append('mode', 'upi'); fdh.append('reference', `9${stamp.slice(-4)}000002`.slice(0, 12));
    const held = await call('POST', `/api/admin/withdrawals/${w2.id}/approve-manual`, { token: SA, form: fdh });
    check('right after a UPI change, paying is held (409 PAYOUT_DETAILS_HELD)', held.status === 409 && held.body?.code === 'PAYOUT_DETAILS_HELD', `${held.status} ${held.body?.code}`);

    // Two-person race: A approves first, then A and B both press pay at once.
    await db.update(employees).set({ payoutDetailsChangedAt: null } as any).where(eq(employees.id, emp.id));
    const [big] = await db.insert(withdrawalRequests).values({ partnerId: emp.id, amount: '30000.00', method: 'upi', status: 'pending' } as any).returning();
    withdrawalIds.push(big.id);
    await call('POST', `/api/admin/withdrawals/${big.id}/first-approval`, { token: SA });
    const bigPay = (tok: string, n: number) => {
        const fd = new FormData(); fd.append('proof', new Blob([PNG], { type: 'image/png' }), 'p.png'); fd.append('mode', 'upi'); fd.append('reference', `6${stamp.slice(-4)}00${n}9`.slice(0, 12));
        return call('POST', `/api/admin/withdrawals/${big.id}/approve-manual`, { token: tok, form: fd });
    };
    const bp = await Promise.all([bigPay(SA, 1), bigPay(SB2, 2), bigPay(SB2, 3), bigPay(SA, 4)]);
    const [bigAfter] = await db.select().from(withdrawalRequests).where(eq(withdrawalRequests.id, big.id));
    check('₹30,000: the first approver\'s presses are refused, the other staff member\'s goes through once', bp.filter(r => r.status === 200).length === 1 && bigAfter.status === 'completed' && bigAfter.paidByAdminId === B.id, `${bp.map(r => `${r.status}:${r.body?.code ?? ''}`).join(',')} paidBy=${bigAfter.paidByAdminId}`);

    // ══ 7. hostile uploads ══
    const up = (blob: Blob, name: string) => { const fd = new FormData(); fd.append('image', blob, name); return call('POST', '/api/client/profile/picture', { token: cust.t, form: fd }); };
    const svg = await up(new Blob(['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'], { type: 'image/svg+xml' }), 'a.svg');
    check('SVG upload: 400 with a reason', svg.status === 400 && !!svg.body?.message);
    const html = await up(new Blob(['<html><script>alert(1)</script></html>'], { type: 'text/html' }), 'a.png');
    check('an HTML page named .png: refused', html.status === 400);
    const empty = await up(new Blob([], { type: 'image/png' }), 'empty.png');
    check('an empty file: a clean answer, no crash', empty.status < 500, `${empty.status}`);
    const big2 = await up(new Blob([Buffer.alloc(12 * 1024 * 1024, 1)], { type: 'image/jpeg' }), 'big.jpg');
    check('a 12 MB photo: 400 too large', big2.status === 400 && /too large/i.test(big2.body?.message ?? ''));
    const noFile = await call('POST', '/api/client/profile/picture', { token: cust.t, form: new FormData() });
    check('no file at all: a clean 4xx', refusedClean(noFile), `${noFile.status}`);

    // ══ 8. prices can't be set by the customer ══
    const shop = await call('POST', '/api/shop/create-order', { token: cust.t, body: { amount: 1, address: 'QA' } });
    check('the old /api/shop/create-order (charges the amount sent) is switched off', shop.status === 503 || shop.status === 404, `${shop.status}`);
    for (const [label, quantity] of [['0', 0], ['negative', -3], ['fractional', 1.5], ['over the limit', 21], ['text', 'two'], ['huge', 1e9]] as Array<[string, unknown]>) {
        const r = await call('POST', '/api/store/checkout/preview', { token: cust.t, body: { source: 'buy_now', items: [{ productId: 1, variantId: null, quantity }] } });
        const c = await call('POST', '/api/store/cart/lines', { token: cust.t, body: { productId: 1, variantId: null, quantity } });
        check(`store quantity ${label}: refused at preview and cart`, refusedClean(r) && refusedClean(c), `${r.status} ${c.status}`);
    }
    const ftth = await call('POST', '/api/ftth/recharges/initiate', { token: cust.t, body: { connectionId: 999999999, planId: 1, addonIds: [], amount: 1, totalPaise: 100 } });
    check('a broadband recharge with a made-up amount: the amount is ignored; someone else\'s / unknown connection refused', refusedClean(ftth), `${ftth.status}`);
    const neg = await call('POST', '/api/ftth/recharges/initiate', { token: cust.t, body: { connectionId: -1, planId: 0, addonIds: [-5] } });
    check('…and negative ids are refused', refusedClean(neg), `${neg.status}`);

    // ══ 9. leaks across everything above ══
    check('no answer above was a 500, leaked a stack trace, SQL or a secret', leaks.length === 0, leaks.slice(0, 6).join(' | '));
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const uids = userIds.join(',') || '0', wids = withdrawalIds.join(',') || '0', aids = adminIds.join(',') || '0';
    for (const q of [
        `DELETE FROM payout_approvals WHERE kind = 'withdrawal' AND ref_id IN (SELECT id FROM withdrawal_requests WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids})))`,
        `DELETE FROM withdrawal_requests WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM wallet_transactions_v2 WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM wallet_transactions WHERE provider_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM partner_wallets WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM audit_logs WHERE (entity_type = 'employee' AND entity_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))) OR (entity_type = 'withdrawal' AND entity_id IN (${wids})) OR changed_by IN (${aids}) OR (entity_type = 'admin_user' AND entity_id IN (${aids}))`,
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM employees WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
        `DELETE FROM auth_sessions WHERE admin_user_id IN (${aids})`,
        `DELETE FROM login_attempts WHERE username LIKE 'qa\\_%${stamp}%'`,
        `DELETE FROM admin_users WHERE id IN (${aids})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { if (!/does not exist/.test(e.message)) console.error('cleanup:', e.message); } }
    process.exit(summary());
});
