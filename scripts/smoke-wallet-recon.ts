/**
 * Wallet reconciliation and the hourly hold release.
 *  1. The release job now writes a 'release' ledger row (before/after balances),
 *     so a release no longer breaks the ledger chain; still moves money once.
 *  2. Old releases with no row (before the fix) are recognised as a missing
 *     record, not drift (UNRECORDED_RELEASE, info), and the scan carries on.
 *  3. A gap nothing explains is still a critical LEDGER_BREAK, with dates.
 *  4. GET /api/admin/security/wallet-recon: super admin only, full report.
 * Local database only; cleans up after itself.
 *
 *   npm run smoke:wallet-recon
 */

import { eq, sql } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { users, employees, partnerWallets, walletTransactionsV2 } from '../shared/schema';
import { releaseHeldWalletFunds } from '../server/services/task_queues';
import { reconcileWallets } from '../server/services/wallet-reconciliation.service';

const stamp = Date.now().toString(36);
const userIds: number[] = [], empIds: number[] = [];
let adminId = 0;
const ago = (h: number) => new Date(Date.now() - h * 3600_000);

async function partner(name: string, hold: string, available: string) {
    const [u] = await db.insert(users).values({ phone: `8${String(Date.now() + userIds.length).slice(-9)}`, username: name, role: 'serviceman', isActive: true } as any).returning();
    userIds.push(u.id);
    const [e] = await db.insert(employees).values({ userId: u.id, fullName: name, documentVerificationStatus: 'verified', isActive: true } as any).returning();
    empIds.push(e.id);
    await db.insert(partnerWallets).values({ partnerId: e.id, balanceHold: hold, balanceAvailable: available } as any);
    return e.id;
}
const row = (pid: number, n: string, type: string, amount: string, a: [string, string], h: [string, string], at: Date, extra: Record<string, unknown> = {}) =>
    db.insert(walletTransactionsV2).values({
        transactionId: `QA-RC-${stamp}-${pid}-${n}`, partnerId: pid, transactionType: type, amount,
        balanceAvailableBefore: a[0], balanceAvailableAfter: a[1], balanceHoldBefore: h[0], balanceHoldAfter: h[1],
        createdAt: at, description: 'QA recon', ...extra,
    } as any).returning();
