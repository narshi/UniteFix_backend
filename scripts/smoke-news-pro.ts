/**
 * Paper Pro end to end: the free trial (once per business, from the paper's
 * Hub), prices and limits set by UniteFix, breaking news (daily limit, push to
 * followers who have not muted, opens, reports, takedown), the paper's ads
 * (served one at a time, views once a day, taps and calls), analytics, the
 * trial ending, and the trial reminders.
 *
 *   npx tsx scripts/smoke-news-pro.ts
 */

import jwt from 'jsonwebtoken';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, gstinFor, cleanupPartners, db } from './lib/hub-test-kit';
import { adminUsers, businessPartners, users, notifications, hubAlerts, newsPapers, newsEditions, newsAlerts, newsAds, newsEvents, platformConfig } from '../shared/schema';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerHubService } from '../server/services/partner-hub.service';
import { NewsPro, PRO_KEYS } from '../server/services/news-pro.service';

const stamp = Date.now().toString(36);
const adminIds: number[] = [], bpIds: number[] = [], userIds: number[] = [];
const ist = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAAAASUVORK5CYII=', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const KEYS = Object.values(PRO_KEYS).map(k => k[0]);
let savedConfig: Array<typeof platformConfig.$inferSelect> = [];

const form = (f: Record<string, string>, files: Record<string, [Buffer, string, string]> = {}) => {
    const fd = new FormData();
    for (const [k, [b, type, name]] of Object.entries(files)) fd.append(k, new Blob([b], { type }), name);
    Object.entries(f).forEach(([k, v]) => fd.append(k, v));
    return fd;
};

