/**
 * Changing the bank account a partner's settlements go to.
 *
 * Once a partner is approved with a verified account, the Hub no longer lets
 * them edit it: a stolen Hub password must not be able to redirect a payout.
 * Instead they REQUEST a change — new account, the reason, and proof (a
 * cancelled cheque, passbook page or bank statement in the account holder's
 * name). The account is checked with the bank automatically where that is
 * configured; a super admin then matches the proof and approves, and only
 * then does business_partners change. Rejected and cancelled requests change
 * nothing. One open request per partner; every step is audited.
 */

import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { businessPartners, partnerBankChangeRequests } from '@shared/schema';
import { BusinessPartnerService } from './business-partner.service';
import { HubError, PartnerHubService } from './partner-hub.service';
import { verifyBankAccount } from './kyc.service';
import { withTransaction } from '../lib/transaction';
import logger from '../lib/logger';
import { piiOf, piiSet, samePii } from '../lib/pii-fields';

type Row = typeof partnerBankChangeRequests.$inferSelect;
const last4 = (a: string | null | undefined) => (a ? a.slice(-4) : null);

/** What the partner sees: never the full account number back. */
export function partnerView(r: Row) {
    return {
        id: r.id, status: r.status, beneficiaryName: r.beneficiaryName, last4: last4(piiOf(r, 'accountNumber')), ifsc: r.ifsc,
        reason: r.reason, checkStatus: r.checkStatus, decisionNote: r.decisionNote, createdAt: r.createdAt, decidedAt: r.decidedAt,
    };
}

/** What staff see: the full number, to match against the proof. */
export function adminView(r: Row) {
    return { ...partnerView(r), accountNumber: piiOf(r, 'accountNumber'), proofUrl: r.proofUrl, proofFileName: r.proofFileName, checkNameAtBank: r.checkNameAtBank, previousLast4: r.previousLast4, previousIfsc: r.previousIfsc };
}

export class PartnerBankChangeService {

    static async latestFor(bpId: number, limit = 5) {
        return db.select().from(partnerBankChangeRequests).where(eq(partnerBankChangeRequests.businessPartnerId, bpId))
            .orderBy(desc(partnerBankChangeRequests.id)).limit(limit);
    }

    /** Partner ids with a request waiting, for the admin list. */
    static async pendingPartnerIds(bpIds: number[]): Promise<Set<number>> {
        if (!bpIds.length) return new Set();
        const rows = await db.select({ id: partnerBankChangeRequests.businessPartnerId }).from(partnerBankChangeRequests)
            .where(and(inArray(partnerBankChangeRequests.businessPartnerId, bpIds), eq(partnerBankChangeRequests.status, 'pending')));
        return new Set(rows.map(r => r.id));
    }

    static async request(bpId: number, adminUserId: number | null, input: {
        beneficiaryName: string; accountNumber: string; ifsc: string; reason: string;
        proof: { url: string; fileName: string | null };
    }) {
        const bp = await BusinessPartnerService.byId(bpId);
        if (!bp) throw new HubError('Not found', 'NOT_FOUND', 404);
        if (!bp.approvedAt) throw new HubError('Your application is still open: add or change your bank account in Onboarding.', 'USE_ONBOARDING', 409);
        const name = input.beneficiaryName.trim();
        const acct = input.accountNumber.replace(/\s+/g, '');
        const ifsc = input.ifsc.trim().toUpperCase();
        const reason = input.reason.trim();
        if (name.length < 3) throw new HubError('Enter the account holder\'s name as the bank has it.', 'BAD_NAME');
        if (!/^\d{9,18}$/.test(acct)) throw new HubError('Account number must be 9 to 18 digits.', 'BAD_ACCOUNT');
        if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new HubError('IFSC must be 4 letters, a zero, then 6 letters or digits.', 'BAD_IFSC');
        if (reason.length < 5) throw new HubError('Say why the account is changing (for example, "moved to our new current account").', 'REASON_REQUIRED');
        if (samePii(piiOf(bp, 'bankAccountNumber'), acct) && bp.bankIfsc === ifsc) throw new HubError('That is already your account. Nothing to change.', 'SAME_ACCOUNT', 409);
        const [open] = await db.select({ id: partnerBankChangeRequests.id }).from(partnerBankChangeRequests)
            .where(and(eq(partnerBankChangeRequests.businessPartnerId, bpId), eq(partnerBankChangeRequests.status, 'pending'))).limit(1);
        if (open) throw new HubError('You already have a request waiting. Cancel it first to send a different one.', 'ALREADY_OPEN', 409);

        // Checked with the bank now, so staff see the result next to the proof.
        const check = await verifyBankAccount({ accountNumber: acct, ifsc, name });
        try {
            const [row] = await db.insert(partnerBankChangeRequests).values({
                businessPartnerId: bpId, beneficiaryName: name, accountNumber: acct, ...piiSet('accountNumber', acct), ifsc, reason: reason.slice(0, 500),
                proofUrl: input.proof.url, proofFileName: input.proof.fileName?.slice(0, 160) ?? null,
                checkStatus: check.status, checkNameAtBank: check.status === 'verified' ? check.nameAtBank : null,
                checkReference: 'reference' in check ? check.reference : null,
                previousLast4: last4(piiOf(bp, 'bankAccountNumber')), previousIfsc: bp.bankIfsc,
                requestedByAdminUserId: adminUserId,
            }).returning();
            logger.info(`[HUB] Bank change requested by partner #${bpId} (request #${row.id}, check ${check.status})`);
            return { row, check };
        } catch (e: any) {
            if (e?.code === '23505') throw new HubError('You already have a request waiting. Cancel it first to send a different one.', 'ALREADY_OPEN', 409);
            throw e;
        }
    }

