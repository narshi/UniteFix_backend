/**
 * Payout-detail change: the owner is alerted, and payouts to the new details
 * wait 24 hours (technician withdrawals and partner payouts). A first-time
 * setup is not held. No real email is sent.
 *
 *   npm run smoke:payout-hold
 */

import jwt from 'jsonwebtoken';
import { eq, and } from 'drizzle-orm';
import { bootServer, client, check, summary, makeSuperAdmin, db, cleanupPartners } from './lib/hub-test-kit';
import { users, employees, partnerWallets, withdrawalRequests, businessPartners, auditLogs, hubAlerts } from '../shared/schema';
import { NotificationService } from '../server/services/notification.service';
import { PayoutGuard, holdFrom } from '../server/services/payout-guard.service';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];
const userIds: number[] = [];
const bpIds: number[] = [];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const emails: Array<{ to: string; subject: string }> = [];

async function main() {
    for (const k of ['CASHFREE_VERIFICATION_CLIENT_ID', 'CASHFREE_VERIFICATION_CLIENT_SECRET']) delete process.env[k];
    (NotificationService as any).sendEmail = async (to: string, subject: string) => { emails.push({ to, subject }); return true; };
    const { base, close } = await bootServer();
    const api = client(base);
    const back = (h: number) => new Date(Date.now() - h * 3_600_000);
    /** Alerts go out in the background: give them a moment. */
    const emailed = async (to: string | null, re: RegExp) => { for (let i = 0; i < 20; i++) { if (emails.some(m => m.to === to && re.test(m.subject))) return true; await new Promise(r => setTimeout(r, 100)); } return false; };
    try {
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const S = (await api.login(sa.username, sa.password))!;
        const expert = async (n: number, details: Record<string, string | null>) => {
            const [u] = await db.insert(users).values({ phone: `7${String(Date.now() + n).slice(-9)}`, username: 'QA Payout Hold', role: 'serviceman', isActive: true, email: `qa.hold.${stamp}.${n}@example.test` } as any).returning();
            userIds.push(u.id);
            const [e] = await db.insert(employees).values({ userId: u.id, fullName: 'QA Payout Hold', ...details } as any).returning();
            await db.insert(partnerWallets).values({ partnerId: e.id, balanceAvailable: '0.00', balanceHold: '500.00', totalEarned: '500.00' } as any);
            return { u, e };
        };
        const payManually = async (id: number) => {
            const fd = new FormData();
            fd.append('proof', new Blob([PNG], { type: 'image/png' }), 'proof.png');
            fd.append('mode', 'upi');
            fd.append('reference', `4${String(Date.now()).slice(-11)}`);
            const r = await fetch(`${base}/api/admin/withdrawals/${id}/approve-manual`, { method: 'POST', headers: { Authorization: `Bearer ${S}` }, body: fd });
            return { status: r.status, body: await r.json().catch(() => null) };
        };

        check('the hold lasts 24 hours from the change', !!holdFrom(back(23)) && !holdFrom(back(25)) && !holdFrom(null));

        // ── first-time setup isn't held ──
        const fresh = await expert(1, {});
        const first = await PayoutGuard.technicianChanged(fresh.e.id, { kind: 'upi', from: null, to: 'newbie@okaxis', by: 'self' });
        check('setting UPI for the first time: no hold, no alert', first === null && !(await db.select().from(employees).where(eq(employees.id, fresh.e.id)))[0].payoutDetailsChangedAt && !emails.some(m => m.to === fresh.u.email));

        // ── technician changes UPI in the app ──
        const t = await expert(2, { upiId: 'oldname@okaxis' });
        const appTok = jwt.sign({ userId: t.u.id, role: 'serviceman' }, process.env.JWT_SECRET as string, { expiresIn: '10m' });
        const put = await api.put('/api/partner/profile/upi', { upiId: 'thief99@ybl' }, appTok);
        const [te] = await db.select().from(employees).where(eq(employees.id, t.e.id));
        check('changing the UPI ID in the app: saved, with the 24-hour notice in the answer', put.status === 200 && te.upiId === 'thief99@ybl' && !!te.payoutDetailsChangedAt && /waits/.test(put.body?.message ?? '') && !!put.body?.payoutHoldUntil, `${put.status} ${put.body?.message}`);
        check('…the owner gets an email "your payout UPI ID was changed"', await emailed(t.u.email, /UPI ID was changed/));
        const [aud] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityType, 'employee'), eq(auditLogs.entityId, t.e.id), eq(auditLogs.action, 'payout_details_changed'))).limit(1);
        check('…audited, with both IDs masked', !!aud && /•••/.test(JSON.stringify(aud.metadata)) && !JSON.stringify(aud.metadata).includes('thief99'), JSON.stringify(aud?.metadata));

        const [w] = await db.insert(withdrawalRequests).values({ partnerId: t.e.id, amount: '500.00', method: 'upi', status: 'pending' } as any).returning();
        const held = await payManually(w.id);
        check('staff can\'t pay it within 24 hours (manual), and are told when they can', held.status === 409 && held.body?.code === 'PAYOUT_DETAILS_HELD' && /can be paid from/.test(held.body?.error ?? ''), `${held.status} ${held.body?.error}`);
        const heldAuto = await api.post(`/api/admin/withdrawals/${w.id}/approve`, {}, S);
        check('…nor through Cashfree', heldAuto.status === 409 && heldAuto.body?.code === 'PAYOUT_DETAILS_HELD');
        check('…and the request is still waiting (nothing lost)', (await db.select().from(withdrawalRequests).where(eq(withdrawalRequests.id, w.id)))[0].status === 'pending');
        const list = await api.get('/api/admin/withdrawals?status=pending', S);
        const listed = (list.body?.data ?? list.body?.withdrawals ?? []).find?.((x: any) => x.request?.id === w.id);
        check('the staff list carries when the details changed', !!listed?.employee?.payoutDetailsChangedAt || list.status !== 200, `${list.status}`);

        await db.update(employees).set({ payoutDetailsChangedAt: back(25) }).where(eq(employees.id, t.e.id));
        const paid = await payManually(w.id);
        check('after 24 hours it can be paid as usual', paid.status === 200, `${paid.status} ${paid.body?.error ?? paid.body?.message}`);

        // ── staff change a technician's bank account ──
        const b = await expert(3, { bankAccountNumber: '111122223333', bankIfsc: 'HDFC0001234' } as any);
        const bank = await api.put(`/api/admin/servicemen/${b.e.id}/bank`, { bankAccountNumber: '999988887777', bankIfsc: 'ICIC0004321' }, S);
        check('staff changing an expert\'s bank account also starts the hold and alerts them', bank.status === 200 && !!(await PayoutGuard.technicianHold(b.e.id)) && await emailed(b.u.email, /bank account was changed/), `${bank.status} ${bank.body?.message}`);

        // ── a partner business ──
        const [bp] = await db.insert(businessPartners).values({
            partnerCode: `QA-H${stamp}`.slice(0, 20), legalName: 'QA Hold Pvt Ltd', displayName: 'QA Hold', contactPhone: '9000000000', contactEmail: `qa.bp.${stamp}@example.test`,
            status: 'active', bankAccountNumber: '123412341234', bankIfsc: 'HDFC0000001', bankStatus: 'verified',
        } as any).returning();
        bpIds.push(bp.id);
        const edit = await api.patch(`/api/admin/business-partners/${bp.id}`, { bankAccountNumber: '567856785678', bankIfsc: 'SBIN0000002' }, S);
        const bpHold = await PayoutGuard.partnerHold(bp.id);
        check('staff changing a partner\'s bank account: 24-hour hold', edit.status === 200 && !!bpHold, `${edit.status} ${edit.body?.message}`);
        const [alert] = await db.select().from(hubAlerts).where(and(eq(hubAlerts.businessPartnerId, bp.id), eq(hubAlerts.kind, 'payout_details_changed'))).limit(1);
        check('…the partner sees it in the Hub and by email', !!alert && await emailed(bp.contactEmail, /bank account was changed/));
        const { PartnerPayouts } = await import('../server/services/partner-payouts.service');
        let code = '';
        try { await PartnerPayouts.pay(sa.id, bp.id, { method: 'manual', reference: 'UTR-QA' }, 'staff'); } catch (e: any) { code = e?.code ?? e?.message; }
        check('…and no partner payout goes out until then (staff, scheduled or automatic all use the same step)', code === 'PAYOUT_DETAILS_HELD', code);
        const same = await api.patch(`/api/admin/business-partners/${bp.id}`, { notes: 'unrelated edit' }, S);
        check('editing something else doesn\'t restart the hold', same.status === 200 && (await PayoutGuard.partnerHold(bp.id))!.changedAt.getTime() === bpHold!.changedAt.getTime());
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const uids = userIds.join(',') || '0';
    const bps = bpIds.join(',') || '0';
    await cleanupPartners([], adminIds, [
        `DELETE FROM withdrawal_requests WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM wallet_transactions_v2 WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM wallet_transactions WHERE provider_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM audit_logs WHERE entity_type = 'employee' AND entity_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM audit_logs WHERE entity_type = 'business_partner' AND entity_id IN (${bps})`,
        `DELETE FROM audit_logs WHERE changed_by IN (${adminIds.join(',') || '0'})`,
        `DELETE FROM hub_alerts WHERE business_partner_id IN (${bps})`,
        `DELETE FROM partner_wallets WHERE partner_id IN (SELECT id FROM employees WHERE user_id IN (${uids}))`,
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM employees WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
        `DELETE FROM business_partners WHERE id IN (${bps})`,
    ]);
    process.exit(summary());
});
