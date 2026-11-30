/**
 * Partner earnings: what UniteFix takes from each kind of partner, in one place.
 *
 * Eight revenue streams. Each has a rate for all partners and may have an own
 * rate per partner (or per broadband operator). A rate is a percentage
 * (optionally with a floor and a cap) or a fixed amount, from a date. Rates are
 * rows in partner_fee_rules that are never edited, so every change is kept and
 * a raise can be scheduled ahead.
 *
 * Which rate applies, first match wins:
 *   1. the partner's (or operator's) own rate here
 *   2. a rate set the older way, on the operator's page (FTTH) or on the
 *      partner's listing (halls, photographers, events)
 *   3. the category's commission (store only); preferred sellers get 2 points off
 *   4. the rate for all partners set here
 *   5. the setting it replaced (Admin → Settings, store and FTTH defaults)
 *
 * Every module freezes the amount on the order, booking or recharge when it is
 * made, so a change here never alters anything already placed.
 */

import { db } from '../db';
import { and, desc, eq, gt, isNull, lte, sql, asc, inArray } from 'drizzle-orm';
import { partnerFeeRules, businessPartners, ftthOperators, partnerListings, marketplaceCommission, adminUsers, productCategories, platformConfig } from '@shared/schema';
import { VERTICAL_TO_MODULES } from '@shared/hub';
import { configService } from './config.service';
import { HubError } from './partner-hub.service';

export const FEE_STREAMS = ['ftth_convenience', 'ftth_lead', 'field_service', 'store_commission', 'store_collection', 'venue', 'portfolio', 'events'] as const;
export type FeeStream = typeof FEE_STREAMS[number];
export type FeeKind = 'percent' | 'fixed';
export interface FeeRule { kind: FeeKind; percent?: number | null; fixedPaise?: number | null; minPaise?: number | null; maxPaise?: number | null }
export type FeeSource = 'own' | 'operator' | 'listing' | 'category' | 'default' | 'built_in';
export interface ResolvedFee { stream: FeeStream; rule: FeeRule; source: FeeSource; sourceLabel: string; effectiveFrom: Date | null; ruleId: number | null; tierDiscount?: number }

interface StreamMeta {
    label: string; group: string; module: string; base: string; unit: string; gst: string;
    kinds: FeeKind[]; floorCap: boolean; maxPercent: number; maxFixedPaise: number;
    /** The setting this stream used before (its value is the built-in rate). */
    builtIn: { key: string; kind: FeeKind; fallback: number };
    /** The rate for all partners may only be a percentage (it is carved out of a customer price shown everywhere). */
    defaultPercentOnly?: boolean;
    note?: string;
}

