/**
 * Website sign-in in a cookie (security 3.4):
 *   - a website sign-in gets an HttpOnly, SameSite=Strict session cookie and a
 *     readable CSRF cookie, and NO token in the reply (nothing for a page script to steal);
 *   - the session is used only with a matching X-CSRF-Token header: the cookie
 *     alone (what another site could make the browser send) gets nothing;
 *   - a wrong header is refused outright;
 *   - two-step sign-ins end the same way;
 *   - sign-out clears the cookies and ends the session, so the old cookie stops working;
 *   - the apps are unchanged: no header → the token in the reply, Bearer works,
 *     and a request bringing its own Authorization is never overridden by a cookie.
 *
 *   npm run smoke:web-session
 */

import { sql } from 'drizzle-orm';
import { bootServer, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { codeAt, currentStep } from '../server/lib/totp';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];

/** name=value pairs from Set-Cookie, plus each cookie's attributes. */
function cookiesFrom(r: Response) {
    const jar: Record<string, { value: string; attrs: string }> = {};
    for (const c of r.headers.getSetCookie()) {
        const [pair, ...rest] = c.split(';');
        const i = pair.indexOf('=');
        jar[pair.slice(0, i).trim()] = { value: decodeURIComponent(pair.slice(i + 1)), attrs: rest.join(';').trim() };
    }
    return jar;
}

