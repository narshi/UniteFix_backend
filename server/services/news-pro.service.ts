/**
 * Paper Pro: what a newspaper gets on top of free publishing.
 *
 *   Breaking news  a short story pushed to the paper's followers (a daily limit
 *                  set by UniteFix; readers can mute one paper's alerts)
 *   Ads            ads the paper sold itself, shown to its readers: on the
 *                  paper's page and with each edition opened (one at a time)
 *   Analytics      readers per edition and day, best hour, followers and where
 *                  they came from, shared-link opens, alert opens, ad results
 *   Archive        30 days of editions instead of 3
 *
 * A paper has Pro while a paid plan runs (news_papers.archive_until) or during
 * its free trial. The trial is started by the paper from its Hub, once per
 * business (the same GSTIN, PAN or phone cannot start a second one), and only
 * once the paper is live. Prices, the trial length and the alert limit are
 * UniteFix's to set (Admin → News).
 */

import { db } from '../db';
import { and, asc, desc, eq, gte, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import { newsPapers, newsEditions, newsFollows, newsReads, newsAlerts, newsAlertReports, newsAds, newsEvents, newsArchivePlans, businessPartners, platformConfig, type NewsPaper } from '@shared/schema';
import { HubError, type HubContext } from './partner-hub.service';
import { configService } from './config.service';
import logger from '../lib/logger';
import { piiOf, piiEquals } from '../lib/pii-fields';

type Ctx = Pick<HubContext, 'businessPartnerId' | 'adminUserId'>;
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const istDayStart = (d = istToday()) => new Date(`${d}T00:00:00+05:30`);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const isDay = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));

export const PRO_KEYS = {
    trialDays: ['BUSINESS_CONFIG.NEWS_PRO_TRIAL_DAYS', 30],
    alertLimit: ['BUSINESS_CONFIG.NEWS_ALERT_DAILY_LIMIT', 3],
    price1: ['BUSINESS_CONFIG.NEWS_ARCHIVE_1M_PAISE', 49900],
    price3: ['BUSINESS_CONFIG.NEWS_ARCHIVE_3M_PAISE', 129900],
    price6: ['BUSINESS_CONFIG.NEWS_ARCHIVE_6M_PAISE', 239900],
} as const;

export type ProState = { active: boolean; source: 'trial' | 'paid' | null; trialEndsAt: Date | null; paidUntil: Date | null; until: Date | null };

export class NewsPro {

    // ── Settings (UniteFix) ─────────────────────────────────────────────

    private static async n(key: readonly [string, number]) {
        const v = Number(await configService.get<number>(key[0], key[1]));
        return Number.isFinite(v) && v >= 0 ? v : key[1];
    }

    static async settings() {
        return {
            trialDays: await this.n(PRO_KEYS.trialDays),
            alertDailyLimit: await this.n(PRO_KEYS.alertLimit),
            prices: { 1: (await this.n(PRO_KEYS.price1)) / 100, 3: (await this.n(PRO_KEYS.price3)) / 100, 6: (await this.n(PRO_KEYS.price6)) / 100 },
        };
    }

    static async saveSettings(adminId: number, input: { trialDays?: number; alertDailyLimit?: number; prices?: Partial<Record<'1' | '3' | '6', number>> }) {
        const put = async (key: string, value: number, description: string) => {
            await db.insert(platformConfig).values({ key, value: String(value), valueType: 'number', category: 'BUSINESS_CONFIG', description, updatedBy: adminId })
                .onConflictDoUpdate({ target: platformConfig.key, set: { value: String(value), updatedBy: adminId } });
            configService.invalidate(key);
        };
        if (input.trialDays !== undefined) {
            if (!(Number.isInteger(input.trialDays) && input.trialDays >= 0 && input.trialDays <= 90)) throw new HubError('The free trial is 0 to 90 days.', 'BAD_VALUE');
            await put(PRO_KEYS.trialDays[0], input.trialDays, 'Paper Pro free trial, days');
        }
        if (input.alertDailyLimit !== undefined) {
            if (!(Number.isInteger(input.alertDailyLimit) && input.alertDailyLimit >= 0 && input.alertDailyLimit <= 20)) throw new HubError('Alerts a day: 0 to 20.', 'BAD_VALUE');
            await put(PRO_KEYS.alertLimit[0], input.alertDailyLimit, 'Breaking-news alerts a paper may send a day');
        }
        for (const m of ['1', '3', '6'] as const) {
            const v = input.prices?.[m];
            if (v === undefined) continue;
            if (!(Number.isFinite(v) && v >= 0 && v <= 100_000)) throw new HubError('A price is ₹0 to ₹1,00,000.', 'BAD_VALUE');
            await put(PRO_KEYS[`price${m}` as 'price1'][0], Math.round(v * 100), `Paper Pro, ${m} month${m === '1' ? '' : 's'}, before GST (paise)`);
        }
        return this.settings();
    }