async function main() {
    delete process.env.RAZORPAY_KEY_ID; delete process.env.RAZORPAY_KEY_SECRET;
    savedConfig = await db.select().from(platformConfig).where(inArray(platformConfig.key, KEYS));
    const { base, close } = await bootServer();
    const api = client(base);
    const SECRET = process.env.JWT_SECRET as string;
    const n = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
    try {
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const st = (await api.login(sa.username, sa.password))!;
        const phone = `7${n()}`;
        const mk = async (name: string, pan: string, ph: string) => {
            const bp = await BusinessPartnerService.create({ legalName: `QA ${name} ${stamp}`, displayName: name, gstin: await gstinFor('29', `${pan}1234K`), contactPhone: ph, contactEmail: `qa_np_${pan}_${stamp}@example.test`, verticalCodes: ['media'], approvedByAdminId: sa.id });
            bpIds.push(bp.id);
            const l = await PartnerHubService.createOwnerLogin(bp.id, {});
            const [r] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, l.username)); if (r) adminIds.push(r.id);
            return { bp, t: (await api.login(l.username, l.temporaryPassword))! };
        };
        const reader = async (name: string) => {
            const [u] = await db.insert(users).values({ phone: `8${n()}`, username: name, role: 'user', isActive: true } as any).returning();
            userIds.push(u.id);
            return { u, t: jwt.sign({ userId: u.id, role: 'user' }, SECRET, { expiresIn: '1h' }) };
        };
        const P = await mk('Karavali Times', 'QAKRV', phone);
        const T = P.t;
        await api.put('/api/hub/news/paper', { name: `Karavali Times ${stamp}`, language: 'kannada', city: 'Udupi', frequency: 'daily' }, T);
        const [paper] = await db.select().from(newsPapers).where(eq(newsPapers.businessPartnerId, P.bp.id));
        await db.update(newsPapers).set({ logoUrl: 'https://example.test/logo.png' }).where(eq(newsPapers.id, paper.id));
        const up = await api.upload('/api/hub/news/editions', form({ editionDate: ist(), headline: 'Monsoon arrives in Udupi', pageCount: '1' }, { file: [PDF, 'application/pdf', 'e.pdf'], preview: [PNG, 'image/png', 'p.png'] }), T);
        check('fixture: an edition is up', up.status === 201 || up.status === 200, JSON.stringify(up.body).slice(0, 200));
        const [ed] = await db.select().from(newsEditions).where(eq(newsEditions.paperId, paper.id));

        // ── Before the paper is live / before Pro ──
        let s = (await api.get('/api/hub/news', T)).body?.data;
        check('before going live: no trial yet, and the reason is said', s.pro?.active === false && /live/.test(s.pro?.trialBlock ?? ''), JSON.stringify(s.pro));
        check('trial cannot start before the paper is live', (await api.post('/api/hub/news/trial', {}, T)).status === 409);
        await api.post('/api/hub/news/submit', {}, T);
        await api.post(`/api/admin/hub/news/papers/${paper.id}/review`, { decision: 'approve' }, st);
        s = (await api.get('/api/hub/news', T)).body?.data;
        check('live: the paper can start its free trial', s.pro?.active === false && s.pro.trialBlock === null);
        let r = await api.post('/api/hub/news/alerts', { headline: 'Bridge closed on NH66 near Udupi' }, T);
        check('breaking news needs Paper Pro', r.status === 402 && r.body?.code === 'NEEDS_PRO');
        const an0 = (await api.get('/api/hub/news/analytics', T)).body?.data;
        check('without Pro, analytics are the three free numbers', an0?.pro === false && an0.basic && an0.totals === undefined);

        // ── UniteFix sets prices, trial length and the alert limit ──
        r = await api.put('/api/admin/hub/news/settings', { trialDays: 30, alertDailyLimit: 2, prices: { '1': 599, '3': 1499, '6': 2699 } }, null);
        check('settings need staff', r.status === 401);
        r = await api.put('/api/admin/hub/news/settings', { alertDailyLimit: 50 }, st);
        check('the alert limit is 0 to 20', r.status === 400);
        r = await api.put('/api/admin/hub/news/settings', { trialDays: 30, alertDailyLimit: 2, prices: { '1': 599, '3': 1499, '6': 2699 } }, st);
        s = (await api.get('/api/hub/news', T)).body?.data;
        check('UniteFix sets the prices: the paper sees ₹599 / ₹1,499 / ₹2,699 + GST', r.status === 200 && s.prices.map((p: any) => p.pricePaise).join() === '59900,149900,269900', JSON.stringify(s.prices));

        // ── The trial ──
        r = await api.post('/api/hub/news/trial', {}, T);
        s = r.body?.data;
        const days = s?.pro?.trialEndsAt ? Math.round((new Date(s.pro.trialEndsAt).getTime() - Date.now()) / 86_400_000) : -1;
        check('the paper starts its 30-day free trial from its Hub', r.status === 200 && s.pro.active && s.pro.source === 'trial' && days === 30 && s.keepsDays === 30, JSON.stringify(s?.pro));
        check('…only once', (await api.post('/api/hub/news/trial', {}, T)).status === 409);
        const P2 = await mk('Karavali Times Weekly', 'QAKRW', phone);
        await api.put('/api/hub/news/paper', { name: `Karavali Weekly ${stamp}`, language: 'kannada', city: 'Udupi', frequency: 'weekly' }, P2.t);
        await db.update(newsPapers).set({ status: 'live' }).where(eq(newsPapers.businessPartnerId, P2.bp.id));
        r = await api.post('/api/hub/news/trial', {}, P2.t);
        check('the same business (same phone) cannot start a second trial under another paper', r.status === 409 && /business/.test(r.body?.message ?? ''), JSON.stringify(r.body));

        // ── Readers ──
        const r1 = await reader('QA Reader One'), r2 = await reader('QA Reader Two'), r3 = await reader('QA Reader Muted');
        await api.post(`/api/news/papers/${paper.id}/follow`, { on: true, source: 'link' }, r1.t);
        await api.post(`/api/news/papers/${paper.id}/follow`, { on: true, source: 'app' }, r2.t);
        await api.post(`/api/news/papers/${paper.id}/follow`, { on: true, source: 'app' }, r3.t);
        r = await api.post(`/api/news/papers/${paper.id}/alerts`, { muted: true }, r3.t);
        check('a reader mutes one paper\'s breaking news', r.status === 200 && r.body.data.alertsMuted === true);
        const outsider = await reader('QA Not Following');
        check('…only a follower can', (await api.post(`/api/news/papers/${paper.id}/alerts`, { muted: true }, outsider.t)).status === 409);

        // ── Breaking news ──
        r = await api.post('/api/hub/news/alerts', { headline: 'Short' }, T);
        check('a headline needs some substance', r.status === 400);
        r = await api.upload('/api/hub/news/alerts', form({ headline: 'Bridge closed on NH66 near Udupi after heavy rain', body: 'Traffic is diverted via Manipal. Our full report is in tomorrow\'s paper.', editionId: String(ed.id) }, { image: [PNG, 'image/png', 'a.png'] }), T);
        const alert1 = r.body?.data;
        check('breaking news goes to the followers who have not muted it', r.status === 201 && alert1.recipients === 2 && !!alert1.imageUrl, JSON.stringify(r.body).slice(0, 300));
        await new Promise(res => setTimeout(res, 400));
        const notes = await db.select({ u: notifications.userId }).from(notifications).where(and(inArray(notifications.userId, [r1.u.id, r2.u.id, r3.u.id]), sql`${notifications.title} like ${'%Breaking%'}`));
        check('…as a notification to each (not to the reader who muted it)', notes.some(x => x.u === r1.u.id) && notes.some(x => x.u === r2.u.id) && !notes.some(x => x.u === r3.u.id), JSON.stringify(notes));
        r = await api.post('/api/hub/news/alerts', { headline: 'Schools closed tomorrow in Udupi district' }, T);
        check('a second alert today (limit 2)', r.status === 201 && r.body.data.left === 0);
        r = await api.post('/api/hub/news/alerts', { headline: 'Third alert of the day goes over the limit' }, T);
        check('…a third is refused: the limit UniteFix set', r.status === 429 && r.body?.code === 'LIMIT');
        r = await api.put(`/api/admin/hub/news/papers/${paper.id}/alert-limit`, { limit: 3 }, st);
        r = await api.post('/api/hub/news/alerts', { headline: 'Third alert of the day, now allowed for this paper' }, T);
        check('staff raise this paper\'s own limit: the third goes', r.status === 201);

        const o1 = await api.get(`/api/news/alerts/${alert1.id}`, r1.t);
        await api.get(`/api/news/alerts/${alert1.id}`, r1.t);
        const [a1] = await db.select().from(newsAlerts).where(eq(newsAlerts.id, alert1.id));
        check('a reader opens the story, with "read the paper" pointing at the edition', o1.status === 200 && o1.body.data.editionId === ed.id && o1.body.data.headline.startsWith('Bridge'));
        check('…opens count once per reader', a1.opens === 1);
        const feed = (await api.get('/api/news/alerts', r1.t)).body?.data;
        const page = (await api.get(`/api/news/papers/${paper.id}`, r3.t)).body?.data;
        check('recent breaking news shows in the reader\'s feed and on the paper\'s page', feed?.length === 3 && page?.alerts?.length === 3 && page.alertsMuted === true);
        r = await api.post(`/api/news/alerts/${alert1.id}/report`, { reason: 'Not true' }, r2.t);
        const again = await api.post(`/api/news/alerts/${alert1.id}/report`, { reason: 'Not true' }, r2.t);
        check('a reader can report a story (once)', r.status === 200 && again.body?.data?.already === true);
        r = await api.post(`/api/admin/hub/news/alerts/${alert1.id}/takedown`, { reason: 'Unverified claim' }, st);
        check('staff take it down; it is gone for readers', r.status === 200 && (await api.get(`/api/news/alerts/${alert1.id}`, r1.t)).status === 410);

        // ── The paper's ads ──
        r = await api.upload('/api/hub/news/ads', form({ title: 'Shri Durga Sweets', linkUrl: 'https://example.test/sweets' }), T);
        check('an ad needs its picture', r.status === 400 && r.body?.code === 'NO_IMAGE');
        r = await api.upload('/api/hub/news/ads', form({ title: 'Shri Durga Sweets', linkUrl: 'http://example.test' }, { image: [PNG, 'image/png', 'ad.png'] }), T);
        check('ad links must be https', r.status === 400 && r.body?.code === 'BAD_LINK');
        r = await api.upload('/api/hub/news/ads', form({ title: 'Shri Durga Sweets — Deepavali offer', advertiser: 'Shri Durga Sweets', linkUrl: 'https://example.test/sweets', phone: '9845012345', startsOn: ist(), endsOn: add(ist(), 6) }, { image: [PNG, 'image/png', 'ad.png'] }), T);
        const ad = r.body?.data;
        check('the paper adds an ad it sold', r.status === 201 && ad?.id);
        const pp = (await api.get(`/api/news/papers/${paper.id}`, r1.t)).body?.data;
        const open = (await api.post(`/api/news/editions/${ed.id}/open`, {}, r1.t)).body?.data;
        check('readers see it on the paper\'s page and with the edition', pp?.ad?.id === ad.id && open?.ad?.id === ad.id, JSON.stringify([pp?.ad, open?.ad]));
        await api.post(`/api/news/ads/${ad.id}/event`, { kind: 'view' }, r1.t);
        await api.post(`/api/news/ads/${ad.id}/event`, { kind: 'view' }, r1.t);
        await api.post(`/api/news/ads/${ad.id}/event`, { kind: 'tap' }, r1.t);
        await api.post(`/api/news/ads/${ad.id}/event`, { kind: 'call' }, r2.t);
        const [adRow] = await db.select().from(newsAds).where(eq(newsAds.id, ad.id));
        check('views count once a day per reader; taps and calls count each', adRow.views === 1 && adRow.taps === 1 && adRow.calls === 1, JSON.stringify([adRow.views, adRow.taps, adRow.calls]));

        // ── Analytics ──
        await api.get(`/api/public/news/e/${ed.publicToken}`);
        await api.get(`/api/public/news/e/${ed.publicToken}`);
        const an = (await api.get('/api/hub/news/analytics?days=30', T)).body?.data;
        check('Pro analytics: readers, followers and where they came from, link opens, alerts, ads', an?.pro === true && an.totals.uniqueReaders === 1 && an.totals.followers === 3 && an.totals.linkOpens === 2 && an.totals.alertsSent === 3 && an.totals.alertsMuted === 1
            && an.sources.some((x: any) => x.source === 'link' && x.followers === 1) && an.daily.length === 30 && an.byHour.length === 24 && an.ads[0]?.taps === 1, JSON.stringify(an?.totals));
        check('…per edition: unique readers and link opens', an.editions.find((e: any) => e.id === ed.id)?.readers === 1 && an.editions.find((e: any) => e.id === ed.id)?.linkViews === 2);

        // ── Reminders and the end of the trial ──
        await db.update(newsPapers).set({ proTrialEndsAt: new Date(Date.now() + 36 * 3_600_000), proTrialReminded: 0 }).where(eq(newsPapers.id, paper.id));
        const sent = await NewsPro.remindTrials();
        const again2 = await NewsPro.remindTrials();
        const rem = await db.select().from(hubAlerts).where(and(eq(hubAlerts.businessPartnerId, P.bp.id), eq(hubAlerts.kind, 'news_plan')));
        check('a reminder before the trial ends, with the paper\'s own numbers, sent once', sent >= 1 && again2 === 0 && rem.some(x => /day/.test(x.title) && /people read/.test(x.body ?? '')), JSON.stringify(rem.map(x => x.title)));
        await db.update(newsPapers).set({ proTrialEndsAt: new Date(Date.now() - 60_000) }).where(eq(newsPapers.id, paper.id));
        s = (await api.get('/api/hub/news', T)).body?.data;
        check('when the trial ends: Pro is off and readers go back to 3 days', s.pro.active === false && s.keepsDays === 3 && /used/.test(s.pro.trialBlock ?? ''));
        check('…breaking news and ads stop, analytics go back to the free numbers', (await api.post('/api/hub/news/alerts', { headline: 'After the trial this cannot be sent' }, T)).status === 402
            && !(await api.get(`/api/news/papers/${paper.id}`, r1.t)).body?.data?.ad && (await api.get('/api/hub/news/analytics', T)).body?.data?.pro === false);
        const plan = await api.post('/api/hub/news/plans', { months: 1 }, T);
        s = (await api.get('/api/hub/news', T)).body?.data;
        check('buying a plan (test mode) switches Pro back on, at UniteFix\'s price', plan.body?.success === true && s.pro.active && s.pro.source === 'paid', JSON.stringify(plan.body).slice(0, 200));
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    try {
        const papers = bpIds.length ? await db.select({ id: newsPapers.id }).from(newsPapers).where(inArray(newsPapers.businessPartnerId, bpIds)) : [];
        if (papers.length) {
            const ids = papers.map(p => p.id);
            const left = await db.select({ k: newsEditions.fileKey }).from(newsEditions).where(inArray(newsEditions.paperId, ids));
            const { NewsStorage } = await import('../server/lib/news-storage');
            for (const l of left) await NewsStorage.remove(l.k);
            await db.delete(newsEvents).where(inArray(newsEvents.paperId, ids));
        }
    } catch (e) { console.error('file cleanup', e); }
    // UniteFix's settings: back as they were.
    await db.delete(platformConfig).where(inArray(platformConfig.key, KEYS)).catch(() => null);
    if (savedConfig.length) await db.insert(platformConfig).values(savedConfig).catch(e => console.error('config restore', e?.message));
    const uids = userIds.join(',') || '0';
    await cleanupPartners(bpIds, adminIds, [
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM news_reads WHERE user_id IN (${uids})`,
        `DELETE FROM news_follows WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
    ]);
    process.exit(summary());
});
