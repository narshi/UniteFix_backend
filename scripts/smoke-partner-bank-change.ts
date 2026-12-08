/**
 * Partner bank account changes, and disabling / enabling a partner.
 *
 * An approved partner cannot edit its payout account; it requests a change
 * with proof, and only a super admin's approval switches it. Disabling a
 * partner shuts its Hub; Enable brings it back; a rejected application is
 * reopened for review, never enabled straight away.
 *
 * Cloudinary and the bank check are switched off here: proofs stay local
 * (data URIs) and the bank check reports "manual". Nothing leaves the machine.
 *
 *   npm run smoke:partner-bank-change
 */

import { and, eq } from 'drizzle-orm';
for (const k of ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'CASHFREE_VERIFICATION_CLIENT_ID', 'CASHFREE_VERIFICATION_CLIENT_SECRET']) process.env[k] = '';
import { bootServer, client, check, summary, makeSuperAdmin, gstinFor, cleanupPartners, db, tinyPdf } from './lib/hub-test-kit';
import { adminUsers, businessPartners, partnerBankChangeRequests, partnerDocuments, auditLogs } from '../shared/schema';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerHubService } from '../server/services/partner-hub.service';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];
const bpIds: number[] = [];
const phone = (lead: string) => `${lead}${String(Date.now() + Math.floor(Math.random() * 1e5)).slice(-9)}`;

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    try {
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const S = (await api.login(sa.username, sa.password))!;
        const bp = await BusinessPartnerService.create({
            legalName: `QA Karavali Fibre ${stamp}`, displayName: 'Karavali Fibre', gstin: await gstinFor('29', 'QABNK1234K'), contactPhone: phone('7'),
            contactEmail: `qa_bk_${stamp}@example.test`, verticalCodes: ['computer'], approvedByAdminId: sa.id,
        });
        bpIds.push(bp.id);
        await db.update(businessPartners).set({ beneficiaryName: 'Karavali Fibre Pvt Ltd', bankAccountNumber: '123456789012', bankIfsc: 'SBIN0001234', bankStatus: 'verified', bankVerifiedAt: new Date(), cashfreeBeneId: 'bene_qa_old' }).where(eq(businessPartners.id, bp.id));
        const login = await PartnerHubService.createOwnerLogin(bp.id, {});
        const [lr] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, login.username)); if (lr) adminIds.push(lr.id);
        const T = (await api.login(login.username, login.temporaryPassword))!;
        const bpNow = async () => (await BusinessPartnerService.byId(bp.id))!;

        // ── the account is locked; the way to change it is a request ──
        const locked = await api.put('/api/hub/onboarding/bank', { beneficiaryName: 'Someone Else', accountNumber: '999988887777', ifsc: 'HDFC0000001' }, T);
        check('an approved partner cannot just overwrite its verified account, and is told how to change it', locked.status === 409 && /Request a change/.test(locked.body?.message ?? ''), JSON.stringify(locked.body));
        const info = await api.get('/api/hub/bank', T);
        check('Money shows the current account (last 4 only) and that the owner may request a change', info.status === 200 && info.body.data.current?.last4 === '9012' && info.body.data.current?.status === 'verified' && info.body.data.canRequest === true && !JSON.stringify(info.body).includes('123456789012'), JSON.stringify(info.body));

        const form = (over: Record<string, string | null> = {}) => {
            const f = new FormData();
            const v: Record<string, string | null> = { beneficiaryName: 'Karavali Fibre Pvt Ltd', accountNumber: '50100234567890', confirmAccountNumber: '50100234567890', ifsc: 'HDFC0001234', reason: 'Moved to our new HDFC current account', ...over };
            for (const [k, x] of Object.entries(v)) if (x !== null) f.append(k, x);
            if (over.proof !== null) f.append('proof', tinyPdf('cheque'), 'cancelled-cheque.pdf');
            return f;
        };
        const noProof = await api.upload('/api/hub/bank/change-requests', form({ proof: null }), T);
        const mismatch = await api.upload('/api/hub/bank/change-requests', form({ confirmAccountNumber: '50100234567891' }), T);
        const same = await api.upload('/api/hub/bank/change-requests', form({ accountNumber: '123456789012', confirmAccountNumber: '123456789012', ifsc: 'SBIN0001234' }), T);
        const noReason = await api.upload('/api/hub/bank/change-requests', form({ reason: 'x' }), T);
        check('a request needs proof, matching account numbers, a new account and a reason', noProof.body?.code === 'NO_FILE' && mismatch.body?.code === 'ACCOUNT_MISMATCH' && same.body?.code === 'SAME_ACCOUNT' && noReason.body?.code === 'REASON_REQUIRED',
            [noProof, mismatch, same, noReason].map(r => `${r.status}:${r.body?.code}`).join(' '));

        const r1 = await api.upload('/api/hub/bank/change-requests', form(), T);
        check('the owner sends a change request with a cancelled cheque', r1.status === 201 && r1.body.data.status === 'pending' && r1.body.data.last4 === '7890' && r1.body.data.checkStatus === 'manual' && /payouts keep going|Until then, payouts go to your current account/.test(r1.body.message ?? ''), JSON.stringify(r1.body));
        check('…the payout account has NOT changed yet', (await bpNow()).bankAccountNumber === '123456789012' && (await bpNow()).cashfreeBeneId === 'bene_qa_old');
        const again = await api.upload('/api/hub/bank/change-requests', form({ accountNumber: '50100234567899', confirmAccountNumber: '50100234567899' }), T);
        check('one open request at a time', again.status === 409 && again.body?.code === 'ALREADY_OPEN', JSON.stringify(again.body));
        const mine = await api.get('/api/hub/bank', T);
        check('the partner sees it waiting, without the full number echoed back', mine.body.data.requests[0]?.status === 'pending' && !JSON.stringify(mine.body).includes('50100234567890'));

        // ── staff see it ──
        const list = await api.get('/api/admin/business-partners?q=' + encodeURIComponent(bp.partnerCode), S);
        check('the admin partners list flags "bank change requested"', (list.body.data ?? []).find((p: any) => p.id === bp.id)?.bankChangePending === true, JSON.stringify((list.body.data ?? []).map((p: any) => [p.id, p.bankChangePending])));
        const reqs = await api.get(`/api/admin/hub/partners/${bp.id}/bank-change-requests`, S);
        const open = reqs.body.data?.[0];
        check('staff see the full new number, the old one\'s last 4, the reason and the proof to match', open?.accountNumber === '50100234567890' && open?.previousLast4 === '9012' && open?.previousIfsc === 'SBIN0001234' && /^data:application\/pdf/.test(open?.proofUrl ?? '') && /HDFC current/.test(open?.reason ?? ''), JSON.stringify(open && { ...open, proofUrl: open.proofUrl?.slice(0, 30) }));

        // ── cancel, reject ──
        const cancelled = await api.post(`/api/hub/bank/change-requests/${r1.body.data.id}/cancel`, {}, T);
        check('the partner can cancel a waiting request', cancelled.status === 200 && cancelled.body.data.status === 'cancelled');
        const r2 = await api.upload('/api/hub/bank/change-requests', form(), T);
        const noNote = await api.post(`/api/admin/hub/partners/${bp.id}/bank-change-requests/${r2.body.data.id}/reject`, { note: '' }, S);
        const rejected = await api.post(`/api/admin/hub/partners/${bp.id}/bank-change-requests/${r2.body.data.id}/reject`, { note: 'Cheque is in a different name' }, S);
        const seen = await api.get('/api/hub/bank', T);
        check('staff reject with a reason (a reason is required); the partner sees it and the account stays', noNote.status === 400 && rejected.status === 200 && seen.body.data.requests[0]?.status === 'rejected' && seen.body.data.requests[0]?.decisionNote === 'Cheque is in a different name' && (await bpNow()).bankAccountNumber === '123456789012',
            `${noNote.status} ${rejected.status} ${JSON.stringify(seen.body.data.requests[0])}`);

        // ── approve ──
        const r3 = await api.upload('/api/hub/bank/change-requests', form(), T);
        const approved = await api.post(`/api/admin/hub/partners/${bp.id}/bank-change-requests/${r3.body.data.id}/approve`, { note: 'Cheque matched, called the owner on the registered number' }, S);
        const after = await bpNow();
        check('a super admin approves: payouts now go to the new account, verified, and Payouts re-registers it', approved.status === 200 && after.bankAccountNumber === '50100234567890' && after.bankIfsc === 'HDFC0001234' && after.bankStatus === 'verified' && after.cashfreeBeneId === null && /change #\d+: Cheque matched/.test(after.bankVerificationRef ?? ''),
            JSON.stringify({ s: approved.status, m: approved.body?.message, a: after.bankAccountNumber, st: after.bankStatus, ref: after.bankVerificationRef }));
        const [proofDoc] = await db.select().from(partnerDocuments).where(and(eq(partnerDocuments.businessPartnerId, bp.id), eq(partnerDocuments.docType, 'bank_proof'), eq(partnerDocuments.status, 'verified')));
        check('…the proof is filed as the partner\'s verified bank document', !!proofDoc && /^data:application\/pdf/.test(proofDoc.fileUrl));
        const twice = await api.post(`/api/admin/hub/partners/${bp.id}/bank-change-requests/${r3.body.data.id}/approve`, { note: 'again' }, S);
        check('…and a request is decided only once', twice.status === 409 && twice.body?.code === 'NOT_OPEN');
        const audits = await db.select({ action: auditLogs.action }).from(auditLogs).where(and(eq(auditLogs.entityType, 'business_partner'), eq(auditLogs.entityId, bp.id)));
        const acts = new Set(audits.map(a => a.action));
        check('every step is in the audit log', ['hub_bank_change_requested', 'hub_bank_change_cancelled', 'hub_bank_change_rejected', 'hub_bank_change_approved'].every(a => acts.has(a)), [...acts].join(','));
        const [{ n }] = await db.select({ n: (await import('drizzle-orm')).sql<number>`count(*)::int` }).from(partnerBankChangeRequests).where(eq(partnerBankChangeRequests.businessPartnerId, bp.id));
        check('(three requests on record: cancelled, rejected, approved)', n === 3, String(n));

        // ── disable and enable ──
        const dis = await api.patch(`/api/admin/business-partners/${bp.id}/status`, { status: 'disabled', reason: 'Disabled by admin' }, S);
        const shut = await api.get('/api/hub/bank', T);
        check('a disabled partner\'s Hub stops, saying it is disabled and how to get it back', dis.status === 200 && shut.status === 403 && /disabled\. Contact UniteFix to have it enabled again/.test(shut.body?.message ?? ''), `${dis.status} ${shut.status} ${shut.body?.message}`);
        const en = await api.patch(`/api/admin/business-partners/${bp.id}/status`, { status: 'active' }, S);
        const back = await api.get('/api/hub/bank', T);
        check('Enable brings the partner back: same login works again, nothing lost', en.status === 200 && en.body.data.status === 'active' && back.status === 200 && back.body.data.current?.last4 === '7890', `${en.status} ${back.status}`);
        const reopenActive = await api.patch(`/api/admin/business-partners/${bp.id}/status`, { status: 'pending_approval' }, S);
        check('an approved partner cannot be "reopened" (only enabled)', reopenActive.status === 409 && reopenActive.body?.code === 'NOT_REOPENABLE');

        // ── a rejected application ──
        const app = await BusinessPartnerService.create({ legalName: `QA Rejected ${stamp}`, contactPhone: phone('6'), contactEmail: `qa_bk2_${stamp}@example.test`, verticalCodes: ['computer'] });
        bpIds.push(app.id);
        const rej = await api.post(`/api/admin/business-partners/${app.id}/reject`, { reason: 'Documents unreadable' }, S);
        const listed = (await api.get('/api/admin/business-partners?q=' + encodeURIComponent(app.partnerCode), S)).body.data?.find((p: any) => p.id === app.id);
        const enableRejected = await api.patch(`/api/admin/business-partners/${app.id}/status`, { status: 'active' }, S);
        check('a rejected application cannot be enabled straight away', rej.status === 200 && listed?.rejectedApplication === true && enableRejected.status === 409 && enableRejected.body?.code === 'NEVER_APPROVED', `${rej.status} ${listed?.rejectedApplication} ${enableRejected.status}`);
        const reopen = await api.patch(`/api/admin/business-partners/${app.id}/status`, { status: 'pending_approval' }, S);
        check('…it is reopened for review instead (reason cleared)', reopen.status === 200 && reopen.body.data.status === 'pending_approval' && reopen.body.data.rejectionReason === null, JSON.stringify(reopen.body.data && { s: reopen.body.data.status, r: reopen.body.data.rejectionReason }));

        // ── a partner carried over from the old operator records (no approval date) ──
        const legacy = await BusinessPartnerService.create({ legalName: `QA Legacy ISP ${stamp}`, contactPhone: phone('8'), contactEmail: `qa_bk3_${stamp}@example.test`, verticalCodes: ['computer'] });
        bpIds.push(legacy.id);
        await db.update(businessPartners).set({ status: 'disabled', approvedAt: null, approvedByAdminId: null }).where(eq(businessPartners.id, legacy.id));
        const enLegacy = await api.patch(`/api/admin/business-partners/${legacy.id}/status`, { status: 'active' }, S);
        check('a disabled legacy partner (no approval date on record) can still be enabled', enLegacy.status === 200 && enLegacy.body.data.status === 'active', `${enLegacy.status} ${JSON.stringify(enLegacy.body).slice(0, 160)}`);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const bp = bpIds.join(',') || '0';
    await cleanupPartners(bpIds, adminIds, [
        `DELETE FROM partner_bank_change_requests WHERE business_partner_id IN (${bp})`,
        `DELETE FROM audit_logs WHERE entity_type = 'business_partner' AND entity_id IN (${bp})`,
    ]);
    process.exit(summary());
});