    static async setPaperAlertLimit(paperId: number, limit: number | null) {
        if (limit != null && !(Number.isInteger(limit) && limit >= 0 && limit <= 20)) throw new HubError('Alerts a day: 0 to 20, or empty for the default.', 'BAD_VALUE');
        const [u] = await db.update(newsPapers).set({ alertDailyLimit: limit, updatedAt: new Date() }).where(eq(newsPapers.id, paperId)).returning();
        if (!u) throw new HubError('Not found', 'NOT_FOUND', 404);
        return u;
    }

    // ── Entitlement ─────────────────────────────────────────────────────

    static state(p: Pick<NewsPaper, 'archiveUntil' | 'proTrialEndsAt'>): ProState {
        const now = Date.now();
        const paid = p.archiveUntil && p.archiveUntil.getTime() > now ? p.archiveUntil : null;
        const trial = p.proTrialEndsAt && p.proTrialEndsAt.getTime() > now ? p.proTrialEndsAt : null;
        const until = paid && trial ? (paid > trial ? paid : trial) : paid ?? trial;
        return { active: !!until, source: paid ? 'paid' : trial ? 'trial' : null, trialEndsAt: p.proTrialEndsAt ?? null, paidUntil: p.archiveUntil ?? null, until };
    }

    static async requirePro(p: NewsPaper, what: string) {
        if (!this.state(p).active) throw new HubError(`${what} is part of Paper Pro. Start your free trial or choose a plan.`, 'NEEDS_PRO', 402);
    }

    /** Why this paper cannot start a trial (null = it can). */
    static async trialBlock(p: NewsPaper): Promise<string | null> {
        if (p.proTrialStartedAt) return 'Your free trial has been used.';
        if (p.status !== 'live') return 'The free trial starts once UniteFix has put your paper live.';
        const [paid] = await db.select({ id: newsArchivePlans.id }).from(newsArchivePlans).where(and(eq(newsArchivePlans.paperId, p.id), eq(newsArchivePlans.status, 'paid'))).limit(1);
        if (paid) return 'Your paper already has had a paid plan.';
        const [me] = await db.select({ gstin: businessPartners.gstin, pan: businessPartners.pan, panEnc: businessPartners.panEnc, phone: businessPartners.contactPhone }).from(businessPartners).where(eq(businessPartners.id, p.businessPartnerId)).limit(1);
        const same = [me?.gstin ? eq(businessPartners.gstin, me.gstin) : null, piiOf(me, 'pan') ? piiEquals(businessPartners.pan, businessPartners.panHash, piiOf(me, 'pan')!) : null, me?.phone ? eq(businessPartners.contactPhone, me.phone) : null].filter(Boolean) as any[];
        if (same.length) {
            const [other] = await db.select({ id: newsPapers.id }).from(newsPapers).innerJoin(businessPartners, eq(businessPartners.id, newsPapers.businessPartnerId))
                .where(and(ne(newsPapers.id, p.id), isNotNull(newsPapers.proTrialStartedAt), or(...same))).limit(1);
            if (other) return 'A free trial has already been used by this business.';
        }
        return null;
    }

    static async startTrial(ctx: Ctx) {
        const { NewsService } = await import('./news.service');
        const p = await NewsService.requirePaper(ctx.businessPartnerId);
        const block = await this.trialBlock(p);
        if (block) throw new HubError(block, 'NO_TRIAL', 409);
        const days = await this.n(PRO_KEYS.trialDays);
        if (!(days > 0)) throw new HubError('There is no free trial right now. Choose a plan instead.', 'NO_TRIAL', 409);
        const now = new Date(), ends = new Date(now.getTime() + days * 86_400_000);
        const [u] = await db.update(newsPapers).set({ proTrialStartedAt: now, proTrialEndsAt: ends, proTrialReminded: 0, updatedAt: now })
            .where(and(eq(newsPapers.id, p.id), sql`${newsPapers.proTrialStartedAt} is null`)).returning();
        if (!u) throw new HubError('Your free trial has been used.', 'NO_TRIAL', 409);
        logger.info(`[NEWS] Paper Pro trial started for paper #${p.id} until ${ends.toISOString()}`);
        return { paper: u, days, endsAt: ends };
    }

