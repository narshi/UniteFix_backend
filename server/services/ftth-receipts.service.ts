/**
 * Broadband recharge receipts: the operator's own document to its customer.
 *
 * The plan and add-ons are the operator's supply (UniteFix only collects the
 * money and adds its convenience fee on top), so the receipt is issued in the
 * operator's name, on its GSTIN and in its own invoice series — the same
 * series as its Partner Hub invoices:
 *
 *   - GST-registered operator → tax invoice; plan prices include GST, so the
 *     GST is carved out of each line (₹590 = ₹500 + ₹90 at 18%).
 *   - not registered → bill of supply, no GST.
 *
 * One per paid recharge (ftth_recharge_receipts), issued when the payment is
 * applied; a recharge paid before receipts existed gets its receipt the first
 * time the operator downloads it. Amounts come from the recharge's frozen
 * snapshot, never today's plan.
 */

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import {
    ftthRecharges, ftthConnections, ftthOperators, ftthOperatorLedger, ftthRechargeReceipts, taxDocuments, type TaxDocument,
} from '@shared/schema';
import { durationLabel } from '@shared/ftth-duration';
import { withTransaction } from '../lib/transaction';
import { nowFilledMs } from '../lib/db-time';
import { BusinessPartnerService } from './business-partner.service';
import { TaxDocumentService, type DocLineInput, type Party } from './tax-documents.service';
import { configService } from './config.service';
import logger from '../lib/logger';

export class ReceiptError extends Error {
    constructor(message: string, public readonly code: 'NOT_FOUND' | 'NOT_PAID' | 'NO_BUSINESS_PROFILE', public readonly status: number) {
        super(message);
    }
}

