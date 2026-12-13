/**
 * Login lock-out (staff, Partner Hub, operators — one login route): every 5th
 * wrong password in a row pauses the login (15 min, then 30, 60… max 24 h);
 * a right password resets it; staff can unlock; a burst of simultaneous
 * guesses can't get more than 5 passwords checked; unknown usernames get the
 * same answer as wrong passwords.
 *
 *   npm run smoke:login-lockout
 */

import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { eq, inArray, and } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { adminUsers, auditLogs } from '../shared/schema';
import { lockMinutesFor } from '../server/services/login-guard.service';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];
const PASS = 'Right-Pass-123!';

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    const login = async (username: string, password: string) => {
        const t0 = Date.now();
        const r = await fetch(`${base}/api/admin/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
        return { status: r.status, body: await r.json().catch(() => null), ms: Date.now() - t0 };
    };
    const mk = async (tag: string) => {
        const [row] = await db.insert(adminUsers).values({ username: `qa_lk_${tag}_${stamp}`, email: `qa_lk_${tag}_${stamp}@example.test`, password: await bcrypt.hash(PASS, 10), role: 'support', isActive: true } as any).returning();
        adminIds.push(row.id);
        return row;
    };
    const state = async (id: number) => (await db.select({ n: adminUsers.failedLoginCount, until: adminUsers.lockedUntil }).from(adminUsers).where(eq(adminUsers.id, id)))[0];
    try {
        check('lock lengths: 5th → 15 min, 10th → 30, 15th → 60, capped at 24 h; others none', lockMinutesFor(4) === 0 && lockMinutesFor(5) === 15 && lockMinutesFor(6) === 0 && lockMinutesFor(10) === 30 && lockMinutesFor(15) === 60 && lockMinutesFor(100) === 1440);

        // ── a right password resets the count ──
        const r = await mk('reset');
        for (let i = 0; i < 3; i++) await login(r.username, 'wrong');
        const okAfter3 = await login(r.username, PASS);
        check('3 wrong then the right password: signed in, count back to 0', okAfter3.status === 200 && (await state(r.id)).n === 0, `${okAfter3.status} ${(await state(r.id)).n}`);

        // ── the 5th wrong password locks ──
        const a = await mk('lock');
        const wrong = [];
        for (let i = 0; i < 5; i++) wrong.push(await login(a.username, 'wrong'));
        const s5 = await state(a.id);
        const minsLocked = s5.until ? Math.round((new Date(s5.until).getTime() - Date.now()) / 60_000) : 0;
        check('5 wrong passwords: each "Invalid admin credentials", then the login is locked for ~15 minutes', wrong.every(w => w.status === 401 && w.body?.message === 'Invalid admin credentials') && s5.n === 5 && minsLocked >= 14 && minsLocked <= 15, `${wrong.map(w => w.status)} n=${s5.n} mins=${minsLocked}`);
        const blockedRight = await login(a.username, PASS);
        check('…now even the right password is refused, with how long to wait', blockedRight.status === 429 && blockedRight.body?.code === 'LOGIN_LOCKED' && blockedRight.body?.retryAfterMinutes >= 14 && /paused for 1[45] minutes/.test(blockedRight.body?.message ?? ''), JSON.stringify(blockedRight.body));
        check('…and refused attempts while locked don\'t add to the count', (await state(a.id)).n === 5);
        const [audit] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityType, 'admin_user'), eq(auditLogs.entityId, a.id), eq(auditLogs.action, 'login_locked'))).limit(1);
        check('the lock is in the audit log', !!audit && (audit.metadata as any)?.failures === 5, JSON.stringify(audit?.metadata));

        // ── after the lock runs out: the next 5 wrong lock for 30 minutes ──
        await db.update(adminUsers).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(adminUsers.id, a.id));
        for (let i = 0; i < 5; i++) await login(a.username, 'wrong');
        const s10 = await state(a.id);
        const mins10 = s10.until ? Math.round((new Date(s10.until).getTime() - Date.now()) / 60_000) : 0;
        check('after it ran out, 5 more wrong passwords lock for ~30 minutes', s10.n === 10 && mins10 >= 29 && mins10 <= 30, `n=${s10.n} mins=${mins10}`);

        // ── unlock ──
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const T = (await api.login(sa.username, sa.password))!;
        const listed = (await api.get('/api/admin/admins', T)).body?.data?.find((x: any) => x.id === a.id);
        check('the accounts list shows the lock', !!listed?.lockedUntil && listed.failedLoginCount === 10, JSON.stringify(listed && { l: listed.lockedUntil, n: listed.failedLoginCount }));
        const appTok = jwt.sign({ userId: a.id, role: 'user' }, process.env.JWT_SECRET as string, { expiresIn: '5m' });
        check('a customer token cannot unlock', (await api.post(`/api/admin/admins/${a.id}/unlock`, {}, appTok)).status === 403);
        const un = await api.post(`/api/admin/admins/${a.id}/unlock`, {}, T);
        const afterUnlock = await login(a.username, PASS);
        check('staff unlock it; the right password works at once', un.status === 200 && afterUnlock.status === 200 && (await state(a.id)).n === 0, `${un.status} ${afterUnlock.status}`);

        // ── a burst of simultaneous guesses ──
        const b = await mk('burst');
        const burst = await Promise.all(Array.from({ length: 20 }, () => login(b.username, 'wrong')));
        const checked = burst.filter(x => x.status === 401).length, refused = burst.filter(x => x.status === 429).length;
        check('20 guesses at the same moment: at most 5 passwords checked, the rest refused', checked <= 5 && checked + refused === 20 && (await state(b.id)).n === 5, `checked=${checked} refused=${refused} n=${(await state(b.id)).n}`);

        // ── unknown usernames ──
        const unknown = await login(`nobody_${stamp}`, 'wrong');
        const known = await login(r.username, 'wrong');
        check('an unknown username gets the same answer as a wrong password', unknown.status === 401 && unknown.body?.message === known.body?.message);
        check('…and takes about as long (a password check is done either way)', unknown.ms >= known.ms * 0.5, `unknown ${unknown.ms}ms, known ${known.ms}ms`);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    try {
        if (adminIds.length) {
            await db.delete(auditLogs).where(and(eq(auditLogs.entityType, 'admin_user'), inArray(auditLogs.entityId, adminIds)));
            await db.delete(adminUsers).where(inArray(adminUsers.id, adminIds));
        }
    } catch (e: any) { console.log('cleanup:', e.message); }
    process.exit(summary());
});
