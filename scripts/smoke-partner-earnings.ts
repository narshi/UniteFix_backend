/**
 * Partner earnings: one place for what UniteFix takes from partners.
 *  - the arithmetic (percentage, floor, cap, fixed, per unit) and the wording
 *  - which rate applies (own > operator page / listing > category > for all > Settings)
 *  - changing a rate: limits, never backdated, scheduled ahead and cancelled
 *  - the modules use it: FTTH recharge quote, store orders (commission and
 *    collection fee), a service job re-split for a partner and restored
 *  - the admin routes: overview, partners, history, audit; super admin only
 *
 *   npx tsx scripts/smoke-partner-earnings.ts
 */

process.env.STORE_PAYMENTS_MOCK = '1';

import jwt from 'jsonwebtoken';
import { eq, inArray, sql } from 'drizzle-orm';
import { check, summary, bootServer, client, makeSuperAdmin, cleanupPartners, gstinFor, db } from './lib/hub-test-kit';
import { users, products, productCategories, marketplaceCommission, sellerOrders, sellerOrderItems, businessPartners, ftthOperators, ftthPlans, partnerFeeRules, partnerListings, adminUsers, auditLogs } from '../shared/schema';
import { PartnerFees } from '../server/services/partner-fees.service';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { FtthService } from '../server/services/ftth.service';
import { BillingEngine } from '../server/services/billing-engine';
import { ListingService } from '../server/services/listings.service';

const stamp = Date.now().toString(36);
const adminIds: number[] = [], bpIds: number[] = [], userIds: number[] = [], productIds: number[] = [];
let categoryId = 0, operatorId = 0, operator2Id = 0;
const tomorrow = () => new Date(Date.now() + 330 * 60_000 + 86_400_000).toISOString().slice(0, 10);

