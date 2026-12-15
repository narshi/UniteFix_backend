/**
 * The partner pay-link page paid through the Cashfree SANDBOX in a real
 * browser: the Cashfree pop-up opens over the page, a test card is paid with
 * the sandbox OTP, and the page shows paid — confirmed by the server asking
 * Cashfree, not by the browser.
 *
 *   1. npm run build
 *   2. server on 3058 with CASHFREE_PG_FLOWS=pay_links, sandbox CASHFREE_PG_* keys and
 *      CSP_FORCE=1 (the production security policy: it once blocked the hand-over to Cashfree)
 *   3. UI_BASE=http://127.0.0.1:3058 npx tsx scripts/ui-check-cashfree-paylink.ts
 *
 * Test rows are removed at the end.
 */
import { chromium, type Frame, type Page } from 'playwright';
import fs from 'fs';
import { eq } from 'drizzle-orm';
import { client, check, summary, makeSuperAdmin, gstinFor, cleanupPartners, db, ownPasswordChosen } from './lib/hub-test-kit';
import { adminUsers, businessPartners, partnerPayLinks, partnerInvoicePayments } from '../shared/schema';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerHubService } from '../server/services/partner-hub.service';

const BASE = process.env.UI_BASE ?? 'http://127.0.0.1:3058';
const OUT = process.env.UI_OUT ?? 'L:/uf-build/shots';
const stamp = Date.now().toString(36);
const bpIds: number[] = [], adminIds: number[] = [];
fs.mkdirSync(OUT, { recursive: true });
let shot = 0;
const snap = (p: Page, name: string) => p.screenshot({ path: `${OUT}/cf-${String(++shot).padStart(2, '0')}-${name}.png` }).catch(() => {});

/** The first frame (page or iframe) in which the selector is visible. */
async function findIn(p: Page, selector: string, ms = 20000): Promise<Frame | null> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        for (const f of p.frames()) {
            try { if (await f.locator(selector).first().isVisible({ timeout: 200 })) return f; } catch { /* detached */ }
        }
        await p.waitForTimeout(500);
    }
    return null;
}

