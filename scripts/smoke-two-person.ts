/**
 * Two-person rule for large payouts: ₹25,000 or more (or past ₹1 lakh in 24
 * hours) needs one staff member's approval and a DIFFERENT one to pay.
 * Technician withdrawals (Cashfree and manual) and partner payouts (staff and
 * automatic). No real money: Cashfree is stubbed, manual payouts are records.
 *
 *   npm run smoke:two-person
 */

import { eq, and, inArray } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, db, cleanupPartners } from './lib/hub-test-kit';
import { users, employees, partnerWallets, withdrawalRequests, businessPartners, payoutApprovals, settlementRuns } from '../shared/schema';
import { CashfreeService } from '../server/services/cashfree.service';
import { SecondApproval, TWO_PERSON_PAISE } from '../server/services/second-approval.service';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerPayouts } from '../server/services/partner-payouts.service';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];
const userIds: number[] = [];
const bpIds: number[] = [];
const withdrawalIds: number[] = [];
const ledgerRows: number[] = [];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

let sent = 0;
(CashfreeService as any).syncEmployeeForPayouts = async () => 'BENE_QA';
(CashfreeService as any).createPayout = async (_b: string, amount: number, id: string) => { sent++; return { id, amount, alreadyExisted: false }; };

async function main() {
    for (const k of ['CASHFREE_VERIFICATION_CLIENT_ID', 'CASHFREE_VERIFICATION_CLIENT_SECRET']) delete process.env[k];
    const { base, close } = await bootServer();
    const api = client(base);
    try {
        const a = await makeSuperAdmin(`${stamp}a`); adminIds.push(a.id);
        const b = await makeSuperAdmin(`${stamp}b`); adminIds.push(b.id);
        const A = (await api.login(a.username, a.password))!;
        const B = (await api.login(b.username, b.password))!;

        // Nothing else paid in the last 24 hours on this test database would
        // skew the day total: count it, and make room if needed.
        const dayBefore = await SecondApproval.paidLast24h();
        check('the rule starts at ₹25,000', TWO_PERSON_PAISE === 2_500_000);

        const [u] = await db.insert(users).values({ phone: `7${String(Date.now()).slice(-9)}`, username: 'QA Two Person', role: 'serviceman', isActive: true, email: `qa.two.${stamp}@example.test` } as any).returning();
        userIds.push(u.id);
        const [e] = await db.insert(employees).values({ userId: u.id, fullName: 'QA Two Person', upiId: 'qa.two@okaxis', bankAccountNumber: '123456789012', bankIfsc: 'HDFC0001234' } as any).returning();
        await db.insert(partnerWallets).values({ partnerId: e.id, balanceAvailable: '0.00', balanceHold: '100000.00', totalEarned: '100000.00' } as any);
        const withdrawal = async (amount: string) => {
            const [w] = await db.insert(withdrawalRequests).values({ partnerId: e.id, amount, method: 'upi', status: 'pending' } as any).returning();
            withdrawalIds.push(w.id); return w;
        };
        const payManually = async (id: number, tok: string) => {
            const fd = new FormData();
            fd.append('proof', new Blob([PNG], { type: 'image/png' }), 'proof.png');
            fd.append('mode', 'upi');
            fd.append('reference', `5${String(Date.now()).slice(-11)}`);
            const r = await fetch(`${base}/api/admin/withdrawals/${id}/approve-manual`, { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, body: fd });
            return { status: r.status, body: await r.json().catch(() => null) };
        };
        const status = async (id: number) => (await db.select().from(withdrawalRequests).where(eq(withdrawalRequests.id, id)))[0].status;

        // ── small: one person, as before ──
        if (dayBefore + 50_000 <= 10_000_000) {
            const small = await withdrawal('500.00');
            const r = await api.post(`/api/admin/withdrawals/${small.id}/approve`, { to: 'upi' }, A);
            check('₹500: one staff member pays it, as before', r.status === 200 && await status(small.id) === 'processing', `${r.status} ${r.body?.error}`);
        } else check('₹500: one staff member pays it, as before (skipped: test DB already paid ₹1 lakh today)', true);

        // ── large, Cashfree ──
        const big = await withdrawal('30000.00');
        const list = await api.get('/api/admin/withdrawals?status=pending', A);
        const row = (list.body?.data ?? []).find((x: any) => x.request?.id === big.id);
        check('the staff list marks ₹30,000 as needing two staff', row?.twoPerson?.needed === true && !row.twoPerson.firstApprovedBy, JSON.stringify(row?.twoPerson));
        let r = await api.post(`/api/admin/withdrawals/${big.id}/approve`, { to: 'upi' }, A);
        check('₹30,000 without a first approval: refused, nothing sent', r.status === 409 && r.body?.code === 'TWO_APPROVALS_NEEDED' && await status(big.id) === 'pending' && sent <= 1, `${r.status} ${r.body?.code}`);
        r = await api.post(`/api/admin/withdrawals/${big.id}/first-approval`, {}, A);
        check('staff A approves (1 of 2)', r.status === 200 && r.body?.data?.created === true, r.body?.message);
        r = await api.post(`/api/admin/withdrawals/${big.id}/first-approval`, {}, A);
        check('…approving again changes nothing', r.status === 200 && r.body?.data?.created === false);
        const sentBefore = sent;
        r = await api.post(`/api/admin/withdrawals/${big.id}/approve`, { to: 'upi' }, A);
        check('staff A can\'t also pay it', r.status === 409 && r.body?.code === 'SAME_APPROVER' && sent === sentBefore && await status(big.id) === 'pending');
        const after = (await api.get('/api/admin/withdrawals?status=pending', B)).body?.data?.find((x: any) => x.request?.id === big.id);
        check('…the list shows who approved first', after?.twoPerson?.firstApprovedBy === a.username, JSON.stringify(after?.twoPerson));
        r = await api.post(`/api/admin/withdrawals/${big.id}/approve`, { to: 'upi' }, B);
        check('staff B pays it through Cashfree', r.status === 200 && sent === sentBefore + 1 && await status(big.id) === 'processing', `${r.status} ${r.body?.error}`);
        const [used] = await db.select().from(payoutApprovals).where(and(eq(payoutApprovals.kind, 'withdrawal'), eq(payoutApprovals.refId, big.id), eq(payoutApprovals.stage, 'first')));
        check('…the approval is used up, by B', !!used?.usedAt && used.usedBy === b.id);

        // ── large, manual: refused before any proof is stored ──
        const big2 = await withdrawal('26000.00');
        r = await payManually(big2.id, A);
        check('manual ₹26,000 without a first approval: refused', r.status === 409 && r.body?.code === 'TWO_APPROVALS_NEEDED' && await status(big2.id) === 'pending');
        await api.post(`/api/admin/withdrawals/${big2.id}/first-approval`, {}, B);
        r = await payManually(big2.id, B);
        check('…the first approver can\'t record the payment', r.status === 409 && r.body?.code === 'SAME_APPROVER');
        r = await payManually(big2.id, A);
        check('…the other staff member can', r.status === 200 && await status(big2.id) === 'completed', `${r.status} ${r.body?.error}`);

        // ── day total ──
        const filler = await db.insert(payoutApprovals).values({ kind: 'withdrawal', refId: -1, amountPaise: Math.max(0, 9_000_000 - (await SecondApproval.paidLast24h())), stage: 'paid', adminId: a.id, createdAt: new Date() }).returning();
        ledgerRows.push(filler[0].id);
        const mid = await withdrawal('15000.00');
        r = await api.post(`/api/admin/withdrawals/${mid.id}/approve`, { to: 'upi' }, A);
        check('₹15,000 when ₹90,000 already went out in 24 hours: needs two staff (over ₹1 lakh)', r.status === 409 && r.body?.code === 'TWO_APPROVALS_NEEDED' && /24 hours/.test(r.body?.error ?? ''), r.body?.error);
        const old = await db.insert(payoutApprovals).values({ kind: 'withdrawal', refId: -1, amountPaise: 1, stage: 'paid', adminId: a.id, createdAt: new Date() }).returning();
        ledgerRows.push(old[0].id);
        await db.update(payoutApprovals).set({ createdAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(payoutApprovals.id, filler[0].id));
        if (await SecondApproval.paidLast24h() + 1_500_000 <= 10_000_000) {
            r = await api.post(`/api/admin/withdrawals/${mid.id}/approve`, { to: 'upi' }, A);
            check('…payouts older than 24 hours no longer count', r.status === 200, `${r.status} ${r.body?.error}`);
        }

        // ── partner payouts ──
        const [bp] = await db.insert(businessPartners).values({
            partnerCode: `QA-T${stamp}`.slice(0, 20), legalName: 'QA Two Person Pvt Ltd', displayName: 'QA Two', contactPhone: '9000000001', contactEmail: `qa.two.bp.${stamp}@example.test`,
            status: 'active', bankAccountNumber: '999900001111', bankIfsc: 'HDFC0000009', bankStatus: 'verified', beneficiaryName: 'QA Two',
        } as any).returning();
        bpIds.push(bp.id);
        await BusinessPartnerService.appendLedger(db as any, { businessPartnerId: bp.id, entryType: 'marketplace_sale' as any, amountPaise: -4_000_000, description: 'QA sale' });
        r = await api.post(`/api/admin/hub/partners/${bp.id}/payouts/pay-now`, { method: 'manual', reference: 'UTRQA2P1' }, A);
        check('partner ₹40,000 "Pay now" without a first approval: refused', r.status === 409 && r.body?.code === 'TWO_APPROVALS_NEEDED', `${r.status} ${r.body?.message}`);
        const st = (await api.get(`/api/admin/hub/partners/${bp.id}/payouts/two-person`, A)).body?.data;
        check('…the partner page shows it needs two staff', st?.needed === true && !st.firstApprovedBy);
        r = await api.post(`/api/admin/hub/partners/${bp.id}/payouts/first-approval`, {}, A);
        check('staff A approves (1 of 2)', r.status === 200, r.body?.message);
        r = await api.post(`/api/admin/hub/partners/${bp.id}/payouts/pay-now`, { method: 'manual', reference: 'UTRQA2P1' }, A);
        check('…and can\'t also pay it', r.status === 409 && r.body?.code === 'SAME_APPROVER');
        r = await api.post(`/api/admin/hub/partners/${bp.id}/payouts/pay-now`, { method: 'manual', reference: 'UTRQA2P1' }, B);
        const runs = await db.select().from(settlementRuns).where(eq(settlementRuns.businessPartnerId, bp.id));
        check('staff B pays it', r.status === 200 && runs.some(x => x.status === 'paid'), `${r.status} ${r.body?.message}`);

        await BusinessPartnerService.appendLedger(db as any, { businessPartnerId: bp.id, entryType: 'marketplace_sale' as any, amountPaise: -3_000_000, description: 'QA sale 2' });
        await db.update(businessPartners).set({ payoutAutoLimitPaise: 10_000_000 } as any).where(eq(businessPartners.id, bp.id));
        let code = '';
        try { await PartnerPayouts.pay(null, bp.id, { method: 'manual', reference: 'UTRQA2P2' }, 'schedule'); } catch (x: any) { code = x?.code; }
        const waiting = await db.select().from(settlementRuns).where(and(eq(settlementRuns.businessPartnerId, bp.id), eq(settlementRuns.status, 'draft')));
        check('an automatic ₹30,000 payout doesn\'t go out (even under a high auto limit); it waits for staff as a draft', code === 'TWO_APPROVALS_NEEDED' && waiting.length === 1, code);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const uids = userIds.join(',') || '0';
    const wids = withdrawalIds.join(',') || '0';
    const bps = bpIds.join(',') || '0';
    await cleanupPartners(bpIds, adminIds, [
        `DELETE FROM payout_approvals WHERE (kind = 'withdrawal' AND ref_id IN (${wids})) OR (kind = 'partner_payout' AND ref_id IN (${bps})) OR id IN (${ledgerRows.join(',') || 0})`,
        `DELETE FROM withdrawal_requests WHERE id IN (${wids})`,
        `DELETE FROM wallet_transactions_v2 WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM wallet_transactions WHERE provider_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM audit_logs WHERE entity_type = 'withdrawal' AND entity_id IN (${wids})`,
        `DELETE FROM audit_logs WHERE entity_type = 'business_partner' AND entity_id IN (${bps})`,
        `DELETE FROM audit_logs WHERE changed_by IN (${adminIds.join(',') || '0'})`,
        `DELETE FROM partner_payout_requests WHERE business_partner_id IN (${bps})`,
        `DELETE FROM partner_wallets WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM employees WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
        // Payout entries other test suites left for rows they already deleted (test database only).
        `DELETE FROM payout_approvals WHERE kind = 'withdrawal' AND ref_id > 0 AND ref_id NOT IN (SELECT id FROM withdrawal_requests)`,
        `DELETE FROM payout_approvals WHERE kind = 'partner_payout' AND ref_id NOT IN (SELECT id FROM business_partners)`,
    ]);
    process.exit(summary());
});