async function main() {
    // ── Arithmetic ───────────────────────────────────────────────────────
    check('a percentage of the base', PartnerFees.amount({ kind: 'percent', percent: 10 }, 42_857) === 4286);
    check('…with a floor and a cap, per unit', PartnerFees.amount({ kind: 'percent', percent: 10, minPaise: 2000 }, 5000, 2) === 4000 && PartnerFees.amount({ kind: 'percent', percent: 10, maxPaise: 5000 }, 1_000_000) === 5000);
    check('a fixed amount, per unit', PartnerFees.amount({ kind: 'fixed', fixedPaise: 1000 }, 99_999, 3) === 3000);
    check('described in words', PartnerFees.describe({ kind: 'percent', percent: 10, minPaise: 2000 }, 'store_commission') === '10% of the pre-tax price of each item, at least ₹20 per item' && PartnerFees.describe({ kind: 'fixed', fixedPaise: 1000 }, 'ftth_convenience') === '₹10 per recharge');

    const srv = await bootServer();
    const api = client(srv.base);
    try {
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const staff = (await api.login(sa.username, sa.password))!;
        const before = await db.select({ id: partnerFeeRules.id }).from(partnerFeeRules);
        check('no rates set on this database before the run (the test owns every row it adds)', before.length === 0, `${before.length} existing`);

        // ── Overview ─────────────────────────────────────────────────────
        let ov = (await api.get('/api/admin/partner-earnings', staff)).body?.data as any[];
        check('the page lists all eight revenue streams', ov?.length === 8 && ['ftth_convenience', 'ftth_lead', 'field_service', 'store_commission', 'store_collection', 'venue', 'portfolio', 'events'].every(s => ov.some(x => x.stream === s)));
        const sc0 = ov.find(x => x.stream === 'store_commission');
        check('…each starting from the Settings value it replaces', ov.every(x => x.source === 'built_in') && sc0.rule.kind === 'percent' && Number(sc0.rule.percent) === Number((await PartnerFees.builtIn('store_commission')).percent));

        // ── Validation ───────────────────────────────────────────────────
        const set = (b: any, token: string | null = staff) => api.post('/api/admin/partner-earnings/rates', b, token);
        let r = await set({ stream: 'store_commission', kind: 'percent', percent: 12 }, null);
        check('changing a rate needs staff', r.status === 401);
        r = await set({ stream: 'store_commission', kind: 'percent', percent: 60 });
        check('a percentage over the stream\'s limit is refused', r.status === 400 && r.body?.code === 'BAD_VALUE');
        r = await set({ stream: 'ftth_lead', kind: 'percent', percent: 5 });
        check('the new-connection fee is a fixed amount only', r.status === 400 && r.body?.code === 'BAD_KIND');
        r = await set({ stream: 'field_service', kind: 'fixed', fixedRupees: 50 });
        check('the service fee for all bookings stays a percentage (it is in every customer price)', r.status === 400 && r.body?.code === 'BAD_KIND');
        r = await set({ stream: 'store_commission', kind: 'percent', percent: 12, effectiveFrom: '2020-01-01' });
        check('a rate is never backdated', r.status === 400 && r.body?.code === 'BAD_DATE');
        r = await set({ stream: 'store_commission', kind: 'inherit' });
        check('the rate for all partners cannot be removed, only replaced', r.status === 400);
        r = await set({ stream: 'store_commission', kind: 'percent', percent: 10, minRupees: 50, maxRupees: 20 });
        check('a floor above the cap is refused', r.status === 400);

        // ── Fixtures: a store seller with a product in a category ────────
        const bp = await BusinessPartnerService.create({ legalName: `QA Earnings Spices ${stamp}`, displayName: 'Earnings Spices', gstin: await gstinFor('29', 'QAERN1234K'), contactPhone: `9${String(Date.now()).slice(-9)}`, contactEmail: `qa_earn_${stamp}@example.test`, verticalCodes: ['food'], approvedByAdminId: sa.id });
        bpIds.push(bp.id);
        await db.update(businessPartners).set({ stateCode: '29', stateName: 'Karnataka', grievanceName: 'Asha', grievancePhone: '9811100022', grievanceEmail: 'care@earn.example', returnPolicy: 'No returns on food' }).where(eq(businessPartners.id, bp.id));
        const [cat] = await db.insert(productCategories).values({ name: `QA Earn ${stamp}`, slug: `qa-earn-${stamp}` }).returning(); categoryId = cat.id;
        const [pepper] = await db.insert(products).values({ name: `QA Earn ${stamp} Pepper`, category: cat.name, categoryId: cat.id, price: 1050, mrp: 1200, stock: 50, isActive: true, listingStatus: 'live', sellerPartnerId: bp.id, hsnCode: '0904', gstPercent: '5', countryOfOrigin: 'India', manufacturer: 'QA', returnWindowDays: 0 } as any).returning();
        productIds.push(pepper.id);
        const [u] = await db.insert(users).values({ phone: `6${String(Date.now()).slice(-9)}`, username: `QA Earn ${stamp}`, role: 'user' } as any).returning(); userIds.push(u.id);
        const ut = jwt.sign({ userId: u.id, role: 'user' }, process.env.JWT_SECRET as string, { expiresIn: '1h' });
        let n = 0;
        const buy = async (qty: number) => {
            const c = await fetch(`${srv.base}/api/store/checkout`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ut}`, 'Idempotency-Key': `qa-earn-${stamp}-${++n}` }, body: JSON.stringify({ source: 'buy_now', items: [{ productId: pepper.id, quantity: qty }], shipTo: { name: 'QA', phone: '9876543210', line1: '1 Main Road', city: 'Sirsi', pincode: '581401', stateCode: '29' } }) }).then(x => x.json() as any);
            const p = await api.post(`/api/store/checkout/${c.data.checkoutId}/mock-pay`, {}, ut);
            const [so] = await db.select().from(sellerOrders).where(eq(sellerOrders.id, p.body.data.orders[0].id));
            return so;
        };
        const taxableOf = (qty: number) => Math.round(105_000 * qty * 100 / 105);

        // Rate for all sellers: 12%.
        r = await set({ stream: 'store_commission', kind: 'percent', percent: 12, note: 'QA raise' });
        check('staff raise the store commission for all sellers', r.status === 201 && /12%/.test(r.body?.message ?? ''), JSON.stringify(r.body).slice(0, 200));
        let so = await buy(1);
        check('a new order takes the new rate: 12% of the pre-tax price', so.commissionPaise === Math.round(taxableOf(1) * 0.12), `${so.commissionPaise} vs ${Math.round(taxableOf(1) * 0.12)}`);
        // Category rate beats the rate for all.
        await db.insert(marketplaceCommission).values({ productCategoryId: cat.id, percent: '7', minPaise: 0 });
        so = await buy(1);
        check('a category rate comes before the rate for all sellers', so.commissionPaise === Math.round(taxableOf(1) * 0.07));
        // Own rate beats the category: ₹20 per item, and ₹5 collection fee per order.
        r = await set({ stream: 'store_commission', businessPartnerId: bp.id, kind: 'fixed', fixedRupees: 20 });
        check('staff set this seller\'s own commission: ₹20 per item', r.status === 201);
        await set({ stream: 'store_collection', businessPartnerId: bp.id, kind: 'fixed', fixedRupees: 5 });
        so = await buy(2);
        check('…their own rate wins: ₹20 × 2 items', so.commissionPaise === 4000, String(so.commissionPaise));
        check('…and their own collection fee: ₹5 + GST per order', so.gatewayFeePaise === 500 && so.gatewayFeeGstPaise === 90, `${so.gatewayFeePaise} ${so.gatewayFeeGstPaise}`);
        const items = await db.select().from(sellerOrderItems).where(eq(sellerOrderItems.sellerOrderId, so.id));
        check('…recorded on the order line too', items[0]?.commissionPaise === 4000);
        // Back to the rate for all.
        r = await set({ stream: 'store_commission', businessPartnerId: bp.id, kind: 'inherit' });
        so = await buy(1);
        check('ending an own rate goes back to the category / rate for all', r.status === 201 && so.commissionPaise === Math.round(taxableOf(1) * 0.07));

        // ── Scheduling ──────────────────────────────────────────────────
        r = await set({ stream: 'store_collection', kind: 'percent', percent: 3, effectiveFrom: tomorrow(), note: 'QA from tomorrow' });
        ov = (await api.get('/api/admin/partner-earnings', staff)).body?.data;
        const col = ov.find((x: any) => x.stream === 'store_collection');
        check('a change from tomorrow is scheduled, today\'s rate unchanged', r.status === 201 && col.scheduled.length === 1 && col.source === 'built_in', JSON.stringify(col).slice(0, 300));
        const atTomorrow = await PartnerFees.defaultRate('store_collection', new Date(Date.now() + 2 * 86_400_000));
        check('…and it applies from that day', atTomorrow.source === 'default' && Number(atTomorrow.rule.percent) === 3);
        r = await api.del(`/api/admin/partner-earnings/rates/${col.scheduled[0].id}`, staff);
        check('…a scheduled change can be cancelled before it starts', r.status === 200 && (await api.get('/api/admin/partner-earnings', staff)).body.data.find((x: any) => x.stream === 'store_collection').scheduled.length === 0);
        const started = (await db.select().from(partnerFeeRules).where(eq(partnerFeeRules.stream, 'store_commission')))[0];
        r = await api.del(`/api/admin/partner-earnings/rates/${started.id}`, staff);
        check('…a rate that has started cannot be deleted (history stays)', r.status === 409);

        // ── FTTH ─────────────────────────────────────────────────────────
        const [op] = await db.insert(ftthOperators).values({ companyName: `QA Earn ISP ${stamp}`, contactEmail: `qa-earn-isp-${stamp}@example.invalid`, contactPhone: '9000000000', status: 'active', convenienceFeePaise: 1500 }).returning(); operatorId = op.id;
        const [op2] = await db.insert(ftthOperators).values({ companyName: `QA Earn ISP2 ${stamp}`, contactEmail: `qa-earn-isp2-${stamp}@example.invalid`, contactPhone: '9000000001', status: 'active' }).returning(); operator2Id = op2.id;
        const [plan] = await db.insert(ftthPlans).values({ operatorId: op.id, name: `QA 50 Mbps ${stamp}`, speedMbps: 50, durationMonths: 1, listPricePaise: 60_000, discountPaise: 0 }).returning();
        let q = await FtthService.quote(plan, op.id);
        check('FTTH: a rate set on the operator\'s page still applies (₹15)', q.convenienceFeePaise === 1500 && q.totalPaise === 61_500);
        r = await set({ stream: 'ftth_convenience', ftthOperatorId: op.id, kind: 'percent', percent: 2, minRupees: 10, maxRupees: 25 });
        q = await FtthService.quote(plan, op.id);
        check('FTTH: an own rate here wins: 2% of ₹600 = ₹12 (floor ₹10, cap ₹25)', r.status === 201 && q.convenienceFeePaise === 1200 && q.operatorPayablePaise === 60_000 && q.platformRevenuePaise === 1200 - Math.round(1200 * 18 / 118), JSON.stringify([q.convenienceFeePaise, q.platformRevenuePaise]));
        r = await set({ stream: 'ftth_convenience', kind: 'fixed', fixedRupees: 12 });
        const opAll = await PartnerFees.resolve('ftth_convenience', { ftthOperatorId: op2.id });
        check('FTTH: the rate for all operators reaches one with nothing of its own', opAll.source === 'default' && PartnerFees.amount(opAll.rule, 60_000) === 1200);
        const lead = await PartnerFees.resolve('ftth_lead', { ftthOperatorId: op2.id });
        check('FTTH: the new-connection fee falls back to Settings', lead.source === 'built_in' && lead.rule.kind === 'fixed');

        // ── Service job: re-split for a partner with an own fee, restored after ─
        const snap = await BillingEngine.createCatalogSnapshot(799, { bookingFee: 99, platformFeePercent: 12 });
        const same = await PartnerFees.splitForPartner(snap, bp.id);
        check('a service job sent to a partner without an own fee keeps its split', same.platformFee === snap.platformFee && same.technicianEarning === snap.technicianEarning && !same.feeSplitBefore);
        await set({ stream: 'field_service', businessPartnerId: bp.id, kind: 'percent', percent: 8 });
        const split = await PartnerFees.splitForPartner(snap, bp.id);
        const gstOnList = Math.round(799 * 18 / 118 * 100) / 100;
        check('…with an own 8% fee: the partner gets price − GST − 8%; the customer\'s price is unchanged', split.grossTotal === snap.grossTotal && split.gst === snap.gst && split.technicianEarning === Math.round((799 - gstOnList - 63.92) * 100) / 100 && Math.abs(split.platformFee + split.technicianEarning + split.gst - split.grossTotal) < 0.011 && split.platformFeePercent === 8, JSON.stringify([split.technicianEarning, split.platformFee, snap.technicianEarning]));
        const back = await PartnerFees.splitForPartner(split, null);
        check('…taken back by UniteFix: the original split exactly', back.platformFee === snap.platformFee && back.technicianEarning === snap.technicianEarning && back.platformFeePercent === 12 && !back.feeSplitBefore);
        const twice = await PartnerFees.splitForPartner(split, bp.id);
        check('…sent to the partner again: split from the original, not on top of the last', twice.technicianEarning === split.technicianEarning && twice.feeSplitBefore.technicianEarning === snap.technicianEarning);

        // ── Halls ────────────────────────────────────────────────────────
        await db.insert(partnerListings).values({ businessPartnerId: bp.id, kind: 'venue', status: 'live', commissionPercent: '4' } as any).onConflictDoNothing();
        let hall = await PartnerFees.resolve('venue', { businessPartnerId: bp.id });
        check('halls: a rate set on the listing still applies', hall.source === 'listing' && Number(hall.rule.percent) === 4);
        await set({ stream: 'venue', businessPartnerId: bp.id, kind: 'fixed', fixedRupees: 2000 });
        hall = await PartnerFees.resolve('venue', { businessPartnerId: bp.id });
        check('…an own rate here wins, and the partner sees it in words', hall.source === 'own' && (await ListingService.commissionText(bp.id, 'venue')) === '₹2,000 per booking');

        // ── Partners and history ─────────────────────────────────────────
        const rows = (await api.get(`/api/admin/partner-earnings/partners?search=${encodeURIComponent('Earnings Spices')}`, staff)).body?.data as any[];
        const me = rows?.find(x => x.id === bp.id);
        check('the Partners view shows each partner\'s streams and where each rate comes from', !!me && me.streams.some((s: any) => s.stream === 'store_commission' && s.source === 'default' && /categor/.test(s.sourceLabel)) && me.streams.some((s: any) => s.stream === 'store_collection' && s.source === 'own'), JSON.stringify(me?.streams?.map((s: any) => [s.stream, s.source])));
        const opRow = (await api.get(`/api/admin/partner-earnings/partners?search=${encodeURIComponent(`QA Earn ISP ${stamp}`)}`, staff)).body?.data?.find((x: any) => x.type === 'operator' && x.id === op.id);
        check('…broadband operators without a Hub account are listed too', !!opRow && opRow.streams.find((s: any) => s.stream === 'ftth_convenience')?.source === 'own');
        const hist = (await api.get(`/api/admin/partner-earnings/history?businessPartnerId=${bp.id}`, staff)).body?.data as any[];
        check('the history lists every change for the partner, with who made it', hist?.length >= 5 && hist.every(h => h.by === sa.username), String(hist?.length));
        const audits = await db.select({ a: auditLogs.action }).from(auditLogs).where(eq(auditLogs.changedBy, sa.id));
        check('every change is in the audit log', audits.filter(a => a.a === 'partner_fee_rate_set').length >= 6 && audits.some(a => a.a === 'partner_fee_own_rate_ended') && audits.some(a => a.a === 'partner_fee_change_cancelled'));
    } finally {
        await srv.close();
        await cleanup();
    }
    process.exit(summary() ? 1 : 0);
}

async function cleanup() {
    const ids = (a: number[]) => a.length ? a.join(',') : '0';
    await db.delete(partnerFeeRules).where(inArray(partnerFeeRules.createdBy, adminIds.length ? adminIds : [0])).catch(e => console.warn('rules', e?.message));
    if (categoryId) await db.delete(marketplaceCommission).where(eq(marketplaceCommission.productCategoryId, categoryId)).catch(() => null);
    const docs: any = await db.execute(sql.raw(`SELECT unnest(ARRAY[invoice_document_id, receipt_voucher_document_id]) AS id FROM seller_orders WHERE user_id IN (${ids(userIds)})`));
    const docIds = (docs.rows ?? docs).map((r: any) => r.id).filter((x: any) => x != null);
    for (const q of [
        `DELETE FROM seller_orders WHERE user_id IN (${ids(userIds)})`,
        `DELETE FROM tax_document_lines WHERE document_id IN (${ids(docIds)})`,
        `DELETE FROM tax_documents WHERE id IN (${ids(docIds)})`,
        `DELETE FROM store_stock_reservations WHERE checkout_id IN (SELECT id FROM market_checkouts WHERE user_id IN (${ids(userIds)}))`,
        `DELETE FROM market_checkouts WHERE user_id IN (${ids(userIds)})`,
        `DELETE FROM product_orders WHERE user_id IN (${ids(userIds)})`,
        `DELETE FROM notifications WHERE user_id IN (${ids(userIds)})`,
        `DELETE FROM ftth_plans WHERE operator_id IN (${ids([operatorId, operator2Id].filter(Boolean))})`,
        `DELETE FROM ftth_operators WHERE id IN (${ids([operatorId, operator2Id].filter(Boolean))})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { console.warn(`cleanup: ${e.message.slice(0, 120)}`); } }
    await cleanupPartners(bpIds, [], [`DELETE FROM partner_listings WHERE business_partner_id IN (${ids(bpIds)})`, `DELETE FROM products WHERE id IN (${ids(productIds)})`]).catch(e => console.warn('partners', e?.message));
    await db.execute(sql.raw(`DELETE FROM products WHERE id IN (${ids(productIds)})`)).catch(() => null);
    if (categoryId) await db.delete(productCategories).where(eq(productCategories.id, categoryId)).catch(() => null);
    await db.execute(sql.raw(`DELETE FROM users WHERE id IN (${ids(userIds)})`)).catch(() => null);
    await db.execute(sql.raw(`DELETE FROM audit_logs WHERE changed_by IN (${ids(adminIds)})`)).catch(() => null);
    await db.delete(adminUsers).where(inArray(adminUsers.id, adminIds.length ? adminIds : [0])).catch(() => null);
}

main().catch(async e => { console.error(e); await cleanup().catch(() => null); process.exit(1); });
