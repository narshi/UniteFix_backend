/**
 * Partner earnings (Admin): what UniteFix takes from each kind of partner.
 *
 *   GET  /api/admin/partner-earnings                 every stream and its rate for all partners
 *   GET  /api/admin/partner-earnings/partners        every partner with the rate that applies to them
 *   GET  /api/admin/partner-earnings/history         every change, newest first
 *   POST /api/admin/partner-earnings/rates           set a rate (for all, or one partner / operator), from a date
 *   DELETE /api/admin/partner-earnings/rates/:id     cancel a change that has not started
 *
 * Viewing needs the Business Partners area; changing a rate needs a super admin.
 */

import type { Express } from 'express';
import { z } from 'zod';
import { authenticateAdmin, requireSuperAdmin } from '../middleware/auth.middleware';
import { hubError } from '../middleware/hub-auth';
import { HubError } from '../services/partner-hub.service';
import { PartnerFees, FEE_STREAMS, STREAM_META, type FeeStream } from '../services/partner-fees.service';
import { recordAudit } from '../lib/audit';

const stream = z.enum(FEE_STREAMS);
const rateBody = z.object({
    stream,
    businessPartnerId: z.number().int().positive().nullish(),
    ftthOperatorId: z.number().int().positive().nullish(),
    kind: z.enum(['percent', 'fixed', 'inherit']),
    percent: z.number().min(0).max(100).nullish(),
    fixedRupees: z.number().min(0).nullish(),
    minRupees: z.number().min(0).nullish(),
    maxRupees: z.number().min(0).nullish(),
    effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
    note: z.string().trim().max(300).nullish(),
});

export function registerPartnerEarningsRoutes(app: Express) {
    const parse = <S extends z.ZodTypeAny>(s: S, v: unknown): z.infer<S> => {
        const r = s.safeParse(v);
        if (!r.success) throw new HubError(r.error.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), 'BAD_INPUT');
        return r.data;
    };

    app.get('/api/admin/partner-earnings', authenticateAdmin, async (_req, res, next) => {
        try { res.json({ success: true, data: await PartnerFees.overview() }); } catch (e) { hubError(e, res, next); }
    });

    app.get('/api/admin/partner-earnings/partners', authenticateAdmin, async (req, res, next) => {
        try {
            const st = typeof req.query.stream === 'string' && (FEE_STREAMS as readonly string[]).includes(req.query.stream) ? req.query.stream as FeeStream : undefined;
            res.json({ success: true, data: await PartnerFees.partners({ search: typeof req.query.search === 'string' ? req.query.search : undefined, stream: st }) });
        } catch (e) { hubError(e, res, next); }
    });

    app.get('/api/admin/partner-earnings/history', authenticateAdmin, async (req, res, next) => {
        try {
            const n = (v: unknown) => { const x = Number(v); return Number.isInteger(x) && x > 0 ? x : undefined; };
            const st = typeof req.query.stream === 'string' && (FEE_STREAMS as readonly string[]).includes(req.query.stream) ? req.query.stream as FeeStream : undefined;
            res.json({ success: true, data: await PartnerFees.history({ stream: st, businessPartnerId: n(req.query.businessPartnerId), ftthOperatorId: n(req.query.ftthOperatorId) }) });
        } catch (e) { hubError(e, res, next); }
    });

    app.post('/api/admin/partner-earnings/rates', authenticateAdmin, requireSuperAdmin, async (req, res, next) => {
        try {
            const b = parse(rateBody, req.body);
            const adminId = (req as any).admin.userId as number;
            const row = await PartnerFees.setRate(adminId, b);
            const who = b.businessPartnerId ? `partner #${b.businessPartnerId}` : b.ftthOperatorId ? `operator #${b.ftthOperatorId}` : 'all partners';
            await recordAudit({ entityType: 'partner_fee_rule', entityId: row.id, action: b.kind === 'inherit' ? 'partner_fee_own_rate_ended' : 'partner_fee_rate_set', changedBy: adminId, metadata: { stream: b.stream, who, kind: b.kind, percent: b.percent ?? undefined, fixedRupees: b.fixedRupees ?? undefined, minRupees: b.minRupees ?? undefined, maxRupees: b.maxRupees ?? undefined, effectiveFrom: row.effectiveFrom, note: b.note ?? undefined } });
            const upcoming = row.effectiveFrom.getTime() > Date.now();
            const label = STREAM_META[b.stream].label;
            res.status(201).json({
                success: true, data: row,
                message: b.kind === 'inherit'
                    ? `${label}: own rate ends${upcoming ? ` on ${b.effectiveFrom}` : ' now'}; the rate for all partners applies.`
                    : `${label} for ${b.businessPartnerId || b.ftthOperatorId ? 'this partner' : 'all partners'}: ${PartnerFees.describe(row as any, b.stream)}${upcoming ? `, from ${b.effectiveFrom}` : ', from now'}. Orders already placed keep their rate.`,
            });
        } catch (e) { hubError(e, res, next); }
    });

    app.delete('/api/admin/partner-earnings/rates/:id', authenticateAdmin, requireSuperAdmin, async (req, res, next) => {
        try {
            const r = await PartnerFees.cancelScheduled(Number(req.params.id));
            await recordAudit({ entityType: 'partner_fee_rule', entityId: r.id, action: 'partner_fee_change_cancelled', changedBy: (req as any).admin.userId, metadata: { stream: r.stream, effectiveFrom: r.effectiveFrom } });
            res.json({ success: true, message: 'Scheduled change cancelled.' });
        } catch (e) { hubError(e, res, next); }
    });
}
