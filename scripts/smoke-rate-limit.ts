/**
 * Rate limits count the real visitor (Cloudflare's CF-Connecting-IP) or the
 * signed-in account — not the proxy in front of the server — and each limiter
 * either enforces or only watches (RATE_LIMIT_ENFORCE).
 *
 *   npm run smoke:rate-limit
 */

import jwt from 'jsonwebtoken';
import { bootServer, check, summary, makeSuperAdmin, client, db } from './lib/hub-test-kit';
import { adminUsers } from '../shared/schema';
import { inArray } from 'drizzle-orm';

// This box stands in for a Cloudflare edge, so the header is believed as it is in production
// (directly-connected callers' headers are ignored: smoke:client-ip).
process.env.CLOUDFLARE_EXTRA_RANGES = '127.0.0.1/32,::1/128';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];

async function main() {
    const { base, close } = await bootServer();
    process.env.RATE_LIMIT_DISABLED = '0';            // this suite tests the limits themselves
    delete process.env.RATE_LIMIT_ENFORCE;            // the default: watch, except the login/apply/submit limits
    const api = client(base);
    const SECRET = process.env.JWT_SECRET as string;
    // A distinct test address range per run, so reruns inside a minute don't share counters.
    const net = `10.${Math.floor(Math.random() * 200) + 20}.${Math.floor(Math.random() * 250)}`;
    const hit = async (path: string, headers: Record<string, string> = {}, method = 'GET', body?: any) => {
        const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, remaining: Number(r.headers.get('ratelimit-remaining')), limit: Number((r.headers.get('ratelimit-policy') ?? '').split(';')[0]), body: await r.json().catch(() => null) };
    };
    try {
        const pub = '/api/public/zz-ratelimit-probe';
        // ── the key ──
        const a1 = await hit(pub, { 'CF-Connecting-IP': `${net}.1` });
        const a2 = await hit(pub, { 'CF-Connecting-IP': `${net}.1` });
        const a3 = await hit(pub, { 'CF-Connecting-IP': `${net}.1` });
        check('the same visitor counts down one request at a time', a2.remaining === a1.remaining - 1 && a3.remaining === a2.remaining - 1, `${a1.remaining} ${a2.remaining} ${a3.remaining}`);
        const b1 = await hit(pub, { 'CF-Connecting-IP': `${net}.2` });
        check('another visitor has their own count', b1.remaining === b1.limit - 1, `${b1.remaining}/${b1.limit}`);
        const spoof = await hit(pub, { 'CF-Connecting-IP': `${net}.1`, 'X-Forwarded-For': '203.0.113.99' });
        check('a made-up X-Forwarded-For does not give a fresh count', spoof.remaining === a3.remaining - 1, `${spoof.remaining}`);
        const junk1 = await hit(pub, { 'CF-Connecting-IP': 'not-an-ip' });
        const junk2 = await hit(pub, { 'CF-Connecting-IP': 'also-not-an-ip' });
        check('a malformed CF-Connecting-IP is ignored (counts against the connection instead)', junk2.remaining === junk1.remaining - 1, `${junk1.remaining} ${junk2.remaining}`);

        // ── watch mode (default for public pages) ──
        const w = `${net}.3`;
        let last = { status: 0, remaining: 0, limit: 0, body: null as any };
        for (let i = 0; i < 25; i++) last = await hit(pub, { 'CF-Connecting-IP': w });
        check('watch mode: past the limit (20/min), requests still go through', last.limit === 20 && last.remaining === 0 && last.status !== 429, `${last.status} ${last.remaining}/${last.limit}`);

        // ── enforce ──
        process.env.RATE_LIMIT_ENFORCE = 'public';
        const blocked = await hit(pub, { 'CF-Connecting-IP': w });
        const other = await hit(pub, { 'CF-Connecting-IP': `${net}.4` });
        check('enforced: that visitor is now refused with a clear message, others are not', blocked.status === 429 && /Too many/.test(blocked.body?.message ?? '') && other.status !== 429, `${blocked.status} ${JSON.stringify(blocked.body)} ${other.status}`);
        delete process.env.RATE_LIMIT_ENFORCE;

        // ── signed-in traffic counts per account, not per shared carrier address ──
        const carrier = `${net}.5`;
        const tok = (userId: number) => jwt.sign({ userId, role: 'user' }, SECRET, { expiresIn: '10m' });
        const u1 = Number(`9${Date.now() % 1e6}`), u2 = u1 + 1;
        const x1 = await hit('/api/news/zz-probe', { 'CF-Connecting-IP': carrier, Authorization: `Bearer ${tok(u1)}` });
        const x2 = await hit('/api/news/zz-probe', { 'CF-Connecting-IP': carrier, Authorization: `Bearer ${tok(u1)}` });
        const y1 = await hit('/api/news/zz-probe', { 'CF-Connecting-IP': carrier, Authorization: `Bearer ${tok(u2)}` });
        check('two customers on one carrier address have separate counts', x2.remaining === x1.remaining - 1 && y1.remaining === y1.limit - 1, `${x1.remaining} ${x2.remaining} ${y1.remaining}/${y1.limit}`);
        const forged = jwt.sign({ userId: u2 + 7, role: 'user' }, 'not-the-secret');
        const f1 = await hit('/api/news/zz-probe', { 'CF-Connecting-IP': `${net}.6`, Authorization: `Bearer ${forged}` });
        const f2 = await hit('/api/news/zz-probe', { 'CF-Connecting-IP': `${net}.6`, Authorization: `Bearer ${jwt.sign({ userId: u2 + 8, role: 'user' }, 'not-the-secret')}` });
        check('forged tokens cannot spread requests over made-up accounts (they count per address)', f2.remaining === f1.remaining - 1, `${f1.remaining} ${f2.remaining}`);

        // ── password login: enforced by default, counted once per attempt ──
        const office = `${net}.7`;
        const tries = [];
        // Staff sign-in (adminAuth): 20 FAILED attempts per 15 minutes per connection, each counted once; the 21st is refused.
        // (Different usernames: one account is paused sooner, at 5 wrong, by LoginGuard — smoke:login-lockout.)
        for (let i = 0; i < 21; i++) tries.push(await hit('/api/admin/auth/login', { 'CF-Connecting-IP': office }, 'POST', { username: `nobody_${stamp}_${i}`, password: 'wrong-password' }));
        check('admin login: 20 failed attempts per 15 minutes, each counted once; the 21st is refused', tries.slice(0, 20).every(t => t.status !== 429) && tries[20].status === 429, tries.map(t => t.status).join(' '));
        const elsewhere = await hit('/api/admin/auth/login', { 'CF-Connecting-IP': `${net}.8` }, 'POST', { username: `nobody_${stamp}`, password: 'wrong-password' });
        check('…while staff at another address can still sign in', elsewhere.status !== 429, String(elsewhere.status));

        // ── the report ──
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const T = (await api.login(sa.username, sa.password))!;
        const rep = await api.get('/api/admin/security/rate-limits', T);
        const pubRow = rep.body?.data?.limiters?.find((l: any) => l.name === 'public');
        check('super admin sees the report: public limit in watch mode, and who went over', rep.status === 200 && pubRow?.mode === 'watch' && pubRow.overLimit >= 5 && pubRow.topOver.some((o: any) => o.key.includes(`${net}.3`)), JSON.stringify(pubRow)?.slice(0, 300));
        const authRow = rep.body?.data?.limiters?.find((l: any) => l.name === 'adminAuth');
        check('…and the login limit in enforce mode, with the refusal counted', authRow?.mode === 'enforce' && authRow.blocked >= 1, JSON.stringify(authRow)?.slice(0, 200));
        const appTok = jwt.sign({ userId: 1, role: 'user' }, SECRET, { expiresIn: '5m' });
        check('a customer token cannot read it', (await api.get('/api/admin/security/rate-limits', appTok)).status === 403);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    try { if (adminIds.length) await db.delete(adminUsers).where(inArray(adminUsers.id, adminIds)); } catch (e: any) { console.log('cleanup:', e.message); }
    process.exit(summary());
});
