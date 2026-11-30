/**
 * Scheduled editions: a paper uploads tonight for 6 AM tomorrow.
 *  - the time must be at least a minute away and at most 3 days ahead
 *  - until then readers cannot see it (paper page, feed, shared link, reader)
 *    and followers are not notified
 *  - the paper can move the time, publish now, or remove it
 *  - at the time, the minute job puts it live and tells followers, once
 *
 *   npx tsx scripts/smoke-news-schedule.ts
 */

import jwt from 'jsonwebtoken';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, gstinFor, cleanupPartners, db } from './lib/hub-test-kit';
import { adminUsers, users, notifications, newsPapers, newsEditions } from '../shared/schema';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerHubService } from '../server/services/partner-hub.service';
import { NewsService } from '../server/services/news.service';

const stamp = Date.now().toString(36);
const adminIds: number[] = [], bpIds: number[] = [], userIds: number[] = [];
const ist = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAAAASUVORK5CYII=', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const form = (f: Record<string, string>) => {
    const fd = new FormData();
    fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'e.pdf');
    fd.append('preview', new Blob([PNG], { type: 'image/png' }), 'p.png');
    Object.entries(f).forEach(([k, v]) => fd.append(k, v));
    return fd;
};

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    const n = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
    try {
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const st = (await api.login(sa.username, sa.password))!;
        const bp = await BusinessPartnerService.create({ legalName: `QA Morning Post ${stamp}`, displayName: 'Morning Post', gstin: await gstinFor('29', 'QAMRN1234K'), contactPhone: `7${n()}`, contactEmail: `qa_ns_${stamp}@example.test`, verticalCodes: ['media'], approvedByAdminId: sa.id });
        bpIds.push(bp.id);
        const l = await PartnerHubService.createOwnerLogin(bp.id, {});
        const [lr] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, l.username)); if (lr) adminIds.push(lr.id);
        const T = (await api.login(l.username, l.temporaryPassword))!;
        await api.put('/api/hub/news/paper', { name: `Morning Post ${stamp}`, language: 'kannada', city: 'Sirsi', frequency: 'daily' }, T);
        const [paper] = await db.select().from(newsPapers).where(eq(newsPapers.businessPartnerId, bp.id));
        await db.update(newsPapers).set({ logoUrl: 'https://example.test/l.png' }).where(eq(newsPapers.id, paper.id));
        await api.upload('/api/hub/news/editions', form({ editionDate: ist(), title: 'Main edition', pageCount: '1' }), T);
        await api.post('/api/hub/news/submit', {}, T);
        await api.post(`/api/admin/hub/news/papers/${paper.id}/review`, { decision: 'approve' }, st);
        const [u] = await db.insert(users).values({ phone: `8${n()}`, username: 'QA Early Reader', role: 'user', isActive: true } as any).returning(); userIds.push(u.id);
        const R = jwt.sign({ userId: u.id, role: 'user' }, process.env.JWT_SECRET as string, { expiresIn: '1h' });
        await api.post(`/api/news/papers/${paper.id}/follow`, { on: true }, R);

        const tomorrow = add(ist(), 1);
        const at6 = `${tomorrow}T06:00:00+05:30`;
        let r = await api.upload('/api/hub/news/editions', form({ editionDate: tomorrow, title: 'Main edition', headline: 'Tomorrow\'s news, tonight', pageCount: '1', releaseAt: new Date(Date.now() - 3600_000).toISOString() }), T);
        check('a time that has passed is refused', r.status === 400 && r.body?.code === 'PAST_TIME', JSON.stringify(r.body));
        r = await api.upload('/api/hub/news/editions', form({ editionDate: tomorrow, title: 'Main edition', pageCount: '1', releaseAt: new Date(Date.now() + 5 * 86_400_000).toISOString() }), T);
        check('more than 3 days ahead is refused', r.status === 400 && r.body?.code === 'TOO_FAR');
        r = await api.upload('/api/hub/news/editions', form({ editionDate: tomorrow, title: 'Main edition', headline: 'Tomorrow\'s news, tonight', pageCount: '1', releaseAt: at6 }), T);
        const ed = r.body?.data;
        check('uploaded tonight, scheduled for 6:00 AM tomorrow', r.status === 201 && ed?.status === 'scheduled' && new Date(ed.releaseAt).toISOString() === new Date(at6).toISOString() && /Scheduled for/.test(r.body.message), JSON.stringify(r.body).slice(0, 300));

        const page = (await api.get(`/api/news/papers/${paper.id}`, R)).body?.data;
        const feed = (await api.get('/api/news/feed', R)).body?.data ?? [];
        check('until then readers do not see it (paper page, feed)', !page.editions.some((e: any) => e.id === ed.id) && !feed.some((e: any) => e.id === ed.id));
        check('…cannot open it', (await api.post(`/api/news/editions/${ed.id}/open`, {}, R)).status === 410);
        const shared = await api.get(`/api/public/news/e/${ed.publicToken}`);
        check('…and its shared link does not show it yet', shared.status === 404 || shared.body?.data?.available === false, JSON.stringify(shared.body).slice(0, 160));
        await new Promise(res => setTimeout(res, 300));
        const early = await db.select().from(notifications).where(and(eq(notifications.userId, u.id), sql`${notifications.title} like ${`%${tomorrow.slice(8)}%`}`));
        check('…and followers are not told yet', early.length === 0);
        r = await api.upload('/api/hub/news/editions', form({ editionDate: tomorrow, title: 'Main edition', pageCount: '1' }), T);
        check('the same edition cannot be uploaded twice while it waits', r.status === 409 && r.body?.code === 'DUPLICATE');

        const at7 = `${tomorrow}T07:00:00+05:30`;
        r = await api.patch(`/api/hub/news/editions/${ed.id}/schedule`, { releaseAt: at7 }, T);
        check('the paper moves the time to 7 AM', r.status === 200 && new Date(r.body.data.releaseAt).toISOString() === new Date(at7).toISOString());
        check('…the job does nothing before the time', (await NewsService.releaseDue()) === 0);

        // The time comes: the minute job puts it live and tells followers, once.
        await db.update(newsEditions).set({ releaseAt: new Date(Date.now() - 1000) }).where(eq(newsEditions.id, ed.id));
        const released = await NewsService.releaseDue();
        const again = await NewsService.releaseDue();
        const [after] = await db.select().from(newsEditions).where(eq(newsEditions.id, ed.id));
        check('at the time it goes live by itself, once', released === 1 && again === 0 && after.status === 'live' && !!after.publishedAt && !!after.notifiedAt);
        await new Promise(res => setTimeout(res, 400));
        const told = await db.select().from(notifications).where(eq(notifications.userId, u.id));
        check('…followers are told then', told.some(x => /Tomorrow's news, tonight/.test(x.body ?? '') || x.title.includes('Morning Post')), JSON.stringify(told.map(x => x.title)));
        check('…and readers can open it', (await api.post(`/api/news/editions/${ed.id}/open`, {}, R)).status === 200);

        // Publish now and remove a scheduled one.
        r = await api.upload('/api/hub/news/editions', form({ editionDate: tomorrow, title: 'Sirsi edition', pageCount: '1', releaseAt: at6 }), T);
        const e2 = r.body?.data;
        r = await api.post(`/api/hub/news/editions/${e2.id}/release`, {}, T);
        const [e2b] = await db.select().from(newsEditions).where(eq(newsEditions.id, e2.id));
        check('"Publish now" puts a scheduled edition live straight away', r.status === 200 && e2b.status === 'live');
        check('…only a waiting edition can be published now', (await api.post(`/api/hub/news/editions/${e2.id}/release`, {}, T)).status === 409);
        r = await api.upload('/api/hub/news/editions', form({ editionDate: tomorrow, title: 'Karwar edition', pageCount: '1', releaseAt: at6 }), T);
        const e3 = r.body?.data;
        r = await api.del(`/api/hub/news/editions/${e3.id}`, T);
        const [e3b] = await db.select().from(newsEditions).where(eq(newsEditions.id, e3.id));
        check('a scheduled edition can be removed before it goes out', r.status === 200 && e3b.status === 'removed' && (await NewsService.releaseDue()) === 0);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    try {
        const papers = bpIds.length ? await db.select({ id: newsPapers.id }).from(newsPapers).where(inArray(newsPapers.businessPartnerId, bpIds)) : [];
        if (papers.length) {
            const left = await db.select({ k: newsEditions.fileKey }).from(newsEditions).where(inArray(newsEditions.paperId, papers.map(p => p.id)));
            const { NewsStorage } = await import('../server/lib/news-storage');
            for (const l of left) await NewsStorage.remove(l.k);
        }
    } catch (e) { console.error('file cleanup', e); }
    const uids = userIds.join(',') || '0';
    await cleanupPartners(bpIds, adminIds, [
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM news_reads WHERE user_id IN (${uids})`,
        `DELETE FROM news_follows WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
    ]);
    process.exit(summary());
});