    /** Trial reminders: 7 days, 2 days and on the last day, with the paper's own numbers. */
    static async remindTrials() {
        const now = Date.now();
        const rows = await db.select().from(newsPapers).where(and(isNotNull(newsPapers.proTrialEndsAt), gte(newsPapers.proTrialEndsAt, new Date(now - 86_400_000))));
        let sent = 0;
        for (const p of rows) {
            if (this.state(p).source === 'paid') continue;
            const left = Math.ceil((p.proTrialEndsAt!.getTime() - now) / 86_400_000);
            const mark = left <= 0 ? 3 : left <= 2 ? 2 : left <= 7 ? 1 : 0;
            if (!mark || p.proTrialReminded >= mark) continue;
            const [u] = await db.update(newsPapers).set({ proTrialReminded: mark }).where(and(eq(newsPapers.id, p.id), sql`${newsPapers.proTrialReminded} < ${mark}`)).returning({ id: newsPapers.id });
            if (!u) continue;
            const [r] = await db.select({ n: sql<number>`count(distinct ${newsReads.userId})::int` }).from(newsReads).innerJoin(newsEditions, eq(newsEditions.id, newsReads.editionId))
                .where(and(eq(newsEditions.paperId, p.id), gte(newsReads.createdAt, p.proTrialStartedAt ?? new Date(now - 30 * 86_400_000))));
            const readers = r?.n ?? 0;
            const { HubAlerts } = await import('./hub-alerts.service');
            await HubAlerts.send(p.businessPartnerId, 'news_plan', {
                title: mark === 3 ? 'Your Paper Pro trial has ended' : `Paper Pro trial: ${left} day${left === 1 ? '' : 's'} left`,
                body: `${readers.toLocaleString('en-IN')} people read ${p.name} during your trial. ${mark === 3 ? 'Breaking news, ads and full analytics are paused; choose a plan to switch them back on.' : 'Choose a plan to keep breaking news, ads, analytics and 30 days of editions.'}`,
                link: '/partner/news/plan', refType: 'news_paper', refId: p.id,
            });
            sent++;
        }
        return sent;
    }

    // ── Breaking news ───────────────────────────────────────────────────

    static async alertLimit(p: NewsPaper) {
        return p.alertDailyLimit ?? await this.n(PRO_KEYS.alertLimit);
    }

    static async alertsToday(paperId: number) {
        const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(newsAlerts).where(and(eq(newsAlerts.paperId, paperId), gte(newsAlerts.createdAt, istDayStart())));
        return r?.n ?? 0;
    }

