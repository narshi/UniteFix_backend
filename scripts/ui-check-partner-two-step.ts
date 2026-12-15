/**
 * Browser check: Partner Hub two-step login.
 *   UI_MODE=ahead   (server started with PARTNER_MFA_FROM a date ahead)
 *     - partner with payouts: amber banner with the date, "Set up now" opens setup
 *     - partner without payouts: the dismissible "optional" note
 *     - staff: the business-partner page lists the logins with two-step on/off
 *   UI_MODE=reached (server started with PARTNER_MFA_FROM today or earlier)
 *     - partner with payouts: the full-page setup screen instead of the Hub
 *
 *   npm run build
 *   PARTNER_MFA_FROM=2099-01-01 NODE_ENV=test PORT=3058 node dist/index.js
 *   UI_MODE=ahead UI_BASE=http://127.0.0.1:3058 npx tsx scripts/ui-check-partner-two-step.ts
 */
import { chromium, type Page } from 'playwright';
import { eq } from 'drizzle-orm';
import { check, summary, makeSuperAdmin, cleanupPartners, db, ownPasswordChosen } from './lib/hub-test-kit';
import { adminUsers, businessPartners } from '../shared/schema';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerHubService } from '../server/services/partner-hub.service';

const BASE = process.env.UI_BASE ?? 'http://localhost:3000';
const OUT = process.env.SHOTS ?? '.';
const MODE = process.env.UI_MODE === 'reached' ? 'reached' : 'ahead';
const stamp = Date.now().toString(36);
const bpIds: number[] = [], adminIds: number[] = [];

const signIn = async (u: string, p: string) => (await (await fetch(`${BASE}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) })).json()) as any;
async function main() {
    const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
    const partner = async (name: string, upi: string | null) => {
        const bp = await BusinessPartnerService.create({ legalName: `${name} ${stamp}`, contactPhone: `6${String(Date.now()).slice(-9)}`, contactEmail: `qa_ui2s_${name.replace(/\W/g, '')}_${stamp}@example.test`, verticalCodes: ['electrical'], approvedByAdminId: sa.id } as any);
        bpIds.push(bp.id);
        if (upi) await db.update(businessPartners).set({ upiId: upi } as any).where(eq(businessPartners.id, bp.id));
        const ol = await PartnerHubService.createOwnerLogin(bp.id, {});
        await ownPasswordChosen(ol.username);
        const [a] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, ol.username)); adminIds.push(a.id);
        return { bp, user: ol.username, pass: ol.temporaryPassword };
    };
    const paid = await partner('QA UI Paid', 'qaui2step@okaxis');
    await new Promise(r => setTimeout(r, 5));
    const free = await partner('QA UI Free', null);

    const b = await chromium.launch();
    const errors: string[] = [];
    // One clean browser context per person, signed in before the first page
    // loads (cookie + storage), so no page's start-up can race the sign-in.
    const as = async (token: string, admin: unknown): Promise<Page> => {
        const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
        await ctx.addCookies([{ name: 'uf_s', value: token, url: BASE }, { name: 'uf_csrf', value: 'uitest', url: BASE }]);
        await ctx.addInitScript(([t, a]) => { localStorage.setItem('adminUser', a); localStorage.setItem('adminToken', t); }, [token, JSON.stringify(admin ?? {})]);
        const page = await ctx.newPage();
        page.on('pageerror', x => errors.push(x.message));
        return page;
    };
    try {
        if (MODE === 'ahead') {
            const s = await signIn(paid.user, paid.pass);
            check('date ahead: the partner with payouts signs in normally', !!s.token, JSON.stringify(s).slice(0, 120));
            const p = await as(s.token, s.admin);
            await p.goto(BASE + '/', { waitUntil: 'networkidle' });
            const banner = p.getByTestId('hub-two-step-banner');
            await banner.waitFor({ timeout: 15000 });
            const text = await banner.innerText();
            check('the Hub shows the amber banner with the date', /From \d{1,2} [A-Z][a-z]+ \d{4}, two-step login is required/.test(text), text.replace(/\s+/g, ' '));
            await p.screenshot({ path: `${OUT}/hub-two-step-banner.png` });
            await banner.getByRole('button', { name: 'Set up now' }).click();
            await p.getByText(/Two-step login is off/).waitFor({ timeout: 10000 });
            check('"Set up now" opens the two-step setup', await p.getByRole('button', { name: /Turn on|Set up/ }).first().isVisible());

            const f = await signIn(free.user, free.pass);
            const p2 = await as(f.token, f.admin);
            await p2.goto(BASE + '/', { waitUntil: 'networkidle' });
            const opt = p2.getByTestId('hub-two-step-optional');
            await opt.waitFor({ timeout: 15000 });
            check('the partner without payouts sees only the optional note, no date', (await p2.getByTestId('hub-two-step-banner').count()) === 0 && /optional/.test(await opt.innerText()));
            await p2.screenshot({ path: `${OUT}/hub-two-step-optional.png` });
            await opt.getByRole('button', { name: 'Not now' }).click();
            check('…which can be dismissed', (await p2.getByTestId('hub-two-step-optional').count()) === 0);
            await p2.reload({ waitUntil: 'networkidle' });
            check('…and stays dismissed', (await p2.getByTestId('hub-two-step-optional').count()) === 0);

            const st = await signIn(sa.username, sa.password);
            const p3 = await as(st.token, st.admin);
            await p3.goto(`${BASE}/admin/business-partners`, { waitUntil: 'networkidle' });
            await p3.getByPlaceholder('Name, code, phone, GSTIN').fill(paid.bp.partnerCode);
            await p3.locator('tr', { hasText: paid.bp.partnerCode }).getByRole('button', { name: 'Open' }).click();
            const card = p3.getByTestId('bp-two-step');
            await card.waitFor({ timeout: 15000 });
            const ct = await card.innerText();
            check('staff: the partner page lists the website login with two-step off and the date it becomes required', /two-step off/.test(ct) && /Required from/.test(ct), ct.replace(/\s+/g, ' '));
            await card.screenshot({ path: `${OUT}/bp-two-step.png` });
        } else {
            const s = await signIn(paid.user, paid.pass);
            check('date reached: the password alone no longer signs the partner in', s.mfaSetupRequired === true && !s.token);
            // A login from before the date: mint its session directly, as one would still be live.
            const jwt = (await import('jsonwebtoken')).default;
            const [row] = await db.select().from(adminUsers).where(eq(adminUsers.email, paid.user));
            const old = jwt.sign({ userId: row.id, role: 'partner', kind: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' });
            const p = await as(old, { id: row.id, username: row.username, role: 'partner' });
            await p.goto(BASE + '/', { waitUntil: 'networkidle' });
            const scr = p.getByTestId('hub-two-step-required');
            await scr.waitFor({ timeout: 15000 });
            const t = await scr.innerText();
            check('a partner still signed in from before sees the full-page setup screen instead of the Hub', /Set up two-step login to continue/.test(t) && /Sign out/.test(t), t.slice(0, 200));
            check('…with no way into the Hub pages behind it', (await p.getByLabel('Partner Hub navigation').count()) === 0);
            await p.screenshot({ path: `${OUT}/hub-two-step-required.png` });
        }
        check('no page errors', errors.length === 0, errors.join(' | '));
    } finally { await b.close(); }
}
main().catch(x => { console.error(x); check('no crash', false, x?.message); }).finally(async () => {
    await cleanupPartners(bpIds, adminIds).catch(e => console.error('cleanup', e?.message));
    process.exit(summary());
});
