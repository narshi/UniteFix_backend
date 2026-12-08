/**
 * Broadband renewal reminders: one a day for the last 5 days of a recharge,
 * from 9 AM IST, to the member the connection belongs to — "5 days left" …
 * "ends tomorrow" … "ends tonight at 11:59 PM". Never twice, however often the
 * job runs; a recharge starts a fresh set. Runs the real job at fixed times;
 * notifications are captured, not sent.
 *
 *   npm run smoke:ftth-reminders
 */

import bcrypt from 'bcrypt';
import { eq, inArray } from 'drizzle-orm';
import { bootServer, check, summary, db } from './lib/hub-test-kit';
import { users, adminUsers, ftthOperators, ftthConnections } from '../shared/schema';
import { NotificationService } from '../server/services/notification.service';
import { sendFtthRenewalReminders, renewalMessage } from '../server/services/ftth-reminders.service';

const stamp = Date.now().toString(36);
const n9 = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
const userIds: number[] = [], adminIds: number[] = [];
let operatorId = 0;
const ist = (s: string) => new Date(`${s}+05:30`);
const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const sent: Array<{ userId: number; title: string; body: string; type: string; data: any }> = [];
(NotificationService as any).notify = (userId: number, title: string, body: string, type: string, data: any) => { sent.push({ userId, title, body, type, data }); };

