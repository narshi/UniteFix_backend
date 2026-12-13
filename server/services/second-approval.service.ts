/**
 * Two-person rule for large payouts.
 *
 * One staff account (stolen, or misused) must not be able to move a large sum
 * alone. A payout needs a first approval by one staff member and the actual
 * payment by a DIFFERENT one when:
 *   - it is PAYOUT_TWO_PERSON_RUPEES (25,000) or more, or
 *   - with it, the payouts of the last 24 hours pass PAYOUT_TWO_PERSON_DAY_RUPEES
 *     (1,00,000).
 * Automatic partner payouts never go out above the rule: they wait for staff.
 *
 * A first approval is for one payout and one amount, lasts 24 hours, and is
 * used once. Every payout is entered in payout_approvals (stage 'paid') so the
 * 24-hour total is known. Times are written by the server (JS Dates) and
 * compared with JS Dates, so the database's time zone doesn't matter.
 */

import { and, desc, eq, gt, isNull, isNotNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { payoutApprovals, adminUsers } from '@shared/schema';
import { recordAudit } from '../lib/audit';

export const TWO_PERSON_PAISE = Math.round(Number(process.env.PAYOUT_TWO_PERSON_RUPEES ?? 25_000) * 100);
export const TWO_PERSON_DAY_PAISE = Math.round(Number(process.env.PAYOUT_TWO_PERSON_DAY_RUPEES ?? 100_000) * 100);
const DAY_MS = 24 * 3_600_000;

export type PayoutKind = 'withdrawal' | 'partner_payout';

export class ApprovalError extends Error {
    constructor(message: string, public code: 'TWO_APPROVALS_NEEDED' | 'SAME_APPROVER' | 'APPROVAL_NOT_NEEDED', public status = 409, public extra: Record<string, unknown> = {}) { super(message); }
}

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`;

async function nameOf(adminId: number | null | undefined) {
    if (!adminId) return 'another staff member';
    const [a] = await db.select({ username: adminUsers.username }).from(adminUsers).where(eq(adminUsers.id, adminId)).limit(1);
    return a?.username || `staff #${adminId}`;
}

export class SecondApproval {
    /** Payouts entered in the last 24 hours (paise). */
    static async paidLast24h(now = new Date()) {
        const [r] = await db.select({ total: sql<string>`coalesce(sum(${payoutApprovals.amountPaise}), 0)` }).from(payoutApprovals)
            .where(and(eq(payoutApprovals.stage, 'paid'), gt(payoutApprovals.createdAt, new Date(now.getTime() - DAY_MS))));
        return Number(r?.total ?? 0);
    }

    /** Why this payout needs two people, or null. */
    static async reason(amountPaise: number, now = new Date()): Promise<string | null> {
        if (!(amountPaise > 0)) return null;
        if (amountPaise >= TWO_PERSON_PAISE) return `${rupees(amountPaise)} is ${rupees(TWO_PERSON_PAISE)} or more`;
        const day = await this.paidLast24h(now);
        if (day + amountPaise > TWO_PERSON_DAY_PAISE) return `with it, payouts in the last 24 hours would be ${rupees(day + amountPaise)}, over ${rupees(TWO_PERSON_DAY_PAISE)}`;
        return null;
    }

    private static async openFirst(kind: PayoutKind, refId: number, amountPaise: number, now = new Date()) {
        const [row] = await db.select().from(payoutApprovals).where(and(
            eq(payoutApprovals.kind, kind), eq(payoutApprovals.refId, refId), eq(payoutApprovals.stage, 'first'),
            eq(payoutApprovals.amountPaise, amountPaise), isNull(payoutApprovals.usedAt), gt(payoutApprovals.createdAt, new Date(now.getTime() - DAY_MS)),
        )).orderBy(desc(payoutApprovals.id)).limit(1);
        return row ?? null;
    }

    /** What staff see on the payout: does it need two people, and who approved first. */
    static async state(kind: PayoutKind, refId: number, amountPaise: number) {
        const why = await this.reason(amountPaise);
        if (!why) return { needed: false as const };
        const first = await this.openFirst(kind, refId, amountPaise);
        return { needed: true as const, reason: why, firstApprovedBy: first ? await nameOf(first.adminId) : null, firstApprovedById: first?.adminId ?? null, firstApprovedAt: first?.createdAt ?? null };
    }