async function main() {
    const api = client(BASE);
    const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
    const bp = await BusinessPartnerService.create({
        legalName: `QA Cashfree Pay ${stamp}`, displayName: 'QA Pay Co', gstin: await gstinFor('29', 'QACFP1234K'), contactPhone: `7${String(Date.now()).slice(-9)}`,
        contactEmail: `qa_cf_${stamp}@example.test`, verticalCodes: ['computer'], approvedByAdminId: sa.id, pincode: '581301', district: 'Uttara Kannada', address: 'Karwar',
    });
    bpIds.push(bp.id);
    await db.update(businessPartners).set({ stateCode: '29', stateName: 'Karnataka', hubPlan: 'pro' }).where(eq(businessPartners.id, bp.id));
    const login = await PartnerHubService.createOwnerLogin(bp.id, {});
    await ownPasswordChosen(login.username);
    const [ar] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, login.username)); adminIds.push(ar.id);
    const t = (await api.login(login.username, login.temporaryPassword))!;
    const c = await api.post('/api/hub/customers', { name: 'QA Card Payer', phone: '9811122233', email: 'qa.card@example.com' }, t);
    const inv = await api.post('/api/hub/invoices', { customerId: c.body.data.id, lines: [{ description: 'Sandbox test', hsnSac: '998713', quantity: 1, rateRupees: 10, gstRate: 18 }] }, t);
    const link = await api.post('/api/hub/pay-links', { kind: 'invoice', refId: inv.body.data.id }, t);
    check('a pay link for ₹11.80', link.status === 201 && link.body.data.amount === 11.8, JSON.stringify(link.body).slice(0, 200));

    const browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 420, height: 860 } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    // Only our own pages count: Cashfree's pages have their own policies and logs.
    page.on('console', m => { if (m.type() === 'error' && page.url().startsWith(BASE)) errors.push(m.text()); });
    try {
        await page.goto(`${BASE}${link.body.data.url}`, { waitUntil: 'networkidle' });
        await snap(page, 'pay-page');
        const btn = page.getByRole('button', { name: /Pay ₹11\.80/ });
        check('the pay page offers "Pay ₹11.80"', await btn.isVisible());
        await btn.click();

        // Cashfree's pop-up: a card form inside an iframe.
        const cardTab = await findIn(page, 'text=/^(Card|Cards|Debit\\/Credit Card|Credit \\/ Debit Card)/i', 30000);
        await snap(page, 'cashfree-opened');
        check('the Cashfree checkout opens over the page', !!cardTab, errors.join(' | ').slice(0, 300));
        if (!cardTab) return;
        await cardTab.locator('text=/^(Card|Cards|Debit\\/Credit Card|Credit \\/ Debit Card)/i').first().click();
        await page.waitForTimeout(1500);
        await snap(page, 'card-form');
        const f = await findIn(page, 'input[autocomplete="cc-number"], input[name*="card" i][name*="number" i], input[placeholder*="card number" i]', 15000);
        check('a card form is shown', !!f);
        if (!f) { for (const fr of page.frames()) console.log('frame', fr.url()); return; }
        await f.locator('input[autocomplete="cc-number"], input[name*="card" i][name*="number" i], input[placeholder*="card number" i]').first().fill('4706131211212123');   // the sandbox's own Visa test card
        const fill = async (sel: string, v: string) => { const l = f.locator(sel).first(); if (await l.count()) await l.fill(v); };
        await fill('input[autocomplete="cc-name"], input[placeholder*="name" i]', 'QA Card Payer');
        await fill('input[autocomplete="cc-exp"], input[placeholder*="MM" i]', '12/30');
        await fill('input[autocomplete="cc-csc"], input[placeholder*="CVV" i]', '123');
        await snap(page, 'card-filled');
        await f.locator('button:has-text("Pay"), button:has-text("Proceed")').last().click();
        // "Save your card securely?" — no.
        const noSave = await findIn(page, 'text=/Pay without saving/i', 8000);
        if (noSave) await noSave.locator('text=/Pay without saving/i').first().click();

        // The sandbox bank page asks for the OTP 111000 (in the pop-up, or a new tab).
        await page.waitForTimeout(5000);
        await snap(page, 'after-pay-click');
        const pages = ctx.pages();
        let otpHost: Page = page;
        for (const pg of pages) if (pg !== page) otpHost = pg;
        // Cashfree's sandbox simulator: the OTP, "SUCCESS", then submit.
        const otp = await findIn(otpHost, 'input[placeholder*="OTP" i]', 20000);
        await snap(otpHost, 'otp-page');
        if (otp) {
            await otp.locator('input[placeholder*="OTP" i]').first().fill('111000');
            await otp.getByText('SUCCESS', { exact: true }).first().click();
            await snap(otpHost, 'otp-filled');
            const submit = otp.locator('button, input[type="submit"]').filter({ hasText: /submit|continue|proceed|pay/i });
            if (await submit.count()) await submit.first().click(); else await otp.locator('button[type="submit"], input[type="submit"]').first().click({ timeout: 5000 }).catch(() => {});
        }
        check('the sandbox bank simulator takes the OTP and SUCCESS', !!otp);

        // Where the bank step ran in its own window, that window ends on our pay page (?cf_order=…) and says paid.
        if (otpHost !== page) {
            const there = await otpHost.getByText(/₹11\.80 received/).waitFor({ timeout: 45000 }).then(() => true).catch(() => false);
            await snap(otpHost, 'bank-window-end');
            check('the bank window ends on our page, which says "₹11.80 received"', there, otpHost.url());
        }
        // The original tab: the server has asked Cashfree. If Cashfree's pop-up shows a message, the customer closes it.
        let paid = await page.getByText(/₹11\.80 received/).waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
        if (!paid) {
            await snap(page, 'popup-message');
            const x = await findIn(page, 'text=/Payment (Error|failed)/i', 3000);
            if (x) await x.locator('button, [role="button"], svg').filter({ hasNot: x.locator('text=/Proceed/') }).last().click({ timeout: 3000 }).catch(() => {});
            paid = await page.getByText(/₹11\.80 received/).waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
        }
        await snap(page, 'paid');
        check('the original tab shows "₹11.80 received"', paid, (await page.locator('body').innerText().catch(() => '')).slice(0, 300));
        const [row] = await db.select().from(partnerPayLinks).where(eq(partnerPayLinks.id, link.body.data.id));
        check('…the link is paid, with a Cashfree payment id and order', row.status === 'paid' && /^cfpay_\d+/.test(row.razorpayPaymentId ?? '') && /^pl_\d+_/.test(row.razorpayOrderId ?? ''), `${row.status} ${row.razorpayPaymentId} ${row.razorpayOrderId}`);
        const pays = await db.select().from(partnerInvoicePayments).where(eq(partnerInvoicePayments.documentId, inv.body.data.id));
        check('…the invoice payment is recorded once', pays.length === 1 && pays[0].amountPaise === 1180 && pays[0].method === 'online');
        check('no page errors (CSP allows Cashfree)', !errors.some(e => /Content Security Policy|Refused to/i.test(e)), errors.filter(e => /Content Security|Refused/i.test(e)).join(' | ').slice(0, 300));
    } finally {
        await browser.close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    await new Promise(r => setTimeout(r, 1500));
    await cleanupPartners(bpIds, adminIds).catch(e => console.error('cleanup', e.message));
    process.exit(summary());
});