export const STREAM_META: Record<FeeStream, StreamMeta> = {
    ftth_convenience: {
        label: 'Recharge convenience fee', group: 'Broadband (FTTH)', module: 'broadband',
        base: 'the recharge (plan and add-ons)', unit: 'recharge', gst: 'GST is inside the fee',
        kinds: ['fixed', 'percent'], floorCap: true, maxPercent: 20, maxFixedPaise: 100_000,
        builtIn: { key: 'FTTH_CONFIG.DEFAULT_CONVENIENCE_FEE_PAISE', kind: 'fixed', fallback: 1000 },
        note: 'Added on top of the customer\'s bill; the operator gets the full plan amount.',
    },
    ftth_lead: {
        label: 'New-connection fee', group: 'Broadband (FTTH)', module: 'broadband',
        base: 'each lead UniteFix finds that becomes a connection', unit: 'new connection', gst: 'plus GST on the invoice',
        kinds: ['fixed'], floorCap: false, maxPercent: 0, maxFixedPaise: 1_000_000,
        builtIn: { key: 'FTTH_CONFIG.DEFAULT_LEAD_FEE_PAISE', kind: 'fixed', fallback: 40000 },
        note: 'Taken from what UniteFix owes the operator.',
    },
    field_service: {
        label: 'Service job fee', group: 'Service partners', module: 'field',
        base: 'the job price', unit: 'job', gst: 'the price includes GST',
        kinds: ['percent', 'fixed'], floorCap: true, maxPercent: 50, maxFixedPaise: 500_000,
        builtIn: { key: 'BUSINESS_CONFIG.UNITEFIX_FEE_PERCENT', kind: 'percent', fallback: 12 },
        defaultPercentOnly: true,
        note: 'The rate for all bookings is carved out of every service price (UniteFix\'s own experts too). A partner\'s own rate applies to the jobs UniteFix sends that partner: they get the price less GST and this fee.',
    },
    store_commission: {
        label: 'Store commission', group: 'Product sellers', module: 'marketplace',
        base: 'the pre-tax price of each item', unit: 'item', gst: 'plus 18% GST',
        kinds: ['percent', 'fixed'], floorCap: true, maxPercent: 50, maxFixedPaise: 1_000_000,
        builtIn: { key: 'BUSINESS_CONFIG.MARKETPLACE_COMMISSION_PERCENT', kind: 'percent', fallback: 10 },
        note: 'Category rates (Store → commission) come before the rate for all sellers. Preferred sellers get 2 points off a percentage, unless they have an own rate.',
    },
    store_collection: {
        label: 'Payment collection fee', group: 'Product sellers', module: 'marketplace',
        base: 'what the customer paid for the order', unit: 'order', gst: 'plus 18% GST',
        kinds: ['percent', 'fixed'], floorCap: true, maxPercent: 10, maxFixedPaise: 50_000,
        builtIn: { key: 'BUSINESS_CONFIG.MARKETPLACE_GATEWAY_FEE_PERCENT', kind: 'percent', fallback: 2 },
    },
    venue: {
        label: 'Hall booking commission', group: 'Halls, photographers, events', module: 'venue',
        base: 'the booking value', unit: 'booking', gst: 'plus GST',
        kinds: ['percent', 'fixed'], floorCap: true, maxPercent: 30, maxFixedPaise: 5_000_000,
        builtIn: { key: 'BUSINESS_CONFIG.VENUE_COMMISSION_PERCENT', kind: 'percent', fallback: 5 },
        note: 'Only on bookings that came through UniteFix; bookings the hall brings in itself are free.',
    },
    portfolio: {
        label: 'Photography booking commission', group: 'Halls, photographers, events', module: 'portfolio',
        base: 'the booking value', unit: 'booking', gst: 'plus GST',
        kinds: ['percent', 'fixed'], floorCap: true, maxPercent: 30, maxFixedPaise: 5_000_000,
        builtIn: { key: 'BUSINESS_CONFIG.PORTFOLIO_COMMISSION_PERCENT', kind: 'percent', fallback: 8 },
        note: 'Only on bookings that came through UniteFix.',
    },
    events: {
        label: 'Event booking commission', group: 'Halls, photographers, events', module: 'events',
        base: 'the booking value', unit: 'booking', gst: 'plus GST',
        kinds: ['percent', 'fixed'], floorCap: true, maxPercent: 30, maxFixedPaise: 5_000_000,
        builtIn: { key: 'BUSINESS_CONFIG.EVENTS_COMMISSION_PERCENT', kind: 'percent', fallback: 0 },
        note: 'Only on bookings that came through UniteFix.',
    },
};

const rs = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const num = (v: unknown) => (v == null ? null : Number(v));

type RuleRow = typeof partnerFeeRules.$inferSelect;
const ruleOf = (r: RuleRow): FeeRule => ({ kind: r.kind as FeeKind, percent: num(r.percent), fixedPaise: r.fixedPaise, minPaise: r.minPaise, maxPaise: r.maxPaise });

/** Midnight India time of a YYYY-MM-DD date. */
const istDay = (d: string) => new Date(`${d}T00:00:00+05:30`);

export class PartnerFees {

    // ── Arithmetic ───────────────────────────────────────────────────────

    /** UniteFix's amount on `basePaise`. Fixed amounts, floors and caps count once per unit (item). */
    static amount(rule: FeeRule, basePaise: number, units = 1): number {
        let v = rule.kind === 'fixed' ? (rule.fixedPaise ?? 0) * units : Math.round(Math.max(0, basePaise) * (rule.percent ?? 0) / 100);
        if (rule.kind === 'percent') {
            if (rule.minPaise != null) v = Math.max(v, rule.minPaise * units);
            if (rule.maxPaise != null) v = Math.min(v, rule.maxPaise * units);
        }
        return Math.max(0, Math.round(v));
    }