    static async cancel(bpId: number, id: number) {
        const [row] = await db.update(partnerBankChangeRequests).set({ status: 'cancelled', decidedAt: new Date(), decisionNote: 'Cancelled by the partner' })
            .where(and(eq(partnerBankChangeRequests.id, id), eq(partnerBankChangeRequests.businessPartnerId, bpId), eq(partnerBankChangeRequests.status, 'pending'))).returning();
        if (!row) throw new HubError('No waiting request to cancel.', 'NOT_OPEN', 409);
        return row;
    }

    /**
     * Staff approve: the new account becomes the payout account, verified on
     * the strength of the proof staff matched (noted on the partner), and the
     * Payouts beneficiary is re-registered on the next settlement.
     */
    static async approve(bpId: number, id: number, adminId: number, note: string) {
        const n = note.trim();
        if (n.length < 3) throw new HubError('Note how you checked it, e.g. "cancelled cheque matched, name and number".', 'NOTE_REQUIRED');
        return withTransaction(async (tx: any) => {
            const [req] = await tx.update(partnerBankChangeRequests).set({ status: 'approved', decidedByAdminId: adminId, decidedAt: new Date(), decisionNote: n.slice(0, 500) })
                .where(and(eq(partnerBankChangeRequests.id, id), eq(partnerBankChangeRequests.businessPartnerId, bpId), eq(partnerBankChangeRequests.status, 'pending'))).returning();
            if (!req) throw new HubError('This request is no longer waiting.', 'NOT_OPEN', 409);
            const [bp] = await tx.update(businessPartners).set({
                beneficiaryName: req.beneficiaryName, ...piiSet('bankAccountNumber', piiOf(req, 'accountNumber')), bankIfsc: req.ifsc,
                bankStatus: 'verified', bankVerifiedAt: new Date(),
                bankVerificationRef: `change #${req.id}: ${n}`.slice(0, 120),
                bankHolderNameAtBank: req.checkNameAtBank,
                cashfreeBeneId: null,
                updatedAt: new Date(),
            }).where(eq(businessPartners.id, bpId)).returning();
            return { request: req as Row, partner: bp };
        }).then(async (r) => {
            // The proof becomes the partner's bank document on file (the old one is kept, superseded).
            try {
                const doc = await PartnerHubService.addDocument(bpId, { docType: 'bank_proof', fileUrl: r.request.proofUrl, fileName: r.request.proofFileName, mimeType: null, uploadedBy: r.request.requestedByAdminUserId ?? adminId });
                await PartnerHubService.reviewDocument(doc.id, 'verified', `Bank change #${r.request.id} approved`, adminId);
            } catch (e: any) { logger.warn('[HUB] Bank proof not filed', { requestId: r.request.id, error: e?.message }); }
            logger.info(`[HUB] Bank change #${r.request.id} for partner #${bpId} approved by admin #${adminId}`);
            return r;
        });
    }

    static async reject(bpId: number, id: number, adminId: number, note: string) {
        const n = note.trim();
        if (n.length < 3) throw new HubError('Say why, so the partner can fix it.', 'NOTE_REQUIRED');
        const [row] = await db.update(partnerBankChangeRequests).set({ status: 'rejected', decidedByAdminId: adminId, decidedAt: new Date(), decisionNote: n.slice(0, 500) })
            .where(and(eq(partnerBankChangeRequests.id, id), eq(partnerBankChangeRequests.businessPartnerId, bpId), eq(partnerBankChangeRequests.status, 'pending'))).returning();
        if (!row) throw new HubError('This request is no longer waiting.', 'NOT_OPEN', 409);
        return row;
    }
}
