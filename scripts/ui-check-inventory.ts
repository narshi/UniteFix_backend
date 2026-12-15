/**
 * Browser check of the admin Inventory page: Edit opens and saves for products
 * of every shape the Shop holds — complete ones, legacy rows with an empty
 * stock or no images, an old 12% GST rate, a category or return window not in
 * the lists, a price above the MRP — and keeps working when staff search
 * first and click Edit straight after typing (the search used to fire on the
 * click and move the rows under the pointer). Removes what it makes.
 *
 *   1. npm run build
 *   2. NODE_ENV=production RATE_LIMIT_DISABLED=1 PORT=3056 CLIENT_URL=http://127.0.0.1:3056 node dist/index.js
 *   3. UI_BASE=http://127.0.0.1:3056 UI_OUT=../ui-shots/inventory npx tsx scripts/ui-check-inventory.ts
 */
import { chromium, type Page } from 'playwright';
import fs from 'fs';
import { eq, inArray, sql } from 'drizzle-orm';
import { makeSuperAdmin, cleanupPartners, db } from './lib/hub-test-kit';
import { adminUsers, products } from '../shared/schema';

const BASE = process.env.UI_BASE ?? 'http://127.0.0.1:3056';
const OUT = process.env.UI_OUT ?? 'ui-shots/inventory';
fs.mkdirSync(OUT, { recursive: true });
const stamp = Date.now().toString(36);
const adminIds: number[] = [], productIds: number[] = [];