    static describe(rule: FeeRule, stream: FeeStream): string {
        const m = STREAM_META[stream];
        if (rule.kind === 'fixed') return `${rs(rule.fixedPaise ?? 0)} per ${m.unit}`;
        const extra = [rule.minPaise != null ? `at least ${rs(rule.minPaise)}` : null, rule.maxPaise != null ? `at most ${rs(rule.maxPaise)}` : null].filter(Boolean).join(', ');
        return `${Number(rule.percent ?? 0)}% of ${m.base}${extra ? `, ${extra} per ${m.unit}` : ''}`;
    }

    // ── Resolution ───────────────────────────────────────────────────────

    /** The newest rule row of one scope in force at `at` (or, with `future`, the next scheduled one). */
    private static async row(stream: FeeStream, scope: { bpId?: number | null; opId?: number | null }, at: Date): Promise<RuleRow | null> {
        const [r] = await db.select().from(partnerFeeRules).where(and(
            eq(partnerFeeRules.stream, stream),
            scope.bpId != null ? eq(partnerFeeRules.businessPartnerId, scope.bpId) : isNull(partnerFeeRules.businessPartnerId),
            scope.opId != null ? eq(partnerFeeRules.ftthOperatorId, scope.opId) : isNull(partnerFeeRules.ftthOperatorId),
            lte(partnerFeeRules.effectiveFrom, at),
        )).orderBy(desc(partnerFeeRules.effectiveFrom), desc(partnerFeeRules.id)).limit(1);
        return r ?? null;
    }

    static async builtIn(stream: FeeStream): Promise<FeeRule> {
        const b = STREAM_META[stream].builtIn;
        const raw = Number(await configService.get<number>(b.key, b.fallback));
        const v = Number.isFinite(raw) && raw >= 0 ? raw : b.fallback;
        return b.kind === 'fixed' ? { kind: 'fixed', fixedPaise: Math.round(v) } : { kind: 'percent', percent: v };
    }

    /** The rate for all partners in force now (a rule here, else the old setting). */
    static async defaultRate(stream: FeeStream, at = new Date()): Promise<ResolvedFee> {
        const d = await this.row(stream, {}, at);
        if (d && d.kind !== 'inherit') return { stream, rule: ruleOf(d), source: 'default', sourceLabel: 'Rate for all partners', effectiveFrom: d.effectiveFrom, ruleId: d.id };
        return { stream, rule: await this.builtIn(stream), source: 'built_in', sourceLabel: 'Rate for all partners (from Settings)', effectiveFrom: null, ruleId: null };
    }

    /**
     * The rate that applies to one partner (or operator) now. `categoryId` and
     * `sellerTier` matter for the store commission only.
     */
    static async resolve(stream: FeeStream, who: { businessPartnerId?: number | null; ftthOperatorId?: number | null; categoryId?: number | null; sellerTier?: string | null } = {}, at = new Date()): Promise<ResolvedFee> {
        let bpId = who.businessPartnerId ?? null;
        const opId = who.ftthOperatorId ?? null;
        let operator: { bp: number | null; convenience: number | null; lead: number | null } | null = null;
        if (opId != null && stream.startsWith('ftth_')) {
            const [o] = await db.select({ bp: ftthOperators.businessPartnerId, convenience: ftthOperators.convenienceFeePaise, lead: ftthOperators.leadFeePaise }).from(ftthOperators).where(eq(ftthOperators.id, opId)).limit(1);
            operator = o ?? null;
            if (bpId == null) bpId = o?.bp ?? null;
        }
        // 1. Own rate: the operator's, then the partner's.
        if (opId != null) {
            const r = await this.row(stream, { opId }, at);
            if (r && r.kind !== 'inherit') return { stream, rule: ruleOf(r), source: 'own', sourceLabel: 'Own rate', effectiveFrom: r.effectiveFrom, ruleId: r.id };
        }
        if (bpId != null) {
            const r = await this.row(stream, { bpId }, at);
            if (r && r.kind !== 'inherit') return { stream, rule: ruleOf(r), source: 'own', sourceLabel: 'Own rate', effectiveFrom: r.effectiveFrom, ruleId: r.id };
        }
        // 2. Set the older way.
        if (operator) {
            const v = stream === 'ftth_convenience' ? operator.convenience : stream === 'ftth_lead' ? operator.lead : null;
            if (v != null) return { stream, rule: { kind: 'fixed', fixedPaise: v }, source: 'operator', sourceLabel: 'Set on the operator\'s page', effectiveFrom: null, ruleId: null };
        }
        if (bpId != null && (stream === 'venue' || stream === 'portfolio' || stream === 'events')) {
            const [l] = await db.select({ pct: partnerListings.commissionPercent }).from(partnerListings).where(and(eq(partnerListings.businessPartnerId, bpId), eq(partnerListings.kind, stream))).limit(1);
            if (l?.pct != null) return { stream, rule: { kind: 'percent', percent: Number(l.pct) }, source: 'listing', sourceLabel: 'Set on the partner\'s listing', effectiveFrom: null, ruleId: null };
        }
        // 3. Store category, then 4/5 the rate for all.
        let base: ResolvedFee | null = null;
        if (stream === 'store_commission' && who.categoryId) {
            const [c] = await db.select({ pct: marketplaceCommission.percent, min: marketplaceCommission.minPaise, name: productCategories.name }).from(marketplaceCommission)
                .leftJoin(productCategories, eq(productCategories.id, marketplaceCommission.productCategoryId)).where(eq(marketplaceCommission.productCategoryId, who.categoryId)).limit(1);
            if (c) base = { stream, rule: { kind: 'percent', percent: Number(c.pct), minPaise: c.min || null }, source: 'category', sourceLabel: `Category rate${c.name ? ` (${c.name})` : ''}`, effectiveFrom: null, ruleId: null };
        }
        base ??= await this.defaultRate(stream, at);
        if (stream === 'store_commission' && who.sellerTier === 'preferred' && base.rule.kind === 'percent') {
            return { ...base, rule: { ...base.rule, percent: Math.max(0, (base.rule.percent ?? 0) - 2) }, tierDiscount: 2, sourceLabel: `${base.sourceLabel}, 2 points off for a preferred seller` };
        }
        return base;
    }