// "Rs.", not "₹": the PDF's built-in font has no rupee sign.
const rs = (p: number) => `Rs. ${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: p % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** "6 Jan 2027" / "6 Jan 2027, 11:59 PM", in IST. */
function istDate(d: Date, withTime = false) {
    return new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
        ...(withTime ? { hour: 'numeric', minute: '2-digit', hour12: true } : {}),
    }).format(d).replace(/\b(am|pm)\b/, m => m.toUpperCase());
}

export class FtthReceiptService {

    /** The receipt documents for these recharges, by recharge id. */
    static async numbersFor(rechargeIds: number[]): Promise<Map<number, { documentId: number; number: string }>> {
        const out = new Map<number, { documentId: number; number: string }>();
        if (!rechargeIds.length) return out;
        const rows = await db.select({ rechargeId: ftthRechargeReceipts.rechargeId, documentId: taxDocuments.id, number: taxDocuments.number })
            .from(ftthRechargeReceipts)
            .innerJoin(taxDocuments, eq(taxDocuments.id, ftthRechargeReceipts.documentId))
            .where(inArray(ftthRechargeReceipts.rechargeId, rechargeIds));
        for (const r of rows) out.set(r.rechargeId, { documentId: r.documentId, number: r.number });
        return out;
    }

    /**
     * The receipt for a paid recharge, issuing it if it has none yet. Safe to
     * call any number of times and from two places at once: one document only.
     * `operatorId` restricts it to that operator's recharges.
     */
    static async ensure(rechargeId: number, opts: { operatorId?: number } = {}): Promise<TaxDocument> {
        // The checks first, outside the transaction: a refusal is an answer, not a rolled-back error.
        const [row] = await db.select({ r: ftthRecharges, c: ftthConnections, op: ftthOperators })
            .from(ftthRecharges)
            .innerJoin(ftthConnections, eq(ftthConnections.id, ftthRecharges.connectionId))
            .innerJoin(ftthOperators, eq(ftthOperators.id, ftthConnections.operatorId))
            .where(opts.operatorId != null
                ? and(eq(ftthRecharges.id, rechargeId), eq(ftthConnections.operatorId, opts.operatorId))
                : eq(ftthRecharges.id, rechargeId))
            .limit(1);
        if (!row) throw new ReceiptError('Recharge not found.', 'NOT_FOUND', 404);
        const existing = async (q: any) => {
            const [have] = await q.select({ doc: taxDocuments }).from(ftthRechargeReceipts)
                .innerJoin(taxDocuments, eq(taxDocuments.id, ftthRechargeReceipts.documentId))
                .where(eq(ftthRechargeReceipts.rechargeId, rechargeId)).limit(1);
            return (have?.doc ?? null) as TaxDocument | null;
        };
        const issued = await existing(db);
        if (issued) return issued;
        const { r, c, op } = row;
        if (r.status !== 'success') throw new ReceiptError('A receipt is only issued for a paid recharge.', 'NOT_PAID', 409);
        const bp = op.businessPartnerId ? await BusinessPartnerService.byId(op.businessPartnerId) : null;
        if (!bp) throw new ReceiptError('Your business profile is not set up yet, so receipts cannot be issued. Contact UniteFix support.', 'NO_BUSINESS_PROFILE', 409);

        return withTransaction(async (tx: any) => {
            // Two callers for the same recharge queue here, so only one issues.
            await tx.execute(sql`SELECT pg_advisory_xact_lock(4711, ${rechargeId})`);
            const have = await existing(tx);
            if (have) return have;

            const registered = !!bp.gstin && bp.gstinStatus !== 'invalid';
            const gstRate = registered ? parseFloat((await configService.get<string>('BUSINESS_CONFIG.GST_PERCENTAGE')) || '18') : 0;
            const sac = ((await configService.get<string>('FTTH_CONFIG.RECHARGE_SAC_CODE')) || '998422').trim();
            const line = (description: string, amountPaise: number, unit: string, quantity = 1): DocLineInput => {
                const taxable = registered ? Math.round(amountPaise * 100 / (100 + gstRate)) : amountPaise;
                return { description, hsnSac: sac, quantity, unit, ratePaise: Math.round(taxable / quantity), taxablePaise: taxable, gstRate, taxPaise: amountPaise - taxable };
            };

            const validity = r.periodStart && r.periodEnd ? ` · valid ${istDate(r.periodStart)} to ${istDate(r.periodEnd, true)}` : '';
            const planPaise = r.listPricePaise - r.discountPaise;
            const lines: DocLineInput[] = [line(
                `Broadband plan: ${r.planName} — ${r.speedMbps} Mbps, ${durationLabel({ durationMonths: r.durationMonths, durationDays: r.durationDays })}${validity}${r.discountPaise > 0 ? ` (${rs(r.discountPaise)} off ${rs(r.listPricePaise)})` : ''}`,
                planPaise, 'plan')];
            for (const a of (Array.isArray(r.addonsSnapshot) ? r.addonsSnapshot : []) as any[]) {
                if (!a || !(a.amountPaise > 0)) continue;
                const basis = a.pricingBasis === 'per_month' && a.months > 1 && a.unitPaise ? ` (${rs(a.unitPaise)} × ${a.months} months)` : '';
                lines.push(line(`${a.label}${basis}`, a.amountPaise, 'item'));
            }

            const supplier = TaxDocumentService.partnerParty(bp);
            // Place of supply for a fixed line is where it is installed: the operator's own area.
            const recipient: Party = {
                name: c.customerName?.trim() || 'Customer',
                gstin: null, stateCode: supplier.stateCode, stateName: supplier.stateName,
                address: [c.installationAddress, c.ispConnectionId ? `Customer ID ${c.ispConnectionId}` : null].filter(Boolean).join(' · ') || null,
                email: c.customerEmail ?? null, phone: c.customerPhone ?? null,
            };
            // When the payment was applied: its ledger entry (the recharge's updatedAt moves when it is marked done).
            const [paid] = await tx.select({ ms: nowFilledMs(ftthOperatorLedger.createdAt) }).from(ftthOperatorLedger)
                .where(and(eq(ftthOperatorLedger.rechargeId, r.id), eq(ftthOperatorLedger.entryType, 'recharge_collected'))).limit(1);
            const paidAt = paid?.ms ? new Date(Number(paid.ms)) : (r.updatedAt ?? new Date());
            const notes = [
                `Paid in full. Recharge #${r.id}, paid ${istDate(paidAt, true)} through the UniteFix app${r.razorpayPaymentId ? ` (payment ref ${r.razorpayPaymentId})` : ''}.`,
                registered ? 'Plan prices include GST.' : 'Supplier not registered under GST; no GST charged.',
                r.convenienceFeePaise > 0
                    ? `The customer also paid UniteFix's convenience fee of ${rs(r.convenienceFeePaise)}, which is UniteFix's own charge and not part of this document (total paid ${rs(r.totalPaise)}).`
                    : null,
            ].filter(Boolean).join(' ');

            const doc = await TaxDocumentService.create(tx, {
                docKind: registered ? 'tax_invoice' : 'bill_of_supply', issuer: 'partner', issuerPartnerId: bp.id,
                seriesKey: `bp-${bp.id}-inv`, prefix: await this.prefixFor(bp.id), letter: '', numberWidth: 4,
                purpose: 'ftth_recharge', supplier, recipient, lines, notes,
            });
            await tx.insert(ftthRechargeReceipts).values({ rechargeId: r.id, documentId: doc.id });
            return doc;
        });
    }

    /** Issue at payment, without ever failing the payment: a miss is issued on first download. */
    static issueQuietly(rechargeId: number) {
        this.ensure(rechargeId).catch(e => logger.warn('[FTTH] Recharge receipt not issued yet', { rechargeId, error: e?.message }));
    }

    private static async prefixFor(bpId: number) {
        const { PartnerSalesService } = await import('./partner-sales.service');
        return PartnerSalesService.prefixFor(bpId);
    }
}