    static async postAlert(ctx: Ctx, input: { headline: string; body?: string | null; imageUrl?: string | null; editionId?: number | null }) {
        const { NewsService } = await import('./news.service');
        const p = await NewsService.requirePaper(ctx.businessPartnerId);
        if (p.status !== 'live') throw new HubError('Breaking news goes out once your paper is live.', 'NOT_LIVE', 409);
        await this.requirePro(p, 'Breaking news');
        const headline = input.headline?.trim();
        if (!headline || headline.length < 8) throw new HubError('Write the headline (at least 8 characters).', 'NO_HEADLINE');
        if (headline.length > 120) throw new HubError('Keep the headline to 120 characters: it is the notification.', 'TOO_LONG');
        const body = input.body?.trim() || null;
        if (body && body.length > 1200) throw new HubError('Keep the story to 1,200 characters; the full report is in your paper.', 'TOO_LONG');
        let editionId: number | null = null;
        if (input.editionId) {
            const [e] = await db.select({ id: newsEditions.id }).from(newsEditions).where(and(eq(newsEditions.id, input.editionId), eq(newsEditions.paperId, p.id), eq(newsEditions.status, 'live'))).limit(1);
            if (!e) throw new HubError('That edition is not available.', 'BAD_EDITION');
            editionId = e.id;
        }
        const limit = await this.alertLimit(p);
        // One at a time per paper, so two quick taps cannot both pass the limit.
        const row = await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(4244, ${p.id})`);
            const [c] = await tx.select({ n: sql<number>`count(*)::int` }).from(newsAlerts).where(and(eq(newsAlerts.paperId, p.id), gte(newsAlerts.createdAt, istDayStart())));
            if ((c?.n ?? 0) >= limit) throw new HubError(limit === 0 ? 'Breaking news is switched off for your paper. Contact UniteFix.' : `You have sent today's ${limit} breaking-news alert${limit === 1 ? '' : 's'}. More tomorrow.`, 'LIMIT', 429);
            const [a] = await tx.insert(newsAlerts).values({ paperId: p.id, headline, body, imageUrl: input.imageUrl ?? null, editionId, createdBy: ctx.adminUserId }).returning();
            return a;
        });
        const followers = await db.select({ u: newsFollows.userId }).from(newsFollows).where(and(eq(newsFollows.paperId, p.id), eq(newsFollows.alertsMuted, false)));
        if (followers.length) {
            await db.update(newsAlerts).set({ recipients: followers.length }).where(eq(newsAlerts.id, row.id));
            const { NotificationService } = await import('./notification.service');
            void NotificationService.sendToUsers(followers.map(f => f.u), `${p.name} · Breaking`, headline, 'news_alert', { screen: 'NewsAlert', alertId: row.id }).catch(e => logger.warn(`[NEWS] alert push failed: ${e?.message}`));
        }
        return { ...row, recipients: followers.length, left: Math.max(0, limit - (await this.alertsToday(p.id))) };
    }

    static async hubAlerts(bpId: number) {
        const { NewsService } = await import('./news.service');
        const p = await NewsService.paperOf(bpId);
        if (!p) return [];
        return db.select().from(newsAlerts).where(eq(newsAlerts.paperId, p.id)).orderBy(desc(newsAlerts.createdAt)).limit(100);
    }

    static async removeAlert(ctx: Ctx, id: number) {
        const { NewsService } = await import('./news.service');
        const p = await NewsService.requirePaper(ctx.businessPartnerId);
        const [u] = await db.update(newsAlerts).set({ status: 'removed', removedReason: 'Removed by the paper' }).where(and(eq(newsAlerts.id, id), eq(newsAlerts.paperId, p.id), eq(newsAlerts.status, 'live'))).returning();
        if (!u) throw new HubError('Not found', 'NOT_FOUND', 404);
        return u;
    }

    private static alertView(a: typeof newsAlerts.$inferSelect, p: Pick<NewsPaper, 'id' | 'name' | 'logoUrl'>) {
        return { id: a.id, paperId: p.id, paper: p.name, logoUrl: p.logoUrl, headline: a.headline, body: a.body, imageUrl: a.imageUrl, editionId: a.editionId, at: a.createdAt };
    }

    /** One alert for a reader: counts the open (once per reader) and offers today's paper. */
    static async openAlert(userId: number, id: number) {
        const [r] = await db.select({ a: newsAlerts, p: newsPapers }).from(newsAlerts).innerJoin(newsPapers, eq(newsPapers.id, newsAlerts.paperId))
            .where(and(eq(newsAlerts.id, id), eq(newsPapers.status, 'live'))).limit(1);
        if (!r || r.a.status !== 'live') throw new HubError('This story is no longer available.', 'GONE', 410);
        const [seen] = await db.select({ id: newsEvents.id }).from(newsEvents).where(and(eq(newsEvents.alertId, id), eq(newsEvents.kind, 'alert_open'), eq(newsEvents.userId, userId))).limit(1);
        if (!seen) {
            await db.insert(newsEvents).values({ paperId: r.p.id, kind: 'alert_open', alertId: id, userId });
            await db.update(newsAlerts).set({ opens: sql`${newsAlerts.opens} + 1` }).where(eq(newsAlerts.id, id));
        }
        const { NewsService } = await import('./news.service');
        const [latest] = await db.select().from(newsEditions).where(and(eq(newsEditions.paperId, r.p.id), eq(newsEditions.status, 'live'), gte(newsEditions.editionDate, NewsService.windowStart(r.p))))
            .orderBy(desc(newsEditions.editionDate), desc(newsEditions.publishedAt)).limit(1);
        const editionId = r.a.editionId ?? latest?.id ?? null;
        const [f] = await db.select({ m: newsFollows.alertsMuted }).from(newsFollows).where(and(eq(newsFollows.userId, userId), eq(newsFollows.paperId, r.p.id))).limit(1);
        return { ...this.alertView(r.a, r.p), editionId, edition: latest ? { id: latest.id, editionDate: latest.editionDate, title: latest.title } : null, following: !!f, alertsMuted: f?.m ?? false, ad: await this.pickAd(r.p) };
    }

    /** The latest live alerts of one paper (its page) or of the papers a reader follows (last 2 days). */
    static async recentAlerts(opts: { paperId?: number; userId?: number }) {
        const since = new Date(Date.now() - 2 * 86_400_000);
        if (opts.paperId) {
            const rows = await db.select({ a: newsAlerts, p: newsPapers }).from(newsAlerts).innerJoin(newsPapers, eq(newsPapers.id, newsAlerts.paperId))
                .where(and(eq(newsAlerts.paperId, opts.paperId), eq(newsAlerts.status, 'live'), gte(newsAlerts.createdAt, since))).orderBy(desc(newsAlerts.createdAt)).limit(10);
            return rows.map(r => this.alertView(r.a, r.p));
        }
        if (!opts.userId) return [];
        const rows = await db.select({ a: newsAlerts, p: newsPapers }).from(newsAlerts).innerJoin(newsPapers, eq(newsPapers.id, newsAlerts.paperId))
            .innerJoin(newsFollows, and(eq(newsFollows.paperId, newsAlerts.paperId), eq(newsFollows.userId, opts.userId)))
            .where(and(eq(newsAlerts.status, 'live'), eq(newsPapers.status, 'live'), gte(newsAlerts.createdAt, since))).orderBy(desc(newsAlerts.createdAt)).limit(20);
        return rows.map(r => this.alertView(r.a, r.p));
    }

    static async reportAlert(userId: number, id: number, reason?: string | null) {
        const [a] = await db.select({ a: newsAlerts, p: newsPapers }).from(newsAlerts).innerJoin(newsPapers, eq(newsPapers.id, newsAlerts.paperId)).where(eq(newsAlerts.id, id)).limit(1);
        if (!a || a.a.status !== 'live') throw new HubError('This story is no longer available.', 'GONE', 410);
        const [first] = await db.insert(newsAlertReports).values({ alertId: id, userId, reason: reason?.trim().slice(0, 300) || null }).onConflictDoNothing().returning();
        if (!first) return { reported: true, already: true };
        const [u] = await db.update(newsAlerts).set({ reports: sql`${newsAlerts.reports} + 1` }).where(eq(newsAlerts.id, id)).returning({ reports: newsAlerts.reports });
        if (u && (u.reports === 1 || u.reports % 5 === 0)) {
            const { NotificationService } = await import('./notification.service');
            void NotificationService.sendToAdmins('Breaking news reported', `"${a.a.headline}" from ${a.p.name} — ${u.reports} report(s)${reason ? `: ${reason}` : ''}. Review it in Admin → News.`, { type: 'news_alert_report', alertId: id }).catch(() => null);
        }
        return { reported: true, already: false };
    }

    static async setMuted(userId: number, paperId: number, muted: boolean) {
        const [u] = await db.update(newsFollows).set({ alertsMuted: muted }).where(and(eq(newsFollows.userId, userId), eq(newsFollows.paperId, paperId))).returning();
        if (!u) throw new HubError('Follow the paper first.', 'NOT_FOLLOWING', 409);
        return { alertsMuted: u.alertsMuted };
    }

    // ── The paper's ads ─────────────────────────────────────────────────

    static async saveAd(ctx: Ctx, id: number | null, input: { title?: string; advertiser?: string | null; imageUrl?: string | null; linkUrl?: string | null; phone?: string | null; whatsapp?: string | null; startsOn?: string; endsOn?: string; status?: 'active' | 'paused' }) {
        const { NewsService } = await import('./news.service');
        const p = await NewsService.requirePaper(ctx.businessPartnerId);
        await this.requirePro(p, 'Ads');
        const cur = id ? (await db.select().from(newsAds).where(and(eq(newsAds.id, id), eq(newsAds.paperId, p.id))).limit(1))[0] : null;
        if (id && (!cur || cur.status === 'removed')) throw new HubError('Ad not found', 'NOT_FOUND', 404);
        const v: Record<string, unknown> = {};
        if (input.title !== undefined) { const t = input.title.trim(); if (t.length < 3 || t.length > 60) throw new HubError('A title of 3 to 60 characters (readers see it under the ad).', 'BAD_TITLE'); v.title = t; }
        if (input.advertiser !== undefined) v.advertiser = input.advertiser?.trim().slice(0, 80) || null;
        if (input.imageUrl !== undefined && input.imageUrl) v.imageUrl = input.imageUrl;
        if (input.linkUrl !== undefined) {
            const l = input.linkUrl?.trim() || null;
            if (l && !/^https:\/\/[^\s]+\.[^\s]+$/i.test(l)) throw new HubError('The link must be a web address starting https://', 'BAD_LINK');
            v.linkUrl = l;
        }
        for (const k of ['phone', 'whatsapp'] as const) if (input[k] !== undefined) {
            const n = String(input[k] ?? '').replace(/\D/g, '').slice(-10);
            if (input[k] && !/^[6-9]\d{9}$/.test(n)) throw new HubError(`The ${k === 'phone' ? 'phone' : 'WhatsApp'} number is 10 digits.`, 'BAD_PHONE');
            v[k] = input[k] ? n : null;
        }
        const startsOn = input.startsOn ?? cur?.startsOn ?? istToday(), endsOn = input.endsOn ?? cur?.endsOn ?? addDays(istToday(), 6);
        if (!isDay(startsOn) || !isDay(endsOn)) throw new HubError('Choose the dates the ad runs.', 'BAD_DATE');
        if (endsOn < startsOn) throw new HubError('The ad ends after it starts.', 'BAD_DATE');
        if (endsOn > addDays(startsOn, 90)) throw new HubError('An ad runs for at most 90 days; add it again to run longer.', 'BAD_DATE');
        if (!cur && endsOn < istToday()) throw new HubError('The ad would already be over.', 'BAD_DATE');
        v.startsOn = startsOn; v.endsOn = endsOn;
        if (input.status) v.status = input.status;
        if (cur) {
            const [u] = await db.update(newsAds).set({ ...v, updatedAt: new Date() }).where(eq(newsAds.id, cur.id)).returning();
            return u;
        }
        if (!v.title) throw new HubError('A title of 3 to 60 characters (readers see it under the ad).', 'BAD_TITLE');
        if (!v.imageUrl) throw new HubError('Upload the ad picture.', 'NO_IMAGE');
        if (!v.linkUrl && !v.phone && !v.whatsapp) throw new HubError('Give readers a way to respond: a link, a phone number or WhatsApp.', 'NO_ACTION');
        const [row] = await db.insert(newsAds).values({ ...(v as any), paperId: p.id, createdBy: ctx.adminUserId }).returning();
        return row;
    }

    static async removeAd(ctx: Ctx, id: number) {
        const { NewsService } = await import('./news.service');
        const p = await NewsService.requirePaper(ctx.businessPartnerId);
        const [u] = await db.update(newsAds).set({ status: 'removed', removedReason: 'Removed by the paper', updatedAt: new Date() }).where(and(eq(newsAds.id, id), eq(newsAds.paperId, p.id), ne(newsAds.status, 'removed'))).returning();
        if (!u) throw new HubError('Not found', 'NOT_FOUND', 404);
        return u;
    }

    static async hubAds(bpId: number) {
        const { NewsService } = await import('./news.service');
        const p = await NewsService.paperOf(bpId);
        if (!p) return [];
        return db.select().from(newsAds).where(and(eq(newsAds.paperId, p.id), ne(newsAds.status, 'removed'))).orderBy(desc(newsAds.createdAt));
    }

    /** One ad running today for a paper with Pro (chosen at random among them), or null. */
    static async pickAd(p: Pick<NewsPaper, 'id' | 'archiveUntil' | 'proTrialEndsAt'>) {
        if (!this.state(p).active) return null;
        const today = istToday();
        const ads = await db.select().from(newsAds).where(and(eq(newsAds.paperId, p.id), eq(newsAds.status, 'active'), sql`${newsAds.startsOn} <= ${today}`, sql`${newsAds.endsOn} >= ${today}`));
        if (!ads.length) return null;
        const a = ads[Math.floor(Math.random() * ads.length)];
        return { id: a.id, title: a.title, advertiser: a.advertiser, imageUrl: a.imageUrl, linkUrl: a.linkUrl, phone: a.phone, whatsapp: a.whatsapp };
    }

    /** A reader saw, tapped or called an ad. A view counts once per reader per day. */
    static async adEvent(userId: number | null, adId: number, kind: 'view' | 'tap' | 'call') {
        const [a] = await db.select({ id: newsAds.id, paperId: newsAds.paperId, status: newsAds.status }).from(newsAds).where(eq(newsAds.id, adId)).limit(1);
        if (!a || a.status === 'removed') throw new HubError('Not found', 'NOT_FOUND', 404);
        if (kind === 'view' && userId) {
            const [seen] = await db.select({ id: newsEvents.id }).from(newsEvents).where(and(eq(newsEvents.adId, adId), eq(newsEvents.kind, 'ad_view'), eq(newsEvents.userId, userId), gte(newsEvents.createdAt, istDayStart()))).limit(1);
            if (seen) return { counted: false };
        }
        await db.insert(newsEvents).values({ paperId: a.paperId, kind: `ad_${kind}`, adId, userId });
        const col = kind === 'view' ? newsAds.views : kind === 'tap' ? newsAds.taps : newsAds.calls;
        await db.update(newsAds).set({ [kind === 'view' ? 'views' : kind === 'tap' ? 'taps' : 'calls']: sql`${col} + 1` } as any).where(eq(newsAds.id, adId));
        return { counted: true };
    }

    // ── Analytics ───────────────────────────────────────────────────────

    static async analytics(bpId: number, days = 30) {
        const { NewsService } = await import('./news.service');
        const p = await NewsService.requirePaper(bpId);
        const pro = this.state(p);
        const basic = await NewsService.stats(p.id);
        if (!pro.active) return { pro: false, basic };
        days = Math.min(90, Math.max(7, Math.round(days)));
        const from = istDayStart(addDays(istToday(), -(days - 1)));
        const istDate = (col: any) => sql<string>`to_char((${col} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')`;
        const readRows = await db.select({ d: istDate(newsReads.createdAt), n: sql<number>`count(distinct ${newsReads.userId})::int` })
            .from(newsReads).innerJoin(newsEditions, eq(newsEditions.id, newsReads.editionId))
            .where(and(eq(newsEditions.paperId, p.id), gte(newsReads.createdAt, from))).groupBy(sql`1`);
        const [uniq] = await db.select({ n: sql<number>`count(distinct ${newsReads.userId})::int` }).from(newsReads).innerJoin(newsEditions, eq(newsEditions.id, newsReads.editionId))
            .where(and(eq(newsEditions.paperId, p.id), gte(newsReads.createdAt, from)));
        const hours = await db.select({ h: sql<number>`extract(hour from (${newsReads.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::int`, n: sql<number>`count(*)::int` })
            .from(newsReads).innerJoin(newsEditions, eq(newsEditions.id, newsReads.editionId)).where(and(eq(newsEditions.paperId, p.id), gte(newsReads.createdAt, from))).groupBy(sql`1`);
        const followRows = await db.select({ d: istDate(newsFollows.createdAt), n: sql<number>`count(*)::int` }).from(newsFollows)
            .where(and(eq(newsFollows.paperId, p.id), gte(newsFollows.createdAt, from))).groupBy(sql`1`);
        const sources = await db.select({ s: sql<string>`coalesce(${newsFollows.source}, 'app')`, n: sql<number>`count(*)::int` }).from(newsFollows).where(eq(newsFollows.paperId, p.id)).groupBy(sql`1`);
        const [muted] = await db.select({ n: sql<number>`count(*)::int` }).from(newsFollows).where(and(eq(newsFollows.paperId, p.id), eq(newsFollows.alertsMuted, true)));
        const linkRows = await db.select({ d: istDate(newsEvents.createdAt), n: sql<number>`count(*)::int` }).from(newsEvents)
            .where(and(eq(newsEvents.paperId, p.id), eq(newsEvents.kind, 'link_view'), gte(newsEvents.createdAt, from))).groupBy(sql`1`);
        const [linkFollows] = await db.select({ n: sql<number>`count(*)::int` }).from(newsFollows).where(and(eq(newsFollows.paperId, p.id), eq(newsFollows.source, 'link'), gte(newsFollows.createdAt, from)));
        const editions = await db.select({ id: newsEditions.id, editionDate: newsEditions.editionDate, title: newsEditions.title, linkViews: newsEditions.linkViews,
            readers: sql<number>`(select count(*) from news_reads r where r.edition_id = ${newsEditions.id})::int` })
            .from(newsEditions).where(and(eq(newsEditions.paperId, p.id), gte(newsEditions.editionDate, addDays(istToday(), -(days - 1))))).orderBy(desc(newsEditions.editionDate)).limit(31);
        const alerts = await db.select({ id: newsAlerts.id, headline: newsAlerts.headline, at: newsAlerts.createdAt, recipients: newsAlerts.recipients, opens: newsAlerts.opens, status: newsAlerts.status })
            .from(newsAlerts).where(and(eq(newsAlerts.paperId, p.id), gte(newsAlerts.createdAt, from))).orderBy(desc(newsAlerts.createdAt)).limit(50);
        const ads = await db.select({ id: newsAds.id, title: newsAds.title, advertiser: newsAds.advertiser, startsOn: newsAds.startsOn, endsOn: newsAds.endsOn, status: newsAds.status, views: newsAds.views, taps: newsAds.taps, calls: newsAds.calls })
            .from(newsAds).where(and(eq(newsAds.paperId, p.id), ne(newsAds.status, 'removed'))).orderBy(desc(newsAds.createdAt)).limit(50);

        const dayList = Array.from({ length: days }, (_, i) => addDays(istToday(), -(days - 1) + i));
        const m = (rows: { d: string; n: number }[]) => new Map(rows.map(r => [r.d, r.n]));
        const rm = m(readRows), fm = m(followRows), lm = m(linkRows);
        const byHour = Array.from({ length: 24 }, (_, h) => hours.find(x => x.h === h)?.n ?? 0);
        const best = byHour.indexOf(Math.max(...byHour));
        const totalLinks = linkRows.reduce((a, r) => a + r.n, 0);
        return {
            pro: true, days, basic,
            totals: {
                uniqueReaders: uniq?.n ?? 0, followers: basic.followers, newFollowers: followRows.reduce((a, r) => a + r.n, 0), alertsMuted: muted?.n ?? 0,
                linkOpens: totalLinks, followsFromLinks: linkFollows?.n ?? 0, linkToFollow: totalLinks ? Math.round((linkFollows?.n ?? 0) * 1000 / totalLinks) / 10 : null,
                alertsSent: alerts.length, alertOpenRate: alerts.reduce((a, x) => a + x.recipients, 0) ? Math.round(alerts.reduce((a, x) => a + x.opens, 0) * 1000 / alerts.reduce((a, x) => a + x.recipients, 0)) / 10 : null,
                bestHour: Math.max(...byHour) > 0 ? best : null,
            },
            daily: dayList.map(d => ({ day: d, readers: rm.get(d) ?? 0, newFollowers: fm.get(d) ?? 0, linkOpens: lm.get(d) ?? 0 })),
            byHour, sources: sources.map(s => ({ source: s.s, followers: s.n })),
            editions, alerts, ads,
        };
    }

    // ── Staff ───────────────────────────────────────────────────────────

    static async adminAlerts() {
        return db.select({ a: newsAlerts, paper: newsPapers.name }).from(newsAlerts).innerJoin(newsPapers, eq(newsPapers.id, newsAlerts.paperId)).orderBy(desc(newsAlerts.reports), desc(newsAlerts.createdAt)).limit(200);
    }
    static async adminAds() {
        return db.select({ a: newsAds, paper: newsPapers.name }).from(newsAds).innerJoin(newsPapers, eq(newsPapers.id, newsAds.paperId)).where(ne(newsAds.status, 'removed')).orderBy(desc(newsAds.createdAt)).limit(200);
    }
    static async takedown(adminId: number, kind: 'alert' | 'ad', id: number, reason: string) {
        if (!reason?.trim()) throw new HubError('Say why — the paper is told.', 'NO_REASON');
        const r = reason.trim().slice(0, 300);
        const row = kind === 'alert'
            ? (await db.update(newsAlerts).set({ status: 'removed', removedReason: `Taken down by UniteFix: ${r}` }).where(and(eq(newsAlerts.id, id), eq(newsAlerts.status, 'live'))).returning())[0]
            : (await db.update(newsAds).set({ status: 'removed', removedReason: `Taken down by UniteFix: ${r}`, updatedAt: new Date() }).where(and(eq(newsAds.id, id), ne(newsAds.status, 'removed'))).returning())[0];
        if (!row) throw new HubError('Not found or already removed.', 'NOT_FOUND', 404);
        const [p] = await db.select().from(newsPapers).where(eq(newsPapers.id, row.paperId)).limit(1);
        const { HubAlerts } = await import('./hub-alerts.service');
        await HubAlerts.send(p.businessPartnerId, 'listing_reviewed', { title: kind === 'alert' ? 'Breaking news taken down' : 'Ad taken down', body: r, link: '/partner/news', refType: `news_${kind}`, refId: id });
        const { recordAudit } = await import('../lib/audit');
        await recordAudit({ entityType: 'business_partner', entityId: p.businessPartnerId, action: `news_${kind}_taken_down`, changedBy: adminId, metadata: { id, reason: r } });
        return row;
    }
}

export const _forTests = { istDayStart };