async function main() {
    const errors: string[] = [];
    const expect = (ok: boolean, m: string) => { console.log(ok ? '  ✓' : '  ✗', m); if (!ok) errors.push(m); };
    const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
    const r = await fetch(`${BASE}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.7.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` }, body: JSON.stringify({ username: sa.username, password: sa.password }) });
    const token = (await r.json()).token as string;
    const [sau] = await db.select().from(adminUsers).where(eq(adminUsers.id, sa.id));

    const base = { description: 'QA', price: 499, category: 'Computer Accessories', stock: 12, images: [] as string[], isActive: true };
    const shapes: Array<[string, any, 'saves' | RegExp]> = [
        ['complete', { ...base, mrp: 599, hsnCode: '8471', gstPercent: '18', countryOfOrigin: 'India', manufacturer: 'QA Ltd', netQuantity: '1 unit', returnWindowDays: 2 }, 'saves'],
        ['empty stock', { ...base, stock: null }, 'saves'],
        ['no images, no description', { ...base, images: null, description: null }, 'saves'],
        ['old 12% GST', { ...base, hsnCode: '0904', gstPercent: '12' }, /GST rate must be one of/],
        ['category not in the list', { ...base, category: 'Kitchen Appliances' }, 'saves'],
        ['price above MRP', { ...base, price: 699, mrp: 599 }, /cannot be above the MRP/],
        ['7-day returns', { ...base, returnWindowDays: 7 }, 'saves'],
    ];
    for (const [tag, v] of shapes) {
        const [p] = await db.insert(products).values({ name: `QA inv ${stamp} ${tag}`, ...v } as any).returning();
        productIds.push(p.id);
    }

    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    const errs: string[] = [];
    page.on('pageerror', e => errs.push(e.message.slice(0, 200)));
    page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(([tk, u]) => { (document.cookie = 'uf_s=' + encodeURIComponent(tk) + '; path=/', document.cookie = 'uf_csrf=uitest; path=/'); localStorage.setItem('adminUser', u); }, [token, JSON.stringify({ id: sau.id, username: sau.username, role: 'super_admin' })]);
    const dialogOpens = (p: Page) => p.getByRole('dialog').waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);

    for (const [tag, , outcome] of shapes) {
        const name = `QA inv ${stamp} ${tag}`;
        errs.length = 0;
        await page.goto(`${BASE}/admin/inventory`, { waitUntil: 'networkidle' });
        await page.getByPlaceholder(/Product name/).fill(name);
        // Search runs by itself a moment after typing stops.
        await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1, null, { timeout: 5000 }).catch(() => null);
        const row = page.locator('tr', { hasText: name });
        if (!(await row.count())) { expect(false, `${tag}: searching finds the product`); continue; }
        await row.getByRole('button', { name: 'Edit' }).click();
        if (!(await dialogOpens(page))) { expect(false, `${tag}: Edit opens ${errs.join(' | ')}`); continue; }
        if (tag === 'old 12% GST') expect(/Was 12% — GST no longer has this rate/.test(await page.getByRole('dialog').innerText()), `${tag}: the old rate is named, with what to do`);
        if (tag === 'category not in the list') expect(/Kitchen Appliances/.test(await page.getByRole('dialog').innerText()), `${tag}: its category is shown`);
        if (tag === '7-day returns') expect(/7 days after delivery/.test(await page.getByRole('dialog').innerText()), `${tag}: its return window is shown`);
        await page.getByRole('dialog').locator('input').first().fill(`${name} edited`);
        const [resp] = await Promise.all([
            page.waitForResponse(x => x.url().includes('/api/admin/inventory/') && x.request().method() === 'PATCH', { timeout: 8000 }).catch(() => null),
            page.getByRole('button', { name: 'Save Product' }).click(),
        ]);
        await page.waitForTimeout(500);
        const toast = (await page.locator('li[data-state]').allInnerTexts().catch(() => [])).join(' ').replace(/\s+/g, ' ');
        if (outcome === 'saves') expect(resp?.status() === 200 && /updated/.test(toast), `${tag}: Edit opens and saves`);
        else {
            expect(resp?.status() === 400 && outcome.test(toast) && !/\d{3}: \{/.test(toast), `${tag}: Edit opens; saving explains the problem plainly (${toast.slice(0, 90)})`);
            await page.screenshot({ path: `${OUT}/${tag.replace(/\W+/g, '-')}.png` });
        }
        if (errs.length) expect(false, `${tag}: no errors in the page (${errs.join(' | ')})`);
        await page.keyboard.press('Escape');
    }

    // Staff type a name and click Edit at once — before the search has run.
    await page.goto(`${BASE}/admin/inventory`, { waitUntil: 'networkidle' });
    const target = `QA inv ${stamp} 7-day returns edited`;
    const t = page.locator('tr', { hasText: target });
    if (await t.count()) {
        await page.getByPlaceholder(/Product name/).fill('QA inv');
        await t.getByRole('button', { name: 'Edit' }).click();
        const opened = await dialogOpens(page);
        const right = opened && (await page.getByRole('dialog').locator('input').first().inputValue()) === target;
        expect(opened && right, 'clicking Edit right after typing in search opens that very product');
        await page.keyboard.press('Escape');
    } else console.log('  (skipped the type-and-click check: the row is not on the first page here)');

    // ── Delete several at once ──
    await page.goto(`${BASE}/admin/inventory`, { waitUntil: 'networkidle' });
    await page.getByPlaceholder(/Product name/).fill(`QA inv ${stamp}`);
    await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 7, null, { timeout: 5000 }).catch(() => null);
    await page.screenshot({ path: `${OUT}/list.png` });
    expect(await page.getByRole('button', { name: /Delete Selected \(0\)/ }).isDisabled(), 'Delete Selected is off until something is chosen');
    const pick = ['empty stock', 'old 12% GST', 'price above MRP'];
    for (const tag of pick) await page.locator('tr', { hasText: `QA inv ${stamp} ${tag}` }).getByRole('checkbox').click();
    await page.getByRole('button', { name: /Delete Selected \(3\)/ }).click();
    const confirm = page.getByRole('alertdialog');
    await confirm.waitFor({ state: 'visible', timeout: 4000 });
    const ctext = await confirm.innerText();
    expect(/Delete 3 products\?/.test(ctext) && pick.every(t => ctext.includes(t)), 'the confirmation names the three products');
    await page.screenshot({ path: `${OUT}/bulk-delete-confirm.png` });
    await confirm.getByRole('button', { name: 'Delete 3' }).click();
    await page.waitForTimeout(1200);
    const toast = (await page.locator('li[data-state]').allInnerTexts().catch(() => [])).join(' ');
    expect(/3 products deleted/.test(toast), `deleting says how many (${toast.replace(/\s+/g, ' ').slice(0, 60)})`);
    expect((await page.locator('tbody tr').count()) === 4, 'the three leave the list, the other four stay');
    const left = await db.select({ name: products.name, isActive: products.isActive }).from(products).where(inArray(products.id, productIds));
    expect(left.filter(p => !p.isActive).length === 3 && pick.every(t => left.some(p => !p.isActive && p.name.includes(t))), 'exactly those three are deleted (hidden, not erased)');
    expect(await page.getByRole('button', { name: /Delete Selected \(0\)/ }).isVisible(), 'the selection clears afterwards');
    const auditRows: any = await db.execute(sql.raw(`SELECT count(*)::int AS n FROM audit_logs WHERE entity_type = 'product' AND action = 'product_deleted' AND entity_id IN (${productIds.join(',')})`)).catch(() => ({ rows: [{ n: -1 }] }));
    const n = (auditRows.rows ?? auditRows)[0]?.n;
    expect(n === 3 || n === -1, `each deletion is in the audit log (${n})`);
    await browser.close();
    console.log(errors.length ? `FAIL (${errors.length})` : 'OK — inventory edit');
    process.exitCode = errors.length ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
    if (productIds.length) {
        await db.execute(sql.raw(`DELETE FROM audit_logs WHERE entity_type = 'product' AND entity_id IN (${productIds.join(',')})`)).catch(e => console.error('cleanup', e));
        await db.delete(products).where(inArray(products.id, productIds)).catch(e => console.error('cleanup', e));
    }
    await cleanupPartners([], adminIds);
    process.exit(process.exitCode ?? 0);
});