    // ── Changing a rate ──────────────────────────────────────────────────

    /**
     * Set a rate from a date (today, or a later day to schedule a change). For
     * one partner, `kind: 'inherit'` ends their own rate from that date.
     */
    static async setRate(adminId: number, input: {
        stream: FeeStream; businessPartnerId?: number | null; ftthOperatorId?: number | null;
        kind: FeeKind | 'inherit'; percent?: number | null; fixedRupees?: number | null; minRupees?: number | null; maxRupees?: number | null;
        effectiveFrom?: string | null; note?: string | null;
    }) {
        const m = STREAM_META[input.stream];
        if (!m) throw new HubError('Unknown revenue stream.', 'BAD_STREAM');
        const bpId = input.businessPartnerId ?? null, opId = input.ftthOperatorId ?? null;
        if (bpId != null && opId != null) throw new HubError('A rate is for a partner or an operator, not both.', 'BAD_SCOPE');
        if (opId != null && !input.stream.startsWith('ftth_')) throw new HubError('Operators have broadband rates only.', 'BAD_SCOPE');
        const isDefault = bpId == null && opId == null;
        if (bpId != null) {
            const [bp] = await db.select({ id: businessPartners.id }).from(businessPartners).where(eq(businessPartners.id, bpId)).limit(1);
            if (!bp) throw new HubError('Partner not found.', 'NOT_FOUND', 404);
        }
        if (opId != null) {
            const [op] = await db.select({ id: ftthOperators.id }).from(ftthOperators).where(eq(ftthOperators.id, opId)).limit(1);
            if (!op) throw new HubError('Operator not found.', 'NOT_FOUND', 404);
        }
        if (input.kind === 'inherit' && isDefault) throw new HubError('The rate for all partners cannot be removed; set a new one.', 'BAD_KIND');
        if (input.kind !== 'inherit' && !m.kinds.includes(input.kind)) throw new HubError(`${m.label} is ${m.kinds.map(k => k === 'percent' ? 'a percentage' : 'a fixed amount').join(' or ')}.`, 'BAD_KIND');
        if (isDefault && m.defaultPercentOnly && input.kind !== 'percent') throw new HubError(`The ${m.label.toLowerCase()} for all is a percentage: it is part of every customer price.`, 'BAD_KIND');

        const paise = (v: number | null | undefined, what: string) => {
            if (v == null || (v as any) === '') return null;
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0) throw new HubError(`${what} is ₹0 or more.`, 'BAD_VALUE');
            return Math.round(n * 100);
        };
        let row: Partial<typeof partnerFeeRules.$inferInsert> = { kind: input.kind };
        if (input.kind === 'percent') {
            const p = Number(input.percent);
            if (!Number.isFinite(p) || p < 0 || p > m.maxPercent) throw new HubError(`The percentage is 0 to ${m.maxPercent}%.`, 'BAD_VALUE');
            const min = m.floorCap ? paise(input.minRupees, 'The floor') : null, max = m.floorCap ? paise(input.maxRupees, 'The cap') : null;
            if (min != null && max != null && min > max) throw new HubError('The floor is more than the cap.', 'BAD_VALUE');
            if (isDefault && m.defaultPercentOnly && (min != null || max != null)) throw new HubError('The rate for all bookings is a plain percentage.', 'BAD_VALUE');
            row = { ...row, percent: String(Math.round(p * 1000) / 1000), minPaise: min, maxPaise: max };
        } else if (input.kind === 'fixed') {
            const f = paise(input.fixedRupees, 'The amount');
            if (f == null || f > m.maxFixedPaise) throw new HubError(`The amount is ₹0 to ${rs(m.maxFixedPaise)} per ${m.unit}.`, 'BAD_VALUE');
            row = { ...row, fixedPaise: f };
        }

