/**
 * The website's sign-in cookie in a real browser (security 3.4):
 *   - signing in through the form opens the dashboard, and the token is
 *     nowhere a page script can reach (not in localStorage, sessionStorage or
 *     document.cookie);
 *   - pages, a reload, and a file download (fetch + header) all work;
 *   - a sign-in saved the old way (adminToken in localStorage, from before the
 *     change) is ignored and removed: the person signs in again once;
 *   - "Secure Logout" ends it: cookies gone, back to sign-in, a reload stays out.
 *
 *   1. npm run build, start dist/index.js locally (outside services blanked)
 *   2. UI_BASE=http://127.0.0.1:3056 npx tsx scripts/ui-check-web-session.ts
 */
import { chromium, type Page } from 'playwright';
import fs from 'fs';
import { sql } from 'drizzle-orm';
import { check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';

const BASE = process.env.UI_BASE ?? 'http://127.0.0.1:3056';
const OUT = process.env.UI_OUT ?? 'ui-shots/web-session';
fs.mkdirSync(OUT, { recursive: true });
const stamp = Date.now().toString(36);
const adminIds: number[] = [];

const onLogin = async (p: Page) => /\/admin\/login/.test(p.url()) || (await p.locator('#password').count()) > 0;
/** Anything token-shaped a page script could read. */
const tokenVisibleToScripts = (p: Page) => p.evaluate(() => {
    const all = [document.cookie];
    for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) all.push(`${s.key(i)}=${s.getItem(s.key(i)!)}`);
    return all.filter(v => /eyJ[\w-]+\.eyJ[\w-]+\./.test(v) || /adminToken|uf_s=/.test(v));
});

async function main() {
    const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
    const b = await chromium.launch();
    try {
        const ctx = await b.newContext({ viewport: { width: 1360, height: 1000 } });
        const p = await ctx.newPage();
        const errors: string[] = [], server500: string[] = [];
        let withdrawalsData = false;
        p.on('pageerror', e => errors.push(e.message));
        p.on('response', r => {
            const u = new URL(r.url());
            if (u.pathname.startsWith('/api/') && r.status() >= 500) server500.push(`${r.status()} ${u.pathname}`);
            if (u.pathname === '/api/admin/withdrawals' && r.status() === 200) withdrawalsData = true;
        });

        // ── Sign in through the form ──
        await p.goto(BASE + '/admin/login', { waitUntil: 'networkidle' });
        await p.fill('#username', sa.username); await p.fill('#password', sa.password);
        await p.locator('button[type="submit"]').click();
        await p.waitForFunction(() => !document.querySelector('#password'), null, { timeout: 15000 }).catch(() => {});
        await p.waitForLoadState('networkidle');
        // A first sign-in may ask for a new password (temporary one): choose one, as staff would.
        if (await p.locator('input[type="password"]').count() > 0 && !(await onLogin(p))) {
            const pw = `Nw-${stamp}-pw!9`;
            const boxes = p.locator('input[type="password"]');
            for (let i = 0; i < await boxes.count(); i++) await boxes.nth(i).fill(i === 0 && await boxes.count() > 2 ? sa.password : pw);
            await p.locator('button[type="submit"]').last().click().catch(() => {});
            await p.waitForLoadState('networkidle');
        }
        check('form sign-in: the dashboard opens', !(await onLogin(p)), p.url());
        const cookies = await ctx.cookies();
        const s = cookies.find(c => c.name === 'uf_s'), c = cookies.find(c => c.name === 'uf_csrf');
        check('…the browser holds the session cookie: HttpOnly, SameSite=Strict, HTTPS-only in production', !!s && s.httpOnly && s.sameSite === 'Strict' && s.secure, JSON.stringify(s && { httpOnly: s.httpOnly, sameSite: s.sameSite, secure: s.secure }));
        check('…and the readable CSRF cookie', !!c && !c.httpOnly);
        const leaks = await tokenVisibleToScripts(p);
        check('…the token is nowhere a page script can read (localStorage, sessionStorage, document.cookie)', leaks.length === 0, leaks.join(' | ').slice(0, 160));
        await p.screenshot({ path: `${OUT}/signed-in.png` });

        // ── Using it ──
        await p.goto(BASE + '/admin/withdrawals', { waitUntil: 'networkidle' });
        check('a staff page loads its data', withdrawalsData && !(await onLogin(p)));
        await p.reload({ waitUntil: 'networkidle' });
        check('a reload keeps the person signed in', !(await onLogin(p)), p.url());
        const dl = await p.evaluate(async () => {
            const csrf = document.cookie.split(';').map(x => x.trim()).find(x => x.startsWith('uf_csrf='))?.slice(8) ?? '';
            const r = await fetch('/api/admin/inventory/template', { headers: { 'X-CSRF-Token': decodeURIComponent(csrf) } });
            return { status: r.status, type: r.headers.get('content-type') ?? '' };
        });
        check('a file download made the way the pages make it (fetch + X-CSRF-Token) works', dl.status === 200, `${dl.status} ${dl.type}`);
        const bare = await p.evaluate(async () => (await fetch('/api/admin/me')).status);
        check('a call without the X-CSRF-Token header gets nothing, even from our own page', bare === 401, String(bare));

        // ── Sign out ──
        await p.getByRole('button', { name: /Secure Logout/i }).click();
        await p.waitForLoadState('networkidle'); await p.waitForTimeout(800);
        const left = (await ctx.cookies()).filter(x => x.name === 'uf_s' || x.name === 'uf_csrf');
        check('"Secure Logout": back to sign-in, both cookies gone', await onLogin(p) && left.length === 0, `${p.url()} left=${left.map(x => x.name)}`);
        await p.goto(BASE + '/admin/withdrawals', { waitUntil: 'networkidle' });
        check('…and opening a staff page again shows sign-in', await onLogin(p), p.url());
        check('no page errors, no server errors', errors.length === 0 && server500.length === 0, [...errors, ...server500].join(' | '));
        await ctx.close();

        // ── A sign-in saved before the change (17 Dec): one sign-in again ──
        const old = await b.newContext();
        const q = await old.newPage();
        await q.goto(BASE + '/admin/login');
        const r = await fetch(BASE + '/api/admin/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: sa.username, password: sa.password }) });
        const legacy = await r.json().catch(() => ({}));
        await q.evaluate(([t, u]) => { localStorage.setItem('adminToken', t); localStorage.setItem('adminUser', u); }, [legacy.token ?? 'x.y.z', JSON.stringify(legacy.admin ?? { id: 1 })]);
        await q.goto(BASE + '/admin/withdrawals', { waitUntil: 'networkidle' });
        check('a token saved the old way: sign-in page (the one-time sign-out)', await onLogin(q), q.url());
        check('…and the old token is removed from the browser', (await q.evaluate(() => localStorage.getItem('adminToken'))) === null);
        await q.screenshot({ path: `${OUT}/old-token-signed-out.png` });
        await old.close();
    } finally { await b.close(); }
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