async function main() {
    // Booting runs the startup migrations (the reminders table) on this database.
    const { close } = await bootServer();
    await close();
    // ── the words ──
    const end = ist('2027-01-06T23:59:59');
    const m5 = renewalMessage(5, end, 'Karavali Fibre', 'KF1001');
    check('5 days left: says how long, till when, and that recharging early loses nothing', m5.title === '5 days left on your broadband plan'
        && /Karavali Fibre connection \(ID KF1001\) is active till Wed, 6 Jan, 11:59 PM/.test(m5.body) && /lose nothing/.test(m5.body), JSON.stringify(m5));
    const m1 = renewalMessage(1, end, 'Karavali Fibre', null);
    check('1 day left: "ends tomorrow"', m1.title === 'Your broadband plan ends tomorrow' && /till tomorrow, Wed, 6 Jan, 11:59 PM/.test(m1.body), JSON.stringify(m1));
    const m0 = renewalMessage(0, end, 'Karavali Fibre', null);
    check('the last day: "ends tonight at 11:59 PM"', m0.title === 'Your broadband plan ends tonight at 11:59 PM' && /last day/.test(m0.body), JSON.stringify(m0));

    // ── the job ──
    const [admin] = await db.insert(adminUsers).values({ username: `qa_fr_${stamp}`, email: `qa_fr_${stamp}@example.test`, password: await bcrypt.hash('x-pass-123', 10), role: 'operator', isActive: true } as any).returning();
    adminIds.push(admin.id);
    const [op] = await db.insert(ftthOperators).values({ adminUserId: admin.id, companyName: 'QA Reminder Fibre', contactEmail: `qa_fr_${stamp}@example.test`, contactPhone: `9${n9()}`, status: 'active' } as any).returning();
    operatorId = op.id;
    const member = async () => {
        const [u] = await db.insert(users).values({ phone: `+919${n9()}`, username: 'QA Reminder', role: 'user', isActive: true, email: `qa.fr.${stamp}.${userIds.length}@example.test` } as any).returning();
        userIds.push(u.id); return u.id;
    };
    const D = istDate(new Date());
    const conn = async (validTill: Date, opts: { user?: boolean; status?: string } = {}) => {
        const userId = opts.user === false ? null : await member();
        const [c] = await db.insert(ftthConnections).values({ operatorId, ispConnectionId: `QAFR-${stamp}-${n9()}`, customerName: 'QA', userId, validTill, status: opts.status ?? 'active' } as any).returning();
        return { id: c.id, userId };
    };
    const c5 = await conn(ist(`${addDays(D, 5)}T23:59:59`));
    const c6 = await conn(ist(`${addDays(D, 6)}T23:59:59`));
    const c1 = await conn(ist(`${addDays(D, 1)}T23:59:59`));
    const c0 = await conn(ist(`${D}T23:59:59`));
    const gone = await conn(ist(`${D}T09:30:00`));                       // ended this morning
    const months = await conn(ist(`${addDays(D, 3)}T16:25:00`));         // a months plan, ends mid-afternoon
    await conn(ist(`${addDays(D, 2)}T23:59:59`), { user: false });       // nobody on the app
    await conn(ist(`${addDays(D, 2)}T23:59:59`), { status: 'suspended' });
    const to = (c: { userId: number | null }) => sent.filter(s => s.userId === c.userId);
    const run = (when: string) => sendFtthRenewalReminders(ist(when), { operatorId });

    sent.length = 0;
    await run(`${D}T08:45:00`);
    check('nothing before 9 AM', sent.length === 0, JSON.stringify(sent));

    sent.length = 0;
    const first = await run(`${D}T10:00:00`);
    check('at 10 AM: one each for 5 days, 3 days, tomorrow and tonight — nothing else', first.sent === 4 && to(c5).length === 1 && to(months).length === 1 && to(c1).length === 1 && to(c0).length === 1
        && to(c6).length === 0 && to(gone).length === 0, JSON.stringify(sent.map(s => [s.userId, s.title])));
    check('…with the right words', to(c5)[0]?.title === '5 days left on your broadband plan' && to(c1)[0]?.title === 'Your broadband plan ends tomorrow' && to(c0)[0]?.title === 'Your broadband plan ends tonight at 11:59 PM');
    check('…a months plan says its own end time', /4:25 PM/.test(to(months)[0]?.body ?? ''), to(months)[0]?.body);
    check('…and each opens that connection\'s recharge', sent.every(s => s.type === 'ftth_renewal_reminder' && typeof s.data?.connectionId === 'number') && to(c5)[0]?.data.connectionId === c5.id);

    sent.length = 0;
    await run(`${D}T10:15:00`);
    await run(`${D}T18:00:00`);
    check('running again the same day (or after a restart) sends nothing twice', sent.length === 0, JSON.stringify(sent.map(s => s.title)));

    sent.length = 0;
    await run(`${addDays(D, 1)}T09:05:00`);
    check('next morning: 4 days left, 5 days left for the next one, and tonight for yesterday\'s "tomorrow"', to(c5)[0]?.title === '4 days left on your broadband plan' && to(c6)[0]?.title === '5 days left on your broadband plan'
        && to(c1)[0]?.title === 'Your broadband plan ends tonight at 11:59 PM' && to(c0).length === 0, JSON.stringify(sent.map(s => [s.userId, s.title])));

    // The member recharges: 30 more days after the current end.
    await db.update(ftthConnections).set({ validTill: ist(`${addDays(D, 35)}T23:59:59`) }).where(eq(ftthConnections.id, c5.id));
    sent.length = 0;
    await run(`${addDays(D, 2)}T09:05:00`);
    check('after a recharge the reminders stop', to(c5).length === 0, JSON.stringify(to(c5)));
    sent.length = 0;
    await run(`${addDays(D, 30)}T09:05:00`);
    check('…and start again 5 days before the new end', to(c5)[0]?.title === '5 days left on your broadband plan', JSON.stringify(to(c5)));
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const { sql } = await import('drizzle-orm');
    const op = operatorId || 0;
    for (const q of [
        `DELETE FROM ftth_renewal_reminders WHERE connection_id IN (SELECT id FROM ftth_connections WHERE operator_id = ${op})`,
        `DELETE FROM ftth_connections WHERE operator_id = ${op}`,
        `DELETE FROM ftth_operators WHERE id = ${op}`,
        `DELETE FROM users WHERE id IN (${userIds.join(',') || '0'})`,
        `DELETE FROM admin_users WHERE id IN (${adminIds.join(',') || '0'})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { console.error('cleanup:', e.message); } }
    process.exit(summary());
});