    /** Staff member A: "I've checked this one." */
    static async approveFirst(kind: PayoutKind, refId: number, amountPaise: number, adminId: number) {
        const why = await this.reason(amountPaise);
        if (!why) throw new ApprovalError('This payout doesn\'t need a second person; pay it as usual.', 'APPROVAL_NOT_NEEDED');
        const open = await this.openFirst(kind, refId, amountPaise);
        if (open) {
            return { created: false, by: await nameOf(open.adminId), mine: open.adminId === adminId,
                message: open.adminId === adminId ? 'You have already approved this. A different staff member now makes the payment.' : `Already approved by ${await nameOf(open.adminId)}. You can make the payment.` };
        }
        await db.insert(payoutApprovals).values({ kind, refId, amountPaise, stage: 'first', adminId, createdAt: new Date() });
        await recordAudit({ entityType: kind === 'withdrawal' ? 'withdrawal' : 'business_partner', entityId: refId, action: 'payout_first_approval', changedBy: adminId, metadata: { amountPaise, reason: why } });
        return { created: true, by: await nameOf(adminId), mine: true, message: `Approved (1 of 2): ${why}, so a different staff member must make the payment.` };
    }

    /**
     * Staff member B, about to pay: allowed if not needed, or if someone else
     * approved first (used up here, once). Otherwise ApprovalError.
     */
    static async authorize(kind: PayoutKind, refId: number, amountPaise: number, adminId: number | null, opts: { consume?: boolean } = {}) {
        // The same payout already passed the rule (a failed Cashfree transfer, reopened): no new approval.
        if (kind === 'withdrawal' && await this.alreadyApproved(kind, refId)) return { twoPerson: false as const };
        const why = await this.reason(amountPaise);
        if (!why) return { twoPerson: false as const };
        if (adminId == null) throw new ApprovalError(`Waiting for staff: ${why}.`, 'TWO_APPROVALS_NEEDED');
        const open = await this.openFirst(kind, refId, amountPaise);
        if (!open) throw new ApprovalError(`This payout needs two staff members (${why}). Approve it first (1 of 2); then a different staff member pays it.`, 'TWO_APPROVALS_NEEDED', 409, { reason: why });
        if (open.adminId === adminId) throw new ApprovalError(`You gave the first approval, so a different staff member must make this payment.`, 'SAME_APPROVER', 409, { reason: why });
        if (opts.consume === false) return { twoPerson: true as const, firstBy: open.adminId, approvalId: open.id };
        const [used] = await db.update(payoutApprovals).set({ usedAt: new Date(), usedBy: adminId })
            .where(and(eq(payoutApprovals.id, open.id), isNull(payoutApprovals.usedAt))).returning();
        if (!used) throw new ApprovalError('Someone else is paying this right now.', 'TWO_APPROVALS_NEEDED');
        return { twoPerson: true as const, firstBy: open.adminId, approvalId: open.id };
    }

    /** The payout didn't happen after all (claim released): the first approval can be used again. */
    static async release(approvalId: number | undefined) {
        if (approvalId) await db.update(payoutApprovals).set({ usedAt: null, usedBy: null }).where(eq(payoutApprovals.id, approvalId));
    }

    /** Did this payout already pass the two-person rule (a retry of the same payout)? */
    static async alreadyApproved(kind: PayoutKind, refId: number) {
        const [r] = await db.select({ id: payoutApprovals.id }).from(payoutApprovals)
            .where(and(eq(payoutApprovals.kind, kind), eq(payoutApprovals.refId, refId), eq(payoutApprovals.stage, 'first'), isNotNull(payoutApprovals.usedAt))).limit(1);
        return !!r;
    }

    /** Enter a payout that went out (counts toward the 24-hour total). */
    static async recordPaid(kind: PayoutKind, refId: number, amountPaise: number, adminId: number | null) {
        await db.insert(payoutApprovals).values({ kind, refId, amountPaise, stage: 'paid', adminId, createdAt: new Date() });
    }
}
