/**
 * Browser negative pass on the staff web app (real production build, Chromium):
 *   - sign-in refusals show a reason and keep the person on the sign-in page
 *   - a tampered / signed-out / missing session never shows staff data and
 *     never leaves a blank or crashed page
 *   - stored script injection: names saved by customers and technicians that
 *     carry markup are shown as text on staff pages, never run
 *   - an operator (broadband) account opening staff-only pages gets no data
 * Fails on page errors and on any 500 from the API while pages load.
 *
 *   1. npm run build, start dist/index.js locally on 3056 (outside services blanked)
 *   2. UI_BASE=http://127.0.0.1:3056 npx tsx scripts/ui-e2e-negative.ts
 */
import { chromium, type Page } from 'playwright';
import bcrypt from 'bcrypt';
import fs from 'fs';
import { eq, sql } from 'drizzle-orm';
import { check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { adminUsers, users, employees, partnerWallets, withdrawalRequests } from '../shared/schema';

const BASE = process.env.UI_BASE ?? 'http://127.0.0.1:3056';
const OUT = process.env.UI_OUT ?? 'ui-shots/negative';
fs.mkdirSync(OUT, { recursive: true });
const stamp = Date.now().toString(36);
const adminIds: number[] = [], userIds: number[] = [];
const XSS = `<img src=x onerror="window.__xss=(window.__xss||0)+1">"><svg onload="window.__xss=9">`;

const api = async (method: string, path: string, body?: any, token?: string) => {
    const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
};

function watch(p: Page) {
    const errors: string[] = [], server500: string[] = [], dataSeen: string[] = [];
    p.on('pageerror', e => errors.push(e.message));
    p.on('dialog', d => { errors.push(`dialog: ${d.message()}`); d.dismiss().catch(() => {}); });
    p.on('response', r => {
        const u = new URL(r.url());
        if (!u.pathname.startsWith('/api/')) return;
        if (r.status() >= 500) server500.push(`${r.status()} ${u.pathname}`);
        if (r.status() === 200 && /^\/api\/admin\/(withdrawals|admins|audit-logs|hub\/payouts)/.test(u.pathname)) dataSeen.push(u.pathname);
    });
    return { errors, server500, dataSeen };
}
const onLogin = async (p: Page) => /\/admin\/login/.test(p.url()) || (await p.locator('#password').count()) > 0;
const notBlank = async (p: Page) => ((await p.locator('body').innerText()).trim().length > 20);

async function main() {
    const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
    const opPw = `Op-${stamp}-pw!`;
    const [op] = await db.insert(adminUsers).values({ username: `qa_uiop_${stamp}`, email: `qa_uiop_${stamp}@example.test`, password: await bcrypt.hash(opPw, 10), role: 'operator', isActive: true } as any).returning();
    adminIds.push(op.id);

    // A technician whose saved name carries markup, with a withdrawal staff will open.
    const [u] = await db.insert(users).values({ phone: `+915${String(Date.now()).slice(-9)}`, username: `QA ${XSS}`, role: 'serviceman', isActive: true, email: `qa.uix.${stamp}@example.test` } as any).returning();
    userIds.push(u.id);
    const [emp] = await db.insert(employees).values({ userId: u.id, fullName: `QA Tech ${XSS}`, isActive: true, documentVerificationStatus: 'verified', upiId: 'qa.uix@okaxis' } as any).returning();
    await db.insert(partnerWallets).values({ partnerId: emp.id, balanceAvailable: '0.00', balanceHold: '0.00', totalEarned: '0.00' } as any);
    await db.insert(withdrawalRequests).values({ partnerId: emp.id, amount: '777.00', method: 'upi', status: 'pending', notes: `note ${XSS}` } as any);

    const b = await chromium.launch();
    try {
        // ── 1. sign-in refusals ──
        let p = await b.newPage({ viewport: { width: 1280, height: 900 } });
        let w = watch(p);
        await p.goto(BASE + '/admin/login', { waitUntil: 'networkidle' });
        await p.locator('button[type="submit"]').click();
        await p.waitForTimeout(400);
        // The fields are `required`: the browser's own "Please fill in this field" stops an empty form.
        const missing = await p.locator('#username').evaluate((el: HTMLInputElement) => el.validity.valueMissing);
        check('empty sign-in: stopped by the form (field required), still on the sign-in page', missing && await onLogin(p) && !(await p.evaluate(() => document.cookie.split(';').map(c => c.trim()).find(c => c.startsWith('uf_csrf='))?.slice(8) || null)));
        await p.fill('#username', sa.username); await p.fill('#password', 'wrong-password');
        await p.locator('button[type="submit"]').click();
        await p.waitForTimeout(1200);
        const txt = await p.locator('body').innerText();
        check('wrong password: a reason is shown, still on the sign-in page', /invalid|incorrect|wrong/i.test(txt) && await onLogin(p), txt.slice(0, 160).replace(/\s+/g, ' '));
        await p.fill('#username', `' OR 1=1--`); await p.fill('#password', `' OR '1'='1`);
        await p.locator('button[type="submit"]').click();
        await p.waitForTimeout(1200);
        check('SQL-style input in the sign-in form: refused like any wrong password', await onLogin(p) && !(await p.evaluate(() => document.cookie.split(';').map(c => c.trim()).find(c => c.startsWith('uf_csrf='))?.slice(8) || null)));
        await p.screenshot({ path: `${OUT}/signin-refused.png` });
        check('sign-in page: no page errors, no server errors', w.errors.length === 0 && w.server500.length === 0, [...w.errors, ...w.server500].join(' | '));
        await p.close();

        // ── 2. no / tampered / signed-out sessions ──
        for (const path of ['/admin/withdrawals', '/admin/admins', '/admin/audit-logs', '/admin/go-live']) {
            p = await b.newPage(); w = watch(p);
            await p.goto(BASE + path, { waitUntil: 'networkidle' });
            check(`no session, ${path}: the sign-in page, no staff data`, await onLogin(p) && w.dataSeen.length === 0 && w.errors.length === 0, `${p.url()} ${w.dataSeen.join(',')} ${w.errors.join('|')}`);
            await p.close();
        }
        p = await b.newPage(); w = watch(p);
        await p.goto(BASE + '/admin/login');
        await p.evaluate(() => { (document.cookie = 'uf_s=' + encodeURIComponent('eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic3VwZXJfYWRtaW4ifQ.forged') + '; path=/', document.cookie = 'uf_csrf=uitest; path=/'); localStorage.setItem('adminUser', JSON.stringify({ id: 1, username: 'x', role: 'super_admin' })); });
        await p.goto(BASE + '/admin/withdrawals', { waitUntil: 'networkidle' });
        await p.waitForTimeout(800);
        check('a forged token in the browser: ends on sign-in, no staff data, not a blank or crashed page', await onLogin(p) && w.dataSeen.length === 0 && await notBlank(p) && w.errors.length === 0, `${p.url()} ${w.errors.join('|')}`);
        await p.screenshot({ path: `${OUT}/forged-token.png` });
        await p.close();

        const login = await api('POST', '/api/admin/auth/login', { username: sa.username, password: sa.password });
        p = await b.newPage({ viewport: { width: 1360, height: 1000 } }); w = watch(p);
        await p.goto(BASE + '/admin/login');
        await p.evaluate(([t, u]) => { (document.cookie = 'uf_s=' + encodeURIComponent(t) + '; path=/', document.cookie = 'uf_csrf=uitest; path=/'); localStorage.setItem('adminUser', u); }, [login.body.token, JSON.stringify(login.body.admin ?? login.body.user ?? {})]);
        await p.goto(BASE + '/admin/withdrawals', { waitUntil: 'networkidle' });
        check('control: a real session opens Withdrawals', !(await onLogin(p)) && w.dataSeen.includes('/api/admin/withdrawals'), p.url());

        // ── 3. stored script injection ──
        await p.getByText('777', { exact: false }).first().waitFor({ timeout: 8000 }).catch(() => {});
        const shown = await p.locator('body').innerText();
        const ran = await p.evaluate(() => (window as any).__xss);
        check('a technician name with markup is shown as text on Withdrawals', shown.includes('QA Tech <img') || shown.includes('onerror'), shown.slice(0, 120).replace(/\s+/g, ' '));
        check('…and never runs (no script, no dialog)', ran === undefined && !w.errors.some(e => e.startsWith('dialog')), String(ran));
        await p.screenshot({ path: `${OUT}/stored-markup-withdrawals.png`, fullPage: true });
        for (const path of ['/admin/audit-logs', '/admin/partner-earnings', '/admin/assignments']) {
            await p.goto(BASE + path, { waitUntil: 'networkidle' });
            check(`stored markup on ${path}: never runs`, (await p.evaluate(() => (window as any).__xss)) === undefined);
        }
        // Signed out on the server (another tab, or staff "sign out everywhere"): the page goes back to sign-in.
        await api('POST', '/api/admin/auth/logout', undefined, login.body.token);
        await p.goto(BASE + '/admin/withdrawals', { waitUntil: 'networkidle' });
        await p.waitForTimeout(800);
        check('after the session is signed out on the server: back to sign-in, nothing shown', await onLogin(p), p.url());
        check('signed-in pages: no page errors, no server errors', w.errors.length === 0 && w.server500.length === 0, [...w.errors, ...w.server500].join(' | '));
        await p.close();

        // ── 4. an operator (broadband) opening staff-only pages ──
        const ol = await api('POST', '/api/admin/auth/login', { username: op.username, password: opPw });
        p = await b.newPage({ viewport: { width: 1360, height: 1000 } }); w = watch(p);
        await p.goto(BASE + '/admin/login');
        await p.evaluate(([t, u]) => { (document.cookie = 'uf_s=' + encodeURIComponent(t) + '; path=/', document.cookie = 'uf_csrf=uitest; path=/'); localStorage.setItem('adminUser', u); }, [ol.body.token, JSON.stringify(ol.body.admin ?? ol.body.user ?? {})]);
        for (const path of ['/admin/withdrawals', '/admin/admins', '/admin/audit-logs']) {
            await p.goto(BASE + path, { waitUntil: 'networkidle' });
            await p.waitForTimeout(500);
            check(`operator on ${path}: no staff data reaches the browser, page not blank`, w.dataSeen.length === 0 && await notBlank(p), `${w.dataSeen.join(',')} ${p.url()}`);
        }
        await p.screenshot({ path: `${OUT}/operator-on-staff-page.png` });
        check('operator pages: no page errors, no server errors', w.errors.length === 0 && w.server500.length === 0, [...w.errors, ...w.server500].join(' | '));
        await p.close();

        // ── 5. phone width ──
        p = await b.newPage({ viewport: { width: 375, height: 760 } }); w = watch(p);
        await p.goto(BASE + '/admin/login', { waitUntil: 'networkidle' });
        const sideways = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        check('sign-in at phone width: no sideways scroll', !sideways);
        await p.close();
    } finally { await b.close(); }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const uids = userIds.join(',') || '0', aids = adminIds.join(',') || '0';
    for (const q of [
        `DELETE FROM withdrawal_requests WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM partner_wallets WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM employees WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
        `DELETE FROM audit_logs WHERE changed_by IN (${aids})`,
        `DELETE FROM auth_sessions WHERE admin_user_id IN (${aids})`,
        `DELETE FROM login_attempts WHERE username LIKE 'qa\\_%${stamp}%'`,
        `DELETE FROM admin_users WHERE id IN (${aids})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { if (!/does not exist/.test(e.message)) console.error('cleanup:', e.message); } }
    void eq;
    process.exit(summary());
});