        // From today (now) or a later day; never backdated, so nothing placed changes.
        const todayIst = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
        const from = input.effectiveFrom && input.effectiveFrom > todayIst ? istDay(input.effectiveFrom) : new Date();
        if (input.effectiveFrom && !/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveFrom)) throw new HubError('The start date is YYYY-MM-DD.', 'BAD_DATE');
        if (input.effectiveFrom && input.effectiveFrom < todayIst) throw new HubError('A rate starts today or later: past orders keep the rate they were placed at.', 'BAD_DATE');

        const [saved] = await db.insert(partnerFeeRules).values({
            ...row, stream: input.stream, businessPartnerId: bpId, ftthOperatorId: opId, effectiveFrom: from,
            note: input.note?.trim().slice(0, 300) || null, createdBy: adminId,
        } as any).returning();

        // The service fee for all bookings is also the Settings value (shown on every invoice): keep them the same.
        if (isDefault && input.stream === 'field_service' && from.getTime() <= Date.now() + 1000) {
            const value = String(Number(row.percent));
            await db.insert(platformConfig).values({ key: m.builtIn.key, value, valueType: 'number', category: 'BUSINESS_CONFIG', description: 'UniteFix fee % on service bookings (Partner earnings)', updatedBy: adminId })
                .onConflictDoUpdate({ target: platformConfig.key, set: { value, updatedBy: adminId } });
            configService.invalidate(m.builtIn.key);
        }
        return saved;
    }

    /** Cancel a change that has not started yet. */
    static async cancelScheduled(id: number) {
        const [r] = await db.select().from(partnerFeeRules).where(eq(partnerFeeRules.id, id)).limit(1);
        if (!r) throw new HubError('Not found', 'NOT_FOUND', 404);
        if (r.effectiveFrom.getTime() <= Date.now()) throw new HubError('This rate has already started; set a new one instead.', 'STARTED', 409);
        await db.delete(partnerFeeRules).where(and(eq(partnerFeeRules.id, id), gt(partnerFeeRules.effectiveFrom, new Date())));
        return r;
    }

    // ── For the Partner earnings page ────────────────────────────────────

    static streamsFor(verticals: string[]): FeeStream[] {
        const mods = new Set(verticals.flatMap(v => VERTICAL_TO_MODULES[v] ?? []));
        return FEE_STREAMS.filter(s => mods.has(STREAM_META[s].module as any));
    }

    private static view(stream: FeeStream, r: ResolvedFee) {
        return { stream, source: r.source, sourceLabel: r.sourceLabel, rule: r.rule, description: this.describe(r.rule, stream), effectiveFrom: r.effectiveFrom, ruleId: r.ruleId };
    }

    private static scheduledRows(rows: RuleRow[]) {
        return rows.filter(r => r.effectiveFrom.getTime() > Date.now()).sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime())
            .map(r => ({ id: r.id, kind: r.kind, effectiveFrom: r.effectiveFrom, description: r.kind === 'inherit' ? 'Back to the rate for all partners' : this.describe(ruleOf(r), r.stream as FeeStream), note: r.note }));
    }

    /** Each stream: its rate for all partners, a scheduled change, and how many have their own. */
    static async overview() {
        const all = await db.select().from(partnerFeeRules);
        const out = [];
        for (const s of FEE_STREAMS) {
            const cur = await this.defaultRate(s);
            const own = new Set(all.filter(r => r.stream === s && (r.businessPartnerId != null || r.ftthOperatorId != null)).map(r => `${r.businessPartnerId}:${r.ftthOperatorId}`));
            const m = STREAM_META[s];
            out.push({
                ...this.view(s, cur), label: m.label, group: m.group, base: m.base, unit: m.unit, gst: m.gst, note: m.note ?? null,
                kinds: m.kinds, floorCap: m.floorCap, maxPercent: m.maxPercent, maxFixed: m.maxFixedPaise / 100, defaultPercentOnly: !!m.defaultPercentOnly,
                scheduled: this.scheduledRows(all.filter(r => r.stream === s && r.businessPartnerId == null && r.ftthOperatorId == null)),
                ownRates: own.size,
            });
        }
        return out;
    }

    /** Every partner (and broadband operator without one) with the rate that applies to them on each of their streams. */
    static async partners(q: { search?: string; stream?: FeeStream } = {}) {
        const bps = await db.select({ id: businessPartners.id, code: businessPartners.partnerCode, name: businessPartners.displayName, legal: businessPartners.legalName, status: businessPartners.status, tier: businessPartners.sellerTier })
            .from(businessPartners).orderBy(asc(businessPartners.displayName));
        const { partnerVerticals, businessPartnerVerticals } = await import('@shared/schema');
        const verts = await db.select({ bp: businessPartnerVerticals.businessPartnerId, code: partnerVerticals.code }).from(businessPartnerVerticals)
            .innerJoin(partnerVerticals, eq(partnerVerticals.id, businessPartnerVerticals.verticalId));
        const ops = await db.select({ id: ftthOperators.id, name: ftthOperators.companyName, bp: ftthOperators.businessPartnerId, status: ftthOperators.status }).from(ftthOperators);
        const all = await db.select().from(partnerFeeRules);
        const s = q.search?.trim().toLowerCase();
        const [{ catRates }] = await db.select({ catRates: sql<number>`count(*)::int` }).from(marketplaceCommission);
        const rows: any[] = [];
        for (const bp of bps) {
            const vs = verts.filter(v => v.bp === bp.id).map(v => v.code);
            let streams = this.streamsFor(vs);
            if (q.stream) streams = streams.filter(x => x === q.stream);
            if (!streams.length) continue;
            if (s && !`${bp.name} ${bp.legal} ${bp.code}`.toLowerCase().includes(s)) continue;
            const op = ops.find(o => o.bp === bp.id) ?? null;
            const items = [];
            for (const st of streams) {
                const r = await this.resolve(st, { businessPartnerId: bp.id, ftthOperatorId: st.startsWith('ftth_') ? op?.id ?? null : null, sellerTier: bp.tier });
                // A seller's items can sit in categories with their own rate: say so (the order line takes the category's).
                if (st === 'store_commission' && r.source !== 'own' && catRates > 0) r.sourceLabel = `${r.sourceLabel}; ${catRates} categor${catRates === 1 ? 'y has' : 'ies have'} their own rate`;
                items.push({ ...this.view(st, r), scheduled: this.scheduledRows(all.filter(x => x.stream === st && x.businessPartnerId === bp.id)) });
            }
            rows.push({ type: 'partner', id: bp.id, code: bp.code, name: bp.name, status: bp.status, verticals: vs, ftthOperatorId: op?.id ?? null, streams: items });
        }
        // Broadband operators set up before the Partner Hub, with no business partner.
        for (const op of ops.filter(o => o.bp == null)) {
            if (q.stream && !q.stream.startsWith('ftth_')) continue;
            if (s && !op.name.toLowerCase().includes(s)) continue;
            const items = [];
            for (const st of (['ftth_convenience', 'ftth_lead'] as FeeStream[]).filter(x => !q.stream || x === q.stream)) {
                const r = await this.resolve(st, { ftthOperatorId: op.id });
                items.push({ ...this.view(st, r), scheduled: this.scheduledRows(all.filter(x => x.stream === st && x.ftthOperatorId === op.id)) });
            }
            rows.push({ type: 'operator', id: op.id, code: `OP-${op.id}`, name: op.name, status: op.status, verticals: ['isp'], ftthOperatorId: op.id, streams: items });
        }
        return rows;
    }

    /** Every change, newest first. */
    static async history(q: { stream?: FeeStream; businessPartnerId?: number; ftthOperatorId?: number; limit?: number } = {}) {
        const conds = [
            q.stream ? eq(partnerFeeRules.stream, q.stream) : undefined,
            q.businessPartnerId ? eq(partnerFeeRules.businessPartnerId, q.businessPartnerId) : undefined,
            q.ftthOperatorId ? eq(partnerFeeRules.ftthOperatorId, q.ftthOperatorId) : undefined,
        ].filter(Boolean) as any[];
        const rows = await db.select({ r: partnerFeeRules, by: adminUsers.username, partner: businessPartners.displayName, operator: ftthOperators.companyName })
            .from(partnerFeeRules)
            .leftJoin(adminUsers, eq(adminUsers.id, partnerFeeRules.createdBy))
            .leftJoin(businessPartners, eq(businessPartners.id, partnerFeeRules.businessPartnerId))
            .leftJoin(ftthOperators, eq(ftthOperators.id, partnerFeeRules.ftthOperatorId))
            .where(conds.length ? and(...conds) : undefined)
            .orderBy(desc(partnerFeeRules.createdAt), desc(partnerFeeRules.id)).limit(Math.min(500, q.limit ?? 200));
        return rows.map(({ r, by, partner, operator }) => ({
            id: r.id, stream: r.stream, label: STREAM_META[r.stream as FeeStream]?.label ?? r.stream,
            who: partner ?? operator ?? 'All partners', scope: r.businessPartnerId ? 'partner' : r.ftthOperatorId ? 'operator' : 'all',
            description: r.kind === 'inherit' ? 'Own rate ended: back to the rate for all partners' : this.describe(ruleOf(r), r.stream as FeeStream),
            effectiveFrom: r.effectiveFrom, upcoming: r.effectiveFrom.getTime() > Date.now(), note: r.note, by: by ?? null, at: r.createdAt,
        }));
    }

    // ── Used by the modules ──────────────────────────────────────────────

    /**
     * A service job sent to a partner with an own service fee: split its
     * price again with that fee (what the customer pays does not change). The
     * split it had is kept on the snapshot and restored when the job leaves
     * the partner. Only a plain catalogue job not started yet is re-split.
     */
    static async splitForPartner(snapshot: any, bpId: number | null): Promise<any> {
        const s = { ...(snapshot ?? {}) };
        const before = s.feeSplitBefore;
        if (before) { Object.assign(s, before); delete s.feeSplitBefore; delete s.feeRule; }
        if (bpId == null) return s;
        const listPrice = Number(s.listPrice);
        if (s.snapshotVersion !== 2 || !(listPrice > 0) || Number(s.extraWorkAmount || 0) > 0 || Number(s.sparePartsCost || 0) > 0 || Number(s.platformPartsCost || 0) > 0) return s;
        const r = await this.resolve('field_service', { businessPartnerId: bpId });
        if (r.source !== 'own') return s;
        const g = Number(s.gstPercent) || 0;
        const round2 = (n: number) => Math.round(n * 100) / 100;
        const fee = this.amount(r.rule, Math.round(listPrice * 100)) / 100;
        const gstOnList = round2(listPrice * g / (100 + g));
        const technicianEarning = round2(Math.max(0, listPrice - gstOnList - fee));
        const P = Number(s.grossTotal ?? s.basePrice ?? listPrice), gst = Number(s.gst ?? 0);
        const platformFee = round2(P - gst - technicianEarning);
        s.feeSplitBefore = { platformFeePercent: s.platformFeePercent, platformFee: s.platformFee, technicianEarning: s.technicianEarning, employeeEarnings: s.employeeEarnings, serviceLaborCost: s.serviceLaborCost, subtotal: s.subtotal, platformSubsidised: s.platformSubsidised };
        Object.assign(s, {
            platformFeePercent: r.rule.kind === 'percent' && r.rule.minPaise == null && r.rule.maxPaise == null ? Number(r.rule.percent) : round2(fee / listPrice * 100),
            platformFee, technicianEarning, employeeEarnings: technicianEarning, serviceLaborCost: technicianEarning, subtotal: technicianEarning, platformSubsidised: platformFee < 0,
            feeRule: { ...r.rule, ruleId: r.ruleId, description: this.describe(r.rule, 'field_service') },
        });
        return s;
    }
}
