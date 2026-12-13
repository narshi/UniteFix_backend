/**
 * Daily cap on email sign-in codes (per phone number, last 24 hours): 10
 * codes sent or 30 wrong guesses pauses email sign-in for that number, even
 * for the right code, and the owner gets one warning email. Codes older than
 * 24 hours don't count. No real email is sent: the sender is replaced.
 *
 *   npm run smoke:email-code-cap
 */

import { eq, inArray, sql } from 'drizzle-orm';
import { bootServer, check, summary, db } from './lib/hub-test-kit';
import { users, otpVerifications, refreshTokens, authSessions } from '../shared/schema';
import { NotificationService } from '../server/services/notification.service';
import { hashOtp } from '../server/lib/otp-hash';

const stamp = Date.now().toString(36);
const n9 = () => String(6_000_000_000 + Math.floor(Math.random() * 3_999_999_999)).slice(0, 10);
const userIds: number[] = [];
const phones: string[] = [];
const sent: Array<{ to: string; subject: string; html: string }> = [];

async function main() {
    // Record emails instead of sending them.
    (NotificationService as any).sendEmail = async (to: string, subject: string, html: string) => { sent.push({ to, subject, html }); return true; };

    const { base, close } = await bootServer();
    const post = async (path: string, body: any) => {
        const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const mk = async () => {
        const phone10 = n9();
        const phone = `+91${phone10}`;
        phones.push(phone);
        const [u] = await db.insert(users).values({ phone, username: 'QA Email Cap', role: 'user', isActive: true, email: `qa.cap.${stamp}.${userIds.length}@example.test`, phoneVerified: false, emailVerified: true } as any).returning();
        userIds.push(u.id);
        return { u, phone10, phone };
    };
    /** Pretend codes were sent earlier: `ageHours` ago in the database's clock, with this many wrong tries each. */
    // created_at in the database's clock (as its default writes it); expires_at
    // already past, written from the server clock as the app writes it.
    const pastCodes = (phone: string, email: string, count: number, wrongEach: number, ageHours: number) =>
        db.execute(sql`INSERT INTO otp_verifications (phone, email, otp, purpose, attempts, expires_at, created_at)
            SELECT ${phone}, ${email}, ${hashOtp('000000')}, 'fallback_login', ${wrongEach}, ${new Date(Date.now() - 3_600_000).toISOString()}::timestamp, LOCALTIMESTAMP - make_interval(hours => ${ageHours})
              FROM generate_series(1, ${count})`);
    /** The code from the last email sent to this address — what the person would type. */
    const latestCode = (email: string) => {
        const mail = [...sent].reverse().find(s => s.to === email && /Verification Code/.test(s.subject));
        return mail?.html.match(/>(\d{6})</)?.[1] ?? '';
    };

    try {
        // ── normal use is untouched ──
        const a = await mk();
        const req1 = await post('/api/auth/fallback/request-otp', { phone: a.phone10, role: 'user' });
        check('a normal request still sends a code', req1.status === 200 && sent.some(s => s.to === a.u.email && /Verification Code/.test(s.subject)), `${req1.status} ${req1.body?.message}`);
        const again = await post('/api/auth/fallback/request-otp', { phone: a.phone10, role: 'user' });
        check('asking again at once: the 60-second wait, measured right (not hours)', again.status === 429 && again.body?.retryAfterSeconds >= 1 && again.body.retryAfterSeconds <= 60, `${again.status} ${again.body?.retryAfterSeconds}`);
        const good = await post('/api/auth/fallback/verify-otp', { phone: a.phone10, code: latestCode(a.u.email!), role: 'user', mode: 'login' });
        check('…and the right code signs in', good.status === 200 && !!good.body?.accessToken, `${good.status} ${good.body?.message}`);

        // ── 10 codes in a day ──
        const b = await mk();
        await pastCodes(b.phone, b.u.email!, 10, 0, 2);
        const req11 = await post('/api/auth/fallback/request-otp', { phone: b.phone10, role: 'user' });
        check('after 10 codes in 24 hours, the 11th is refused: email sign-in paused', req11.status === 429 && req11.body?.code === 'EMAIL_CODES_PAUSED', `${req11.status} ${req11.body?.code}`);
        const warn = sent.filter(s => s.to === b.u.email && /Someone tried to sign in/.test(s.subject));
        check('…and the owner is warned by email', warn.length === 1 && /paused/.test(warn[0].html));
        await post('/api/auth/fallback/request-otp', { phone: b.phone10, role: 'user' });
        check('…once a day, not on every refused try', sent.filter(s => s.to === b.u.email && /Someone tried/.test(s.subject)).length === 1);

        // ── old codes don't count ──
        const c = await mk();
        await pastCodes(c.phone, c.u.email!, 10, 2, 25);
        const reqOld = await post('/api/auth/fallback/request-otp', { phone: c.phone10, role: 'user' });
        check('codes from more than 24 hours ago don\'t count', reqOld.status === 200, `${reqOld.status} ${reqOld.body?.message}`);

        // ── 30 wrong guesses ──
        const d = await mk();
        await pastCodes(d.phone, d.u.email!, 6, 5, 3); // 30 wrong guesses, 6 codes
        const reqD = await post('/api/auth/fallback/request-otp', { phone: d.phone10, role: 'user' });
        check('after 30 wrong guesses in 24 hours no new code is sent (even under 10 codes)', reqD.status === 429 && reqD.body?.code === 'EMAIL_CODES_PAUSED');
        // A live code they might still hold: even the right one is refused now.
        await db.insert(otpVerifications).values({ phone: d.phone, email: d.u.email!, otp: hashOtp('424242'), purpose: 'fallback_login', expiresAt: new Date(Date.now() + 10 * 60_000) } as any);
        const right = await post('/api/auth/fallback/verify-otp', { phone: d.phone10, code: '424242', role: 'user', mode: 'login' });
        check('…and even the right code is refused until the pause ends', right.status === 429 && right.body?.code === 'EMAIL_CODES_PAUSED' && !right.body?.accessToken);

        // ── the 30th wrong guess warns ──
        const e = await mk();
        await pastCodes(e.phone, e.u.email!, 5, 5, 1); // 25 wrong
        await post('/api/auth/fallback/request-otp', { phone: e.phone10, role: 'user' }); // code 6
        for (let i = 0; i < 5; i++) await post('/api/auth/fallback/verify-otp', { phone: e.phone10, code: '000001', role: 'user', mode: 'login' });
        check('the 30th wrong guess warns the owner', sent.filter(s => s.to === e.u.email && /Someone tried/.test(s.subject)).length === 1);
        const after = await post('/api/auth/fallback/verify-otp', { phone: e.phone10, code: latestCode(e.u.email!), role: 'user', mode: 'login' });
        check('…and the next try is paused', after.status === 429 && after.body?.code === 'EMAIL_CODES_PAUSED');

        check('the pause message points to phone sign-in', /phone number/.test(req11.body?.message ?? ''));
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    try {
        if (phones.length) await db.delete(otpVerifications).where(inArray(otpVerifications.phone, phones));
        if (userIds.length) {
            await db.delete(authSessions).where(inArray(authSessions.userId, userIds));
            await db.delete(refreshTokens).where(inArray(refreshTokens.userId, userIds));
            await db.execute(sql`DELETE FROM customers WHERE user_id IN (${sql.join(userIds.map(id => sql`${id}`), sql`, `)})`).catch(() => {});
            await db.delete(users).where(inArray(users.id, userIds));
        }
    } catch (e: any) { console.log('cleanup:', e.message); }
    process.exit(summary());
});