const codes = (r: Awaited<ReturnType<typeof reconcileWallets>>) => (r.reports[0]?.issues ?? []).map(i => i.code);

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    try {
        // ── 1. a release today writes its row ──
        const p1 = await partner(`QA Recon One ${stamp}`, '300.00', '50.00');
        const [h1] = await row(p1, 'h1', 'hold_credit', '300.00', ['50.00', '50.00'], ['0.00', '300.00'], ago(30), { isReleased: false, releaseDate: ago(1) });
        await Promise.all([releaseHeldWalletFunds(), releaseHeldWalletFunds()]);
        const [w1] = await db.select().from(partnerWallets).where(eq(partnerWallets.partnerId, p1));
        check('the release moves ₹300 from held to available, once', Number(w1.balanceAvailable) === 350 && Number(w1.balanceHold) === 0, JSON.stringify({ a: w1.balanceAvailable, h: w1.balanceHold }));
        const rel = await db.select().from(walletTransactionsV2).where(eq(walletTransactionsV2.parentTransactionId, h1.id));
        check('…and writes exactly one release row for it', rel.length === 1 && rel[0].transactionType === 'release', `${rel.length}`);
        check('…with the balances before and after', Number(rel[0]?.balanceAvailableBefore) === 50 && Number(rel[0]?.balanceAvailableAfter) === 350
            && Number(rel[0]?.balanceHoldBefore) === 300 && Number(rel[0]?.balanceHoldAfter) === 0, JSON.stringify(rel[0]));
        const [h1now] = await db.select().from(walletTransactionsV2).where(eq(walletTransactionsV2.id, h1.id));
        check('…and stamps when the hold was released', h1now.isReleased === true && h1now.releasedAt != null);
        // A later entry continues from the release row: no break.
        await row(p1, 'w1', 'withdraw_upi', '100.00', ['350.00', '250.00'], ['0.00', '0.00'], new Date());
        await db.update(partnerWallets).set({ balanceAvailable: '250.00' }).where(eq(partnerWallets.partnerId, p1));
        const r1 = await reconcileWallets(p1);
        check('a wallet released by the job now reconciles cleanly', r1.reports.length === 0, JSON.stringify(r1.reports[0]?.issues));

        // ── 2. old releases with no row: recognised, not drift ──
        const p2 = await partner(`QA Recon Two ${stamp}`, '0.00', '320.00');
        await row(p2, 'a', 'hold_credit', '120.00', ['0.00', '0.00'], ['0.00', '120.00'], ago(100), { isReleased: true, releaseDate: ago(90) });
        await row(p2, 'b', 'hold_credit', '80.00', ['0.00', '0.00'], ['120.00', '200.00'], ago(95), { isReleased: true, releaseDate: ago(85) });
        // Both released by the old job (no rows); the next entry starts at 200.
        await row(p2, 'c', 'adjustment', '150.00', ['200.00', '350.00'], ['0.00', '0.00'], ago(50));
        await row(p2, 'd', 'hold_credit', '20.00', ['350.00', '350.00'], ['0.00', '20.00'], ago(40), { isReleased: true, releaseDate: ago(30) });
        await row(p2, 'e', 'withdraw_upi', '50.00', ['370.00', '320.00'], ['0.00', '0.00'], ago(10));
        const r2 = await reconcileWallets(p2);
        check('two old unrecorded releases (₹200) explain the first gap, one (₹20) the second', JSON.stringify(codes(r2)) === '["UNRECORDED_RELEASE"]', JSON.stringify(r2.reports[0]?.issues));
        check('…reported as info, so the 6-hourly alert stays quiet for this wallet', r2.reports[0]?.issues.every(i => i.severity === 'info') === true
            && /3 releases of held earnings \(₹220\.00\)/.test(r2.reports[0]?.issues[0]?.detail ?? ''), r2.reports[0]?.issues[0]?.detail);

        // ── 3. real drift is still critical, after an explained gap ──
        const p3 = await partner(`QA Recon Three ${stamp}`, '0.00', '900.00');
        await row(p3, 'a', 'hold_credit', '100.00', ['0.00', '0.00'], ['0.00', '100.00'], ago(100), { isReleased: true, releaseDate: ago(90) });
        await row(p3, 'b', 'adjustment', '10.00', ['100.00', '110.00'], ['0.00', '0.00'], ago(60));   // gap 100: explained
        const [c3] = await row(p3, 'c', 'withdraw_upi', '10.00', ['899.00', '889.00'], ['0.00', '0.00'], ago(20)); // gap 789: nothing explains it
        const r3 = await reconcileWallets(p3);
        const lb = r3.reports[0]?.issues.find(i => i.code === 'LEDGER_BREAK');
        check('an unexplained ₹789 gap is still a critical LEDGER_BREAK', lb?.severity === 'critical' && lb?.diff === '+₹789.00', JSON.stringify(r3.reports[0]?.issues));
        check('…naming the entry and its date', !!lb && lb.detail.includes(`#${c3.id}`) && /\d{4}-\d{2}-\d{2}/.test(lb.detail), lb?.detail);
        check('…while the explained ₹100 before it is reported as a missing record', codes(r3).includes('UNRECORDED_RELEASE'));
        // A gap that only partly matches releases is not explained.
        const p4 = await partner(`QA Recon Four ${stamp}`, '0.00', '105.00');
        await row(p4, 'a', 'hold_credit', '100.00', ['0.00', '0.00'], ['0.00', '100.00'], ago(100), { isReleased: true, releaseDate: ago(90) });
        await row(p4, 'b', 'adjustment', '0.00', ['105.00', '105.00'], ['0.00', '0.00'], ago(60));
        const r4 = await reconcileWallets(p4);
        check('a gap of ₹105 against a ₹100 release is not waved through', JSON.stringify(codes(r4)) === '["LEDGER_BREAK"]', JSON.stringify(r4.reports[0]?.issues));
        // A release due only after the gap cannot explain it.
        const p5 = await partner(`QA Recon Five ${stamp}`, '0.00', '100.00');
        await row(p5, 'a', 'hold_credit', '100.00', ['0.00', '0.00'], ['0.00', '100.00'], ago(100), { isReleased: true, releaseDate: ago(5) });
        await row(p5, 'b', 'adjustment', '0.00', ['0.00', '0.00'], ['0.00', '0.00'], ago(60));
        await row(p5, 'c', 'adjustment', '0.00', ['100.00', '100.00'], ['0.00', '0.00'], ago(50));
        const r5 = await reconcileWallets(p5);
        check('a release not yet due at the gap does not explain it', codes(r5).includes('LEDGER_BREAK'), JSON.stringify(r5.reports[0]?.issues));
        // Drift after the last entry: the wallet itself closes the chain.
        const p6 = await partner(`QA Recon Six ${stamp}`, '0.00', '250.00');
        await row(p6, 'a', 'adjustment', '200.00', ['0.00', '200.00'], ['0.00', '0.00'], ago(20));
        const r6 = await reconcileWallets(p6);
        const tail = r6.reports[0]?.issues.find(i => i.code === 'LEDGER_BREAK');
        check('a wallet ₹50 above its last entry is a LEDGER_BREAK against the current balance', tail?.diff === '+₹50.00' && /current balance/.test(tail?.detail ?? ''), JSON.stringify(r6.reports[0]?.issues));
        const p7 = await partner(`QA Recon Seven ${stamp}`, '0.00', '300.00');
        await row(p7, 'a', 'adjustment', '200.00', ['0.00', '200.00'], ['0.00', '0.00'], ago(50));
        await row(p7, 'b', 'hold_credit', '100.00', ['200.00', '200.00'], ['0.00', '100.00'], ago(40), { isReleased: true, releaseDate: ago(30) });
        const r7 = await reconcileWallets(p7);
        check('…but an old unrecorded release after the last entry explains it (info only)', JSON.stringify(codes(r7)) === '["UNRECORDED_RELEASE"]', JSON.stringify(r7.reports[0]?.issues));

        // ── 3b. held money from a dispute ──
        // Opened: ₹243.30 of released earning back on hold (dispute_hold), not settled yet.
        const p8 = await partner(`QA Recon Eight ${stamp}`, '243.30', '0.00');
        await row(p8, 'a', 'adjustment', '243.30', ['0.00', '243.30'], ['0.00', '0.00'], ago(50));
        await row(p8, 'b', 'dispute_hold', '243.30', ['243.30', '0.00'], ['0.00', '243.30'], ago(40));
        const r8 = await reconcileWallets(p8);
        check('money on hold for an open dispute is expected, not a HOLD_MISMATCH', r8.reports.length === 0, JSON.stringify(r8.reports[0]?.issues));
        // Open dispute plus something extra: the extra is still caught.
        const p10 = await partner(`QA Recon Ten ${stamp}`, '252.30', '0.00');
        await row(p10, 'a', 'adjustment', '243.30', ['0.00', '243.30'], ['0.00', '0.00'], ago(50));
        await row(p10, 'b', 'dispute_hold', '243.30', ['243.30', '0.00'], ['0.00', '243.30'], ago(40));
        const r10 = await reconcileWallets(p10);
        const hm10 = r10.reports[0]?.issues.find(i => i.code === 'HOLD_MISMATCH');
        check('…and ₹9 held beyond an open dispute is still flagged', hm10?.diff === '+₹9.00' && /open dispute holds \(₹243\.30\)/.test(hm10?.detail ?? ''), JSON.stringify(r10.reports[0]?.issues));

        // ── 3b. below zero: a cash-job fee debt is owed money, not drift ──
        const p11 = await partner(`QA Recon Eleven ${stamp}`, '0.00', '-60.00');
        await row(p11, 'a', 'hold_credit', '20.00', ['0.00', '0.00'], ['0.00', '20.00'], ago(60), { isReleased: false, releaseDate: new Date(Date.now() + 86_400_000) });
        await row(p11, 'b', 'commission_deduction', '54.24', ['0.00', '-54.24'], ['20.00', '20.00'], ago(50));
        await row(p11, 'c', 'commission_deduction', '25.76', ['-54.24', '-80.00'], ['20.00', '20.00'], ago(40));
        await row(p11, 'd', 'release', '20.00', ['-80.00', '-60.00'], ['20.00', '0.00'], ago(30));
        await db.execute(sql`UPDATE wallet_transactions_v2 SET is_released = true WHERE partner_id = ${p11} AND transaction_type = 'hold_credit'`);
        const i11 = (await reconcileWallets(p11)).reports[0]?.issues ?? [];
        check('cash-job fees below zero: CASH_FEE_OWED, information only', i11.length === 1 && i11[0].code === 'CASH_FEE_OWED' && i11[0].severity === 'info'
            && /Owes UniteFix ₹60\.00 from cash-job fees \(2 entries\)/.test(i11[0].detail), JSON.stringify(i11));

        const p12 = await partner(`QA Recon Twelve ${stamp}`, '0.00', '-30.00');
        await row(p12, 'a', 'commission_deduction', '10.00', ['0.00', '-10.00'], ['0.00', '0.00'], ago(50));
        await row(p12, 'b', 'adjustment', '20.00', ['-10.00', '-30.00'], ['0.00', '0.00'], ago(40));
        const i12 = (await reconcileWallets(p12)).reports[0]?.issues ?? [];
        check('…but a step below zero that is not a cash-job fee stays NEGATIVE_BALANCE, critical', i12.some(i => i.code === 'NEGATIVE_BALANCE' && i.severity === 'critical')
            && !i12.some(i => i.code === 'CASH_FEE_OWED'), JSON.stringify(i12));

        const p13 = await partner(`QA Recon Thirteen ${stamp}`, '0.00', '-90.00');
        await row(p13, 'a', 'commission_deduction', '54.24', ['0.00', '-54.24'], ['0.00', '0.00'], ago(50));
        const i13 = (await reconcileWallets(p13)).reports[0]?.issues ?? [];
        check('…and a cash-job fee with a broken chain behind it stays critical', i13.some(i => i.code === 'LEDGER_BREAK') && i13.some(i => i.code === 'NEGATIVE_BALANCE')
            && !i13.some(i => i.code === 'CASH_FEE_OWED'), JSON.stringify(i13));

        const p14 = await partner(`QA Recon Fourteen ${stamp}`, '-5.00', '-54.24');
        await row(p14, 'a', 'commission_deduction', '54.24', ['0.00', '-54.24'], ['0.00', '0.00'], ago(50));
        const i14 = (await reconcileWallets(p14)).reports[0]?.issues ?? [];
        check('…and a negative hold is always critical', i14.some(i => i.code === 'NEGATIVE_BALANCE' && i.severity === 'critical'), JSON.stringify(i14));

        // ── 4. the admin view ──
        const sa = await makeSuperAdmin(stamp); adminId = sa.id;
        const S = await api.login(sa.username, sa.password);
        const lg = await api.get(`/api/admin/security/wallet-ledger?partnerId=${p11}`, S);
        const lgBody = JSON.stringify(lg.body ?? {});
        check('super admin: GET wallet-ledger gives the wallet and its rows, oldest first', lg.status === 200 && lg.body?.data?.wallet?.balance_available === '-60.00'
            && lg.body.data.v2.length === 4 && lg.body.data.v2[0].type === 'hold_credit' && Array.isArray(lg.body.data.v1), `${lg.status} ${lgBody.slice(0, 200)}`);
        check('…with no phone, bank details or metadata', !/phone|bank|metadata/i.test(lgBody), lgBody.slice(0, 200));
        check('…refuses without a sign-in, and needs a partnerId', (await api.get(`/api/admin/security/wallet-ledger?partnerId=${p11}`, null as any)).status === 401
            && (await api.get('/api/admin/security/wallet-ledger', S)).status === 400);
        const v = await api.get(`/api/admin/security/wallet-recon?partnerId=${p3}`, S);
        check('super admin: GET wallet-recon gives the full report for one wallet', v.status === 200 && v.body?.data?.walletsChecked === 1
            && v.body.data.reports[0]?.issues?.some((i: any) => i.code === 'LEDGER_BREAK' && i.detail.includes(`#${c3.id}`)), `${v.status} ${JSON.stringify(v.body).slice(0, 200)}`);
        check('…and refuses without a sign-in', (await api.get('/api/admin/security/wallet-recon', null as any)).status === 401);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    for (const id of empIds) {
        await db.execute(sql`DELETE FROM notifications WHERE user_id IN (SELECT user_id FROM employees WHERE id = ${id})`);
        await db.execute(sql`DELETE FROM wallet_transactions_v2 WHERE partner_id = ${id}`);
        await db.execute(sql`DELETE FROM partner_wallets WHERE partner_id = ${id}`);
        await db.execute(sql`DELETE FROM employees WHERE id = ${id}`);
    }
    for (const id of userIds) await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
    if (adminId) await db.execute(sql`DELETE FROM admin_users WHERE id = ${adminId}`).catch(() => {});
    process.exit(summary());
});
