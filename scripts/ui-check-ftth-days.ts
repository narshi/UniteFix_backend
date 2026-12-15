/**
 * Browser check of broadband plans in days: an ISP partner's Hub → Broadband →
 * Plans shows "30 days" and "1 month" as separate columns, and "Add duration"
 * offers Days or Months. Fails on console errors or missing text; saves
 * screenshots; removes everything it made.
 *
 *   1. PORT=3058 RATE_LIMIT_DISABLED=1 npx tsx server/index.ts
 *   2. UI_BASE=http://127.0.0.1:3058 UI_OUT=ui-shots/ftth-days npx tsx scripts/ui-check-ftth-days.ts
 */
import { chromium } from 'playwright';
import fs from 'fs';
import { eq } from 'drizzle-orm';
import { makeSuperAdmin, cleanupPartners, db, ownPasswordChosen } from './lib/hub-test-kit';
import { adminUsers } from '../shared/schema';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerHubService } from '../server/services/partner-hub.service';

const BASE = process.env.UI_BASE ?? 'http://127.0.0.1:3058';
const OUT = process.env.UI_OUT ?? 'ui-shots/ftth-days';
fs.mkdirSync(OUT, { recursive: true });
const stamp = Date.now().toString(36);
const adminIds: number[] = [], bpIds: number[] = [];
let operatorId = 0;
const errors: string[] = [];
const ok = (name: string, pass: boolean, detail = '') => { console.log(`${pass ? '  ✓' : '  ✗'} ${name}${!pass && detail ? ` — ${detail}` : ''}`); if (!pass) errors.push(name); };

const call = async (method: string, path: string, token: string, body?: unknown) => {
    const r = await fetch(`${BASE}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
};

async function main() {
    const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
    const bp = await BusinessPartnerService.create({ legalName: `QA Karavali Fibre ${stamp}`, displayName: 'Karavali Fibre', contactPhone: `7${String(Date.now()).slice(-9)}`, contactEmail: `qa_fd_ui_${stamp}@example.test`, verticalCodes: ['isp'], approvedByAdminId: sa.id } as any);
    bpIds.push(bp.id);
    const l = await PartnerHubService.createOwnerLogin(bp.id, {});
    await ownPasswordChosen(l.username);
    const [pr] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, l.username)); adminIds.push(pr.id);
    const login = await fetch(`${BASE}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: l.username, password: l.temporaryPassword }) });
    const T = (await login.json()).token as string;
    operatorId = (await call('GET', '/api/hub/me', T)).body?.data?.ftthOperatorId ?? 0;
    ok('the ISP partner has a broadband operator', !!operatorId);

    const a = await call('POST', '/api/ftth/admin/plans', T, { name: '100 Mbps · 30 days', speedMbps: 100, durationDays: 30, priceRupees: 599 });
    const b = await call('POST', '/api/ftth/admin/plans', T, { name: '100 Mbps · 1 month', speedMbps: 100, durationMonths: 1, priceRupees: 649 });
    const c = await call('POST', '/api/ftth/admin/plans', T, { name: '100 Mbps · 6 months', speedMbps: 100, durationMonths: 6, priceRupees: 3499 });
    ok('plans in days and months saved', a.status === 201 && b.status === 201 && c.status === 201, JSON.stringify([a.body, b.body, c.body]).slice(0, 300));

    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });
    page.on('pageerror', e => errors.push(`page: ${e.message.slice(0, 200)}`));
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(([tk, u]) => { (document.cookie = 'uf_s=' + encodeURIComponent(tk) + '; path=/', document.cookie = 'uf_csrf=uitest; path=/'); localStorage.setItem('adminUser', u); }, [T, JSON.stringify({ id: pr.id, username: l.username, role: 'partner' })]);
    await page.goto(`${BASE}/partner/broadband/plans`, { waitUntil: 'networkidle' });
    await page.getByText('Price grid').waitFor({ timeout: 20000 }).catch(async (e) => {
        await page.screenshot({ path: `${OUT}/not-loaded.png`, fullPage: true });
        console.log('at', page.url(), '\n', (await page.locator('body').innerText()).slice(0, 600));
        throw e;
    });
    const heads = await page.locator('thead th').allInnerTexts();
    ok('the grid has "30 days", "1 month" and "6 months" columns, shortest first', JSON.stringify(heads.map(h => h.toLowerCase())) === JSON.stringify(['speed', '30 days', '1 month', '6 months']), JSON.stringify(heads));
    ok('the list says when a days plan ends', await page.getByText('ends 11:59 PM on the last day').first().isVisible());
    await page.screenshot({ path: `${OUT}/plans-grid.png`, fullPage: true });

    await page.getByRole('button', { name: 'Add duration' }).click();
    await page.getByRole('button', { name: 'days', exact: true }).click();
    await page.locator('input[aria-label="Duration"]').fill('28');
    await page.screenshot({ path: `${OUT}/add-duration-days.png` });
    await page.getByRole('button', { name: 'Add column' }).click();
    const heads2 = await page.locator('thead th').allInnerTexts();
    ok('adding 28 days puts a "28 days" column first', heads2.map(h => h.toLowerCase())[1] === '28 days', JSON.stringify(heads2));

    await page.locator('tbody tr').first().locator('td').nth(1).locator('button').click();
    ok('pricing the 28-day cell explains when it ends', await page.getByText('ends at 11:59 PM on day 28').isVisible());
    await page.fill('#plan-price', '549');
    await page.screenshot({ path: `${OUT}/edit-28-days.png` });
    await page.getByRole('button', { name: 'Save plan' }).click();
    await page.getByText('Plan saved').first().waitFor({ timeout: 10000 });
    const saved = (await call('GET', '/api/ftth/admin/plans', T)).body?.data ?? [];
    ok('…and it is saved as a 28-day plan', saved.some((p: any) => p.durationDays === 28 && p.finalPrice === 549), JSON.stringify(saved.map((p: any) => [p.durationDays, p.durationMonths, p.finalPrice])));
    await page.screenshot({ path: `${OUT}/plans-grid-after.png`, fullPage: true });
    await browser.close();
}

main().catch(e => { errors.push(`crash: ${e?.message}`); console.error(e); }).finally(async () => {
    const { sql } = await import('drizzle-orm');
    if (operatorId) for (const q of [`DELETE FROM ftth_plans WHERE operator_id = ${operatorId}`, `DELETE FROM ftth_operators WHERE id = ${operatorId}`]) {
        try { await db.execute(sql.raw(q)); } catch (e: any) { console.log('cleanup:', e.message); }
    }
    try { await cleanupPartners(bpIds, adminIds); } catch (e: any) { console.log('cleanup:', e.message); }
    if (errors.length) { console.log(`FAILED:\n  ${errors.join('\n  ')}`); process.exit(1); }
    console.log('OK — broadband plans in days: grid, add duration, edit, save');
    process.exit(0);
});