async function main() {
    const { base, close } = await bootServer();
    const call = async (method: string, path: string, opts: { body?: any; headers?: Record<string, string> } = {}) => {
        const r = await fetch(base + path, {
            method,
            headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers ?? {}) },
            body: opts.body ? JSON.stringify(opts.body) : undefined,
        });
        return { status: r.status, body: await r.json().catch(() => null), cookies: cookiesFrom(r) };
    };
    const WEB = { 'X-UniteFix-Web': '1' };

    try {
        const A = await makeSuperAdmin(stamp); adminIds.push(A.id);
        const B = await makeSuperAdmin(stamp + 'b'); adminIds.push(B.id);

        // ── Website sign-in ──
        const web = await call('POST', '/api/admin/auth/login', { body: { username: A.username, password: A.password }, headers: WEB });
        const s = web.cookies.uf_s, c = web.cookies.uf_csrf;
        check('website sign-in: succeeds with NO token in the reply', web.status === 200 && web.body?.success && !('token' in (web.body ?? {})) && !!web.body?.admin, `${web.status} keys=${Object.keys(web.body ?? {})}`);
        check('…session cookie is HttpOnly, SameSite=Strict, 8 hours, whole site', !!s?.value && /HttpOnly/i.test(s.attrs) && /SameSite=Strict/i.test(s.attrs) && /Max-Age=28800/.test(s.attrs) && /Path=\//.test(s.attrs), s?.attrs);
        check('…CSRF cookie is readable by the page (not HttpOnly), SameSite=Strict', !!c?.value && !/HttpOnly/i.test(c.attrs) && /SameSite=Strict/i.test(c.attrs), c?.attrs);
        check('…no admin secrets in the profile returned', !('passwordHash' in (web.body?.admin ?? {})) && !('mfaSecret' in (web.body?.admin ?? {})));
        const jar = `uf_s=${encodeURIComponent(s.value)}; uf_csrf=${encodeURIComponent(c.value)}`;

        // ── Using it ──
        const ok = await call('GET', '/api/admin/me', { headers: { Cookie: jar, 'X-CSRF-Token': c.value } });
        check('cookie + matching X-CSRF-Token: signed in (GET /api/admin/me → 200, right person)', ok.status === 200 && JSON.stringify(ok.body).includes(A.username), `${ok.status}`);
        const okPost = await call('POST', '/api/admin/auth/mfa/setup', { body: {}, headers: { Cookie: jar, 'X-CSRF-Token': c.value } });
        check('…and for a change (POST) too', okPost.status === 200, `${okPost.status} ${okPost.body?.message}`);
        const bare = await call('GET', '/api/admin/me', { headers: { Cookie: jar } });
        check('cookie alone (what another site could make a browser send): not signed in, 401', bare.status === 401, `${bare.status}`);
        const barePost = await call('POST', '/api/admin/auth/mfa/setup', { body: {}, headers: { Cookie: jar } });
        check('…a change with the cookie alone: refused, 401', barePost.status === 401, `${barePost.status}`);
        const forged = await call('POST', '/api/admin/auth/mfa/setup', { body: {}, headers: { Cookie: jar, 'X-CSRF-Token': 'guess' } });
        check('cookie + WRONG X-CSRF-Token: refused (403 CSRF, "reload the page")', forged.status === 403 && forged.body?.code === 'CSRF', `${forged.status} ${forged.body?.code}`);
        const noJar = await call('GET', '/api/admin/me', { headers: { 'X-CSRF-Token': c.value } });
        check('X-CSRF-Token without the cookies: 401', noJar.status === 401, `${noJar.status}`);
        const custom = await call('GET', '/api/auth/me', { headers: { Cookie: jar } });
        check('customer routes never pick up a staff cookie on their own', custom.status === 401 || custom.status === 404, `${custom.status}`);

        // ── Apps unchanged ──
        const app = await call('POST', '/api/admin/auth/login', { body: { username: B.username, password: B.password } });
        check('app sign-in (no website header): token in the reply, no cookies', app.status === 200 && typeof app.body?.token === 'string' && !app.cookies.uf_s, `${app.status}`);
        const bearer = await call('GET', '/api/admin/me', { headers: { Authorization: `Bearer ${app.body?.token}` } });
        check('…Bearer token works as before', bearer.status === 200 && JSON.stringify(bearer.body).includes(B.username), `${bearer.status}`);
        const both = await call('GET', '/api/admin/me', { headers: { Authorization: `Bearer ${app.body?.token}`, Cookie: jar, 'X-CSRF-Token': c.value } });
        check('a request bringing its own Authorization is answered as that person, never the cookie\'s', both.status === 200 && JSON.stringify(both.body).includes(`"id":${B.id}`) && !JSON.stringify(both.body).includes(`"id":${A.id}`), `${both.status} ${JSON.stringify(both.body).slice(0, 90)}`);

        // ── Sign-out ──
        const out = await call('POST', '/api/admin/auth/logout', { headers: { Cookie: jar, 'X-CSRF-Token': c.value } });
        check('sign-out: 200 and both cookies cleared (Max-Age=0)', out.status === 200 && /Max-Age=0/.test(out.cookies.uf_s?.attrs ?? '') && /Max-Age=0/.test(out.cookies.uf_csrf?.attrs ?? ''), `${out.status} ${out.cookies.uf_s?.attrs}`);
        const after = await call('GET', '/api/admin/me', { headers: { Cookie: jar, 'X-CSRF-Token': c.value } });
        check('…a copy of the old cookie stops working at once (session ended)', after.status === 401 || after.status === 403, `${after.status}`);
        const outNone = await call('POST', '/api/admin/auth/logout', {});
        check('sign-out with nothing: still 200 (never fails for the person)', outNone.status === 200);

        // ── Two-step sign-in ends in cookies too ──
        const t0 = app.body?.token as string;
        const setup = await call('POST', '/api/admin/auth/mfa/setup', { body: {}, headers: { Authorization: `Bearer ${t0}` } });
        const secret = setup.body?.data?.secret as string;
        await call('POST', '/api/admin/auth/mfa/setup/confirm', { body: { code: codeAt(secret, currentStep()) }, headers: { Authorization: `Bearer ${t0}` } });
        const pw = await call('POST', '/api/admin/auth/login', { body: { username: B.username, password: B.password }, headers: WEB });
        check('two-step account, website: password step gives a half sign-in, no cookie yet', pw.status === 200 && !!pw.body?.mfaToken && !pw.cookies.uf_s, `${pw.status}`);
        const v = await call('POST', '/api/admin/auth/mfa/verify', { body: { mfaToken: pw.body?.mfaToken, code: codeAt(secret, currentStep() + 1) }, headers: WEB });
        check('…the code step signs in with cookies and no token in the reply', v.status === 200 && !!v.cookies.uf_s?.value && !!v.cookies.uf_csrf?.value && !('token' in (v.body ?? {})), `${v.status} ${v.body?.message}`);
        const vj = `uf_s=${encodeURIComponent(v.cookies.uf_s.value)}; uf_csrf=${encodeURIComponent(v.cookies.uf_csrf.value)}`;
        const st = await call('GET', '/api/admin/auth/mfa/status', { headers: { Cookie: vj, 'X-CSRF-Token': v.cookies.uf_csrf.value } });
        check('…and that session works', st.status === 200, `${st.status}`);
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
