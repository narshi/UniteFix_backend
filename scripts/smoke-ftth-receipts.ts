/**
 * Broadband recharge receipts: for every paid recharge the operator has a
 * receipt to its customer — a tax invoice (GST-registered) or bill of supply,
 * in the operator's own series — and downloads it from Recharge history.
 * Razorpay is stubbed; nothing is paid.
 *
 *   npm run smoke:ftth-receipts
 */

import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { and, eq, sql } from 'drizzle-orm';
import { bootServer, client, check, summary, db, gstinFor, cleanupPartners } from './lib/hub-test-kit';
import { users, adminUsers, ftthOperators, businessPartners, taxDocuments, taxDocumentLines, ftthRechargeReceipts } from '../shared/schema';
import { FtthService } from '../server/services/ftth.service';
import { FtthReceiptService } from '../server/services/ftth-receipts.service';
import { PartnerSalesService } from '../server/services/partner-sales.service';

const stamp = Date.now().toString(36);
const n9 = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
const userIds: number[] = [], adminIds: number[] = [], bpIds: number[] = [], opIds: number[] = [];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main() {
    for (const k of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET']) process.env[k] = process.env[k] || 'rzp_test_qa';
    let orders = 0;
    (FtthService as any).getRazorpay = async () => ({ orders: { create: async () => ({ id: `order_qa_${stamp}_${++orders}` }) } });
    const { base, close } = await bootServer();
    const api = client(base);
    const SECRET = process.env.JWT_SECRET as string;
    try {
        /** An operator; with a business partner (GST-registered or not), or without one. */
        const operator = async (name: string, bp: 'gst' | 'unregistered' | 'none') => {
            const [admin] = await db.insert(adminUsers).values({ username: `qa_rc_${stamp}_${adminIds.length}`, email: `qa_rc_${stamp}_${adminIds.length}@example.test`, password: await bcrypt.hash('x-pass-123', 10), role: 'operator', isActive: true } as any).returning();
            adminIds.push(admin.id);
            let bpId: number | null = null;
            if (bp !== 'none') {
                const gstin = bp === 'gst' ? await gstinFor('29', `QARC${'ABCDEFGHIJ'[bpIds.length]}${String(Date.now()).slice(-4)}F`) : null;
                const [row] = await db.insert(businessPartners).values({
                    partnerCode: `QARC-${stamp}-${bpIds.length}`, legalName: `${name} Pvt Ltd`, displayName: name, contactPhone: `9${n9()}`, contactEmail: `qa_rc_${stamp}_${bpIds.length}@example.test`,
                    gstin, gstinStatus: gstin ? 'format_ok' : 'unchecked', stateCode: '29', stateName: 'Karnataka', address: '12 MG Road', district: 'Mangaluru', pincode: '575001', invoicePrefix: `Q${bpIds.length}`,
                } as any).returning();
                bpIds.push(row.id); bpId = row.id;
            }
            const [op] = await db.insert(ftthOperators).values({ adminUserId: admin.id, companyName: name, contactEmail: `qa_rc_${stamp}_${opIds.length}@example.test`, contactPhone: `9${n9()}`, status: 'active', businessPartnerId: bpId } as any).returning();
            opIds.push(op.id);
            const T = jwt.sign({ userId: admin.id, role: 'operator' }, SECRET, { expiresIn: '1h' });
            const plan = await api.post('/api/ftth/admin/plans', { name: '100 Mbps · 30 days', speedMbps: 100, durationDays: 30, priceRupees: 590 }, T);
            if (plan.status !== 201) throw new Error(`plan: ${plan.status} ${JSON.stringify(plan.body)}`);
            return { op, bpId, T, planId: plan.body.data.id as number };
        };
        /** A customer of that operator who pays for its plan; `quiet` applies the payment without issuing the receipt (a recharge from before receipts). */
        const customerPays = async (o: Awaited<ReturnType<typeof operator>>, opts: { quiet?: boolean; pay?: boolean } = {}) => {
            const [u] = await db.insert(users).values({ phone: `+919${n9()}`, username: 'QA Receipt Customer', role: 'user', isActive: true, email: `qa.rc.${stamp}.${userIds.length}@example.test` } as any).returning();
            userIds.push(u.id);
            const C = jwt.sign({ userId: u.id, role: 'user' }, SECRET, { expiresIn: '1h' });
            const conn = await api.post('/api/ftth/admin/connections', { ispConnectionId: `QARC-${stamp}-${userIds.length}`, customerName: 'Asha Rao', customerPhone: u.phone!.slice(3), installationAddress: '4 Lighthouse Hill, Mangaluru' }, o.T);
            const r = await api.post('/api/ftth/recharges/initiate', { connectionId: conn.body.data.id, planId: o.planId }, C);
            const id = r.body?.data?.rechargeId ?? r.body?.rechargeId;
            if (!id) throw new Error(`initiate failed: ${r.status} ${JSON.stringify(r.body)}`);
            if (opts.pay !== false) {
                const capture = opts.quiet ? (FtthService as any).applyCaptureTx.bind(FtthService) : FtthService.applyCapture.bind(FtthService);
                await capture({ rechargeId: id, razorpayPaymentId: `pay_qa_${stamp}_${id}` });
            }
            return id as number;
        };
        const receiptOf = async (rechargeId: number) => {
            const [row] = await db.select({ d: taxDocuments }).from(ftthRechargeReceipts).innerJoin(taxDocuments, eq(taxDocuments.id, ftthRechargeReceipts.documentId)).where(eq(ftthRechargeReceipts.rechargeId, rechargeId));
            return row?.d ?? null;
        };
        const download = async (rechargeId: number, T: string) => {
            const res = await fetch(`${base}/api/ftth/admin/recharges/${rechargeId}/receipt`, { headers: { Authorization: `Bearer ${T}` } });
            const buf = Buffer.from(await res.arrayBuffer());
            return { status: res.status, type: res.headers.get('content-type') ?? '', name: res.headers.get('content-disposition') ?? '', number: res.headers.get('x-receipt-number'), buf, json: () => { try { return JSON.parse(buf.toString()); } catch { return null; } } };
        };

        // ── a GST-registered operator: a tax invoice for every recharge, issued at payment ──
        const gst = await operator('QA Coastal Fibre', 'gst');
        const r1 = await customerPays(gst);
        let doc = null;
        for (let i = 0; i < 30 && !doc; i++) { doc = await receiptOf(r1); if (!doc) await sleep(100); }
        check('a paid recharge gets its receipt straight away, without a download', !!doc);
        check('…a tax invoice from the operator, in its own series (Q0/yy-yy/0001)', doc?.docKind === 'tax_invoice' && doc?.issuer === 'partner' && doc?.issuerPartnerId === gst.bpId && /^Q0\/\d\d-\d\d\/0001$/.test(doc?.number ?? '') && doc?.purpose === 'ftth_recharge', JSON.stringify(doc && { k: doc.docKind, n: doc.number, p: doc.purpose }));
        check('…₹590 plan price including GST: ₹500 + ₹45 CGST + ₹45 SGST', doc?.totalPaise === 59000 && doc?.taxablePaise === 50000 && doc?.cgstPaise === 4500 && doc?.sgstPaise === 4500 && doc?.igstPaise === 0, JSON.stringify(doc && [doc.totalPaise, doc.taxablePaise, doc.cgstPaise, doc.sgstPaise, doc.igstPaise]));
        const lines = doc ? await db.select().from(taxDocumentLines).where(eq(taxDocumentLines.documentId, doc.id)) : [];
        check('…the plan line says the plan, speed, days and validity, with the broadband SAC', lines.length === 1 && /100 Mbps · 30 days — 100 Mbps, 30 days · valid .+ to .+11:59 PM/.test(lines[0].description) && lines[0].hsnSac === '998422', lines[0]?.description);
        check('…billed to the customer, with their customer ID', (doc?.recipient as any)?.name === 'Asha Rao' && /Customer ID QARC-/.test((doc?.recipient as any)?.address ?? '') && (doc?.supplier as any)?.gstin?.startsWith('29'), JSON.stringify(doc?.recipient));
        check('…and says UniteFix\'s convenience fee is not part of it', /^Paid in full\..*convenience fee of Rs\. \d+.*not part of this document/.test(doc?.notes ?? '') && /payment ref pay_qa_/.test(doc?.notes ?? ''), doc?.notes ?? '');

        const list = await api.get('/api/ftth/admin/recharges', gst.T);
        const row = (list.body?.data ?? []).find((x: any) => x.id === r1);
        check('Recharge history lists it with its receipt number and when it was paid', row?.receiptNumber === doc?.number && row?.durationLabel === '30 days' && Math.abs(Date.parse(row?.paidAt) - Date.now()) < 5 * 60_000, JSON.stringify(row && { n: row.receiptNumber, p: row.paidAt, d: row.durationLabel }));

        const dl = await download(r1, gst.T);
        check('the operator downloads the receipt as a PDF named by its number', dl.status === 200 && dl.type.includes('application/pdf') && dl.buf.subarray(0, 4).toString() === '%PDF' && dl.name.includes(`${doc?.number.replace(/\//g, '-')}.pdf`) && dl.number === doc?.number, `${dl.status} ${dl.type} ${dl.name}`);
        const dl2 = await download(r1, gst.T);
        const [{ n: docCount }] = await db.select({ n: sql<number>`count(*)::int` }).from(taxDocuments).where(and(eq(taxDocuments.issuerPartnerId, gst.bpId!), eq(taxDocuments.purpose, 'ftth_recharge')));
        check('downloading again gives the same receipt, not a new one', dl2.number === doc?.number && docCount === 1, `${dl2.number} ${docCount}`);

        // ── a recharge paid before receipts existed: issued on first download, once ──
        const old = await customerPays(gst, { quiet: true });
        check('(a recharge from before receipts has none yet)', (await receiptOf(old)) === null);
        const together = await Promise.all([1, 2, 3].map(() => FtthReceiptService.ensure(old)));
        check('…three downloads at once issue exactly one, the next number', new Set(together.map(d => d.id)).size === 1 && /\/0002$/.test(together[0].number), together.map(d => d.number).join(' '));

        // ── who may download, and what ──
        const other = await operator('QA Other Net', 'unregistered');
        const theirs = await download(r1, other.T);
        check('another operator cannot download it', theirs.status === 404, String(theirs.status));
        const unpaid = await customerPays(gst, { pay: false });
        const up = await download(unpaid, gst.T);
        check('an unpaid recharge has no receipt', up.status === 409 && up.json()?.code === 'NOT_PAID', `${up.status} ${up.buf.toString().slice(0, 120)}`);

        // ── an operator not registered under GST: a bill of supply ──
        const r2 = await customerPays(other);
        const dlo = await download(r2, other.T);
        const bos = await receiptOf(r2);
        check('an unregistered operator\'s receipt is a bill of supply, no GST', dlo.status === 200 && bos?.docKind === 'bill_of_supply' && bos.totalPaise === 59000 && bos.taxablePaise === 59000 && bos.cgstPaise + bos.sgstPaise + bos.igstPaise === 0 && /not registered under GST/.test(bos.notes ?? ''), JSON.stringify(bos && [bos.docKind, bos.totalPaise, bos.notes]));

        // ── an operator with no business profile yet ──
        const bare = await operator('QA Bare ISP', 'none');
        const r3 = await customerPays(bare);
        const nb = await download(r3, bare.T);
        check('without a business profile the operator is told why (and the payment still went through)', nb.status === 409 && nb.json()?.code === 'NO_BUSINESS_PROFILE' && /business profile/.test(nb.json()?.message ?? ''), `${nb.status} ${nb.buf.toString().slice(0, 140)}`);

        check('receipts never use up the partner\'s monthly invoices', (await PartnerSalesService.invoicesThisMonth(gst.bpId!)) === 0);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const ops = opIds.join(',') || '0', uids = userIds.join(',') || '0';
    const ftth = [
        `DELETE FROM ftth_recharge_receipts WHERE recharge_id IN (SELECT r.id FROM ftth_recharges r JOIN ftth_connections c ON c.id = r.connection_id WHERE c.operator_id IN (${ops}))`,
        `DELETE FROM ftth_connection_phones WHERE connection_id IN (SELECT id FROM ftth_connections WHERE operator_id IN (${ops}))`,
        `DELETE FROM ftth_operator_ledger WHERE operator_id IN (${ops})`,
        `DELETE FROM payment_transactions WHERE ftth_recharge_id IN (SELECT r.id FROM ftth_recharges r JOIN ftth_connections c ON c.id = r.connection_id WHERE c.operator_id IN (${ops}))`,
        `DELETE FROM ftth_recharges WHERE connection_id IN (SELECT id FROM ftth_connections WHERE operator_id IN (${ops}))`,
        `DELETE FROM ftth_id_requests WHERE operator_id IN (${ops})`,
        `DELETE FROM ftth_connections WHERE operator_id IN (${ops})`,
        `DELETE FROM ftth_plans WHERE operator_id IN (${ops})`,
        `DELETE FROM audit_logs WHERE entity_type = 'ftth_connection' AND (metadata->>'operatorId')::int IN (${ops})`,
        `DELETE FROM ftth_operators WHERE id IN (${ops})`,
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
    ];
    await cleanupPartners(bpIds, adminIds, ftth);
    process.exit(summary());
});
