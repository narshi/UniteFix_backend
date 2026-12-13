/**
 * Sign-in sessions: every app and website sign-in is recorded (device, app
 * build, place, last active); renewals keep their session; tokens from before
 * sessions get one at renewal; staff and the person can sign a device out and
 * it stops working on the next request; sign-out ends sessions; cleanup.
 *
 *   npm run smoke:sessions
 */

import jwt from 'jsonwebtoken';
import { eq, inArray, and, or } from 'drizzle-orm';
import crypto from 'crypto';
import { bootServer, client, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { users, adminUsers, authSessions, refreshTokens, auditLogs } from '../shared/schema';
import { TokenService } from '../server/services/token.service';
import { SessionService } from '../server/services/session.service';

const stamp = Date.now().toString(36);
const n9 = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
const userIds: number[] = [];
const adminIds: number[] = [];
const APP_HEADERS = { 'x-app-platform': 'android', 'x-app-version-code': '41', 'cf-ipcountry': 'IN', 'cf-ipcity': 'Bengaluru', 'user-agent': 'okhttp/4.12.0' };
const sidOf = (t: string) => (jwt.decode(t) as any)?.sid as number | undefined;

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    const raw = async (method: string, path: string, token?: string | null, body?: any, headers: Record<string, string> = {}) => {
        const r = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const mkUser = async () => {
        const phone = `+919${n9()}`;
        const [u] = await db.insert(users).values({ phone, username: 'QA Sessions', role: 'user', isActive: true, email: `qa.ss.${stamp}.${userIds.length}@example.test` } as any).returning();
        userIds.push(u.id);
        return u;
    };
    const fakeReq = { headers: APP_HEADERS, ip: '203.0.113.9', get: (h: string) => (APP_HEADERS as any)[h.toLowerCase()] } as any;
    const session = async (id: number) => (await db.select().from(authSessions).where(eq(authSessions.id, id)))[0];

    try {
        // ── app sign-in ──
        const u = await mkUser();
        const t1 = await TokenService.generateTokenPair({ userId: u.id, role: 'user' }, undefined, { req: fakeReq });
        const s1 = sidOf(t1.accessToken)!;
        const row1 = s1 ? await session(s1) : undefined;
        check('an app sign-in records a session: Android, build 41, Bengaluru, IN', !!row1 && row1.kind === 'app' && row1.platform === 'android' && row1.appVersion === '41' && row1.city === 'Bengaluru' && row1.country === 'IN' && !row1.endedAt, JSON.stringify(row1 && { p: row1.platform, v: row1.appVersion, c: row1.city }));
        const [rt1] = await db.select().from(refreshTokens).where(eq(refreshTokens.userId, u.id));
        check('…and its refresh token is linked to it', rt1?.sessionId === s1);

        const mine = await api.get('/api/client/sessions', t1.accessToken);
        check('the person sees their sign-ins: this device marked current, no IP address shown', mine.status === 200 && mine.body?.data?.length === 1 && mine.body.data[0].current === true && mine.body.data[0].device === 'Android app (build 41)' && !('ip' in mine.body.data[0]), JSON.stringify(mine.body?.data?.[0]));

        // ── renewal keeps the session ──
        const ren = await raw('POST', '/api/auth/refresh', null, { refreshToken: t1.refreshToken }, { 'x-app-platform': 'android', 'x-app-version-code': '42' });
        check('renewing keeps the same session, and picks up the new app build', ren.status === 200 && sidOf(ren.body?.accessToken) === s1 && (await session(s1)).appVersion === '42', `${ren.status} sid=${sidOf(ren.body?.accessToken ?? '')}`);

        // ── a token from before sessions ──
        const legacy = crypto.randomBytes(64).toString('hex');
        await db.insert(refreshTokens).values({ userId: u.id, tokenHash: crypto.createHash('sha256').update(legacy).digest('hex'), userRole: 'user', expiresAt: new Date(Date.now() + 86_400_000) });
        const lr = await raw('POST', '/api/auth/refresh', null, { refreshToken: legacy }, { 'x-app-platform': 'ios', 'x-app-version-code': '40' });
        const s2 = sidOf(lr.body?.accessToken ?? '');
        check('a sign-in from before sessions gets one at its next renewal (signed in users stay in)', lr.status === 200 && !!s2 && s2 !== s1 && (await session(s2!)).platform === 'ios', `${lr.status} ${s2}`);

        // ── staff ──
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const T = (await api.login(sa.username, sa.password))!;
        const staffSid = sidOf(T);
        check('a website sign-in records a web session too', !!staffSid && (await session(staffSid!)).kind === 'web' && (await session(staffSid!)).adminUserId === sa.id);
        const byPhone = await api.get(`/api/admin/security/sessions?phone=${u.phone!.slice(-10)}`, T);
        check('staff find the account by phone and see both devices, with IP and place', byPhone.status === 200 && byPhone.body?.data?.filter((r: any) => r.active).length === 2 && byPhone.body.data.some((r: any) => r.location === 'Bengaluru, IN' && r.ip), JSON.stringify(byPhone.body?.data?.map((r: any) => r.device)));
        check('a customer token cannot read the staff view', (await api.get(`/api/admin/security/sessions?userId=${u.id}`, ren.body.accessToken)).status === 403);

        const end1 = await api.post(`/api/admin/security/sessions/${s1}/end`, {}, T);
        const after = await raw('GET', '/api/client/sessions', ren.body.accessToken);
        check('staff sign one device out: its token is refused on the very next request', end1.status === 200 && after.status === 403 && after.body?.code === 'SESSION_ENDED', `${end1.status} ${after.status} ${after.body?.code}`);
        const reRefresh = await raw('POST', '/api/auth/refresh', null, { refreshToken: ren.body.refreshToken });
        check('…and it cannot renew (the app signs itself out)', reRefresh.status === 401);
        check('…while the other device carries on', (await raw('GET', '/api/client/sessions', lr.body.accessToken)).status === 200);
        const [aud] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityType, 'user'), eq(auditLogs.entityId, u.id), eq(auditLogs.action, 'session_ended'))).limit(1);
        check('ending it is in the audit log, with who did it', aud?.changedBy === sa.id);

        // ── the person ends a device; can't end someone else's ──
        const t3 = await TokenService.generateTokenPair({ userId: u.id, role: 'user' }, undefined, { req: fakeReq });
        const other = await mkUser();
        const to = await TokenService.generateTokenPair({ userId: other.id, role: 'user' }, undefined, { req: fakeReq });
        check('nobody can end someone else\'s sign-in (reads as not found)', (await api.post(`/api/client/sessions/${sidOf(t3.accessToken)}/end`, {}, to.accessToken)).status === 404);
        const selfEnd = await api.post(`/api/client/sessions/${sidOf(t3.accessToken)}/end`, {}, lr.body.accessToken);
        check('the person signs their other device out', selfEnd.status === 200 && (await session(sidOf(t3.accessToken)!)).endedReason === 'ended_by_user');

        // ── sign-out ──
        const out = await raw('POST', '/api/auth/logout', lr.body.accessToken);
        const live = await db.select().from(authSessions).where(and(eq(authSessions.userId, u.id)));
        check('app sign-out ends the sessions (marked "signed out")', out.status === 200 && live.every(s => !!s.endedAt) && live.some(s => s.endedReason === 'signed_out'));

        // ── website: end everywhere; sign-out ──
        const T2 = (await api.login(sa.username, sa.password))!;
        const ea = await api.post('/api/admin/security/sessions/end-all', { adminUserId: sa.id }, T2);
        const blocked = await raw('GET', '/api/admin/admins', T);
        check('"Sign out everywhere" for a website login: its tokens get 401 at once', ea.status === 200 && ea.body?.ended >= 2 && blocked.status === 401 && blocked.body?.code === 'SESSION_ENDED', `${ea.status} ended=${ea.body?.ended} ${blocked.status}`);
        const T3 = (await api.login(sa.username, sa.password))!;
        check('signing in again works', (await api.get('/api/admin/admins', T3)).status === 200);
        const lo = await raw('POST', '/api/admin/auth/logout', T3);
        check('website sign-out ends that sign-in: the token stops working', lo.status === 200 && (await raw('GET', '/api/admin/admins', T3)).status === 401 && (await session(sidOf(T3)!)).endedReason === 'signed_out');
        check('sign-out with no or a bad token still answers OK', (await raw('POST', '/api/admin/auth/logout', 'garbage')).status === 200);

        // ── tokens from before this change still work ──
        const oldStyleApp = jwt.sign({ userId: other.id, role: 'user' }, process.env.JWT_SECRET as string, { expiresIn: '15m' });
        check('an app token without a session (issued before) still works', (await raw('GET', '/api/client/sessions', oldStyleApp)).status === 200);

        // ── cleanup job ──
        const now = new Date();
        const [stale] = await db.insert(authSessions).values({ userId: other.id, kind: 'app', platform: 'android', createdAt: new Date(now.getTime() - 60 * 86_400_000), lastSeenAt: new Date(now.getTime() - 40 * 86_400_000) }).returning();
        const [old] = await db.insert(authSessions).values({ userId: other.id, kind: 'app', platform: 'android', createdAt: new Date(now.getTime() - 200 * 86_400_000), lastSeenAt: new Date(now.getTime() - 120 * 86_400_000), endedAt: new Date(now.getTime() - 100 * 86_400_000), endedReason: 'signed_out' }).returning();
        await SessionService.cleanup(now);
        const st = await session(stale.id), od = await session(old.id);
        check('daily cleanup: unused for 40 days → closed as expired; ended 100 days ago → removed', st?.endedReason === 'expired' && !od);
        check('…and a live session is left alone', !(await session(sidOf(to.accessToken)!)).endedAt);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    try {
        if (userIds.length) {
            await db.delete(auditLogs).where(and(eq(auditLogs.entityType, 'user'), inArray(auditLogs.entityId, userIds)));
            await db.delete(authSessions).where(inArray(authSessions.userId, userIds));
            await db.delete(refreshTokens).where(inArray(refreshTokens.userId, userIds));
            await db.delete(users).where(inArray(users.id, userIds));
        }
        if (adminIds.length) {
            await db.delete(auditLogs).where(or(and(eq(auditLogs.entityType, 'admin_user'), inArray(auditLogs.entityId, adminIds)), inArray(auditLogs.changedBy, adminIds)));
            await db.delete(authSessions).where(inArray(authSessions.adminUserId, adminIds));
            await db.delete(adminUsers).where(inArray(adminUsers.id, adminIds));
        }
    } catch (e: any) { console.log('cleanup:', e.message); }
    process.exit(summary());
});
