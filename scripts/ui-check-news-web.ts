/**
 * Browser check of reading newspapers on the web — for iPhone and computer
 * readers, who have no app: a shared link offers "Read the full paper",
 * asks them to sign in (phone + SMS code, Firebase), then opens the same
 * page-turn reader with the paper's ad and a Back button; the follow page
 * follows the paper and lists recent editions. Android keeps "Open in the
 * app"; with sign-in not set up, iPhone keeps the old card.
 *
 * Firebase itself is not reached (no real SMS from a test): the check loads
 * its modules under the site's security policy with a dummy key and expects
 * the "not available" message; the signed-in steps use a session for a
 * throwaway reader. Saves screenshots; removes everything it made.
 *
 *   1. npm run build
 *   2. NODE_ENV=production RATE_LIMIT_DISABLED=1 NEWS_STORAGE=local PORT=3056 CLIENT_URL=http://127.0.0.1:3056 PUBLIC_APP_URL=http://127.0.0.1:3056 FIREBASE_WEB_API_KEY=AIzaSyUiCheckDummyKey000000000000000000 node dist/index.js
 *   3. UI_BASE=http://127.0.0.1:3056 UI_OUT=../ui-shots/news-web npx tsx scripts/ui-check-news-web.ts
 */
import { chromium, type Page, type BrowserContext } from 'playwright';
import fs from 'fs';
import jwt from 'jsonwebtoken';
import { and, eq, inArray } from 'drizzle-orm';
import { makeSuperAdmin, gstinFor, cleanupPartners, db, ownPasswordChosen } from './lib/hub-test-kit';
import { adminUsers, businessPartners, users, newsPapers, newsEditions, newsAds, newsFollows, newsReads } from '../shared/schema';
import { BusinessPartnerService } from '../server/services/business-partner.service';
import { PartnerHubService } from '../server/services/partner-hub.service';

const BASE = process.env.UI_BASE ?? 'http://127.0.0.1:3056';
const OUT = process.env.UI_OUT ?? 'ui-shots/news-web';
const SAMPLE = 'L:/UF/ತತ್ತ್ವನಿಷ್ಠ 01-09-2026_261010_000215.pdf';
fs.mkdirSync(OUT, { recursive: true });
const stamp = Date.now().toString(36);
const adminIds: number[] = [], bpIds: number[] = [], userIds: number[] = [];
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-A146B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ist = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAAAASUVORK5CYII=', 'base64');

let ipN = 10;
async function login(username: string, password: string): Promise<string | null> {
    const r = await fetch(`${BASE}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.8.${ipN++}` }, body: JSON.stringify({ username, password }) });
    return (await r.json().catch(() => null))?.token ?? null;
}
const call = async (method: string, path: string, token: string, body?: unknown) => {
    const r = await fetch(`${BASE}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
};

async function main() {
    const errors: string[] = [];
    const fail = (m: string) => { errors.push(m); console.log('  ✗', m); };
    const ok = (m: string) => console.log('  ✓', m);
    const expect = (cond: boolean, m: string) => (cond ? ok(m) : fail(m));

    const cfg = await (await fetch(`${BASE}/api/public/news/web-signin`)).json();
    expect(cfg?.data?.enabled === true && /^AIza/.test(cfg.data.apiKey) && /firebaseapp\.com$/.test(cfg.data.authDomain), 'the server hands out the Firebase web settings');

    // ── A live paper with one edition, on a Paper Pro trial with an ad ──
    const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
    const staff = (await login(sa.username, sa.password))!;
    const bp = await BusinessPartnerService.create({ legalName: `Web Read Publications ${stamp}`, displayName: 'Karavali Web', gstin: await gstinFor('29', 'KRWEB1234K'), contactPhone: `7${String(Date.now()).slice(-9)}`, contactEmail: `qa_newsweb_${stamp}@example.test`, verticalCodes: ['media'], approvedByAdminId: sa.id, pincode: '581301', district: 'Uttara Kannada', address: 'Karwar' });
    bpIds.push(bp.id);
    const [bpRow] = await db.select({ code: businessPartners.partnerCode }).from(businessPartners).where(eq(businessPartners.id, bp.id));
    await db.update(businessPartners).set({ stateCode: '29', stateName: 'Karnataka' }).where(eq(businessPartners.id, bp.id));
    const l = await PartnerHubService.createOwnerLogin(bp.id, {});
    await ownPasswordChosen(l.username);
    const [pr] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, l.username)); adminIds.push(pr.id);
    const T = (await login(l.username, l.temporaryPassword))!;
    await call('PUT', '/api/hub/news/paper', T, { name: 'Karavali Web Daily', language: 'kannada', city: 'Karwar', frequency: 'daily', description: 'District news for Karwar and Ankola.' });
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(SAMPLE)], { type: 'application/pdf' }), 'edition.pdf');
    fd.append('preview', new Blob([PNG], { type: 'image/png' }), 'preview.png');
    fd.append('editionDate', ist()); fd.append('headline', 'ಕಾರವಾರ ಬಂದರು ವಿಸ್ತರಣೆಗೆ ಅನುಮೋದನೆ'); fd.append('pageCount', '6');
    const up = await fetch(`${BASE}/api/hub/news/editions`, { method: 'POST', headers: { Authorization: `Bearer ${T}` }, body: fd });
    if (up.status !== 201) throw new Error(`upload ${up.status} ${await up.text()}`);
    await call('POST', '/api/hub/news/submit', T);
    const [paper] = await db.select().from(newsPapers).where(eq(newsPapers.businessPartnerId, bp.id));
    const rv = await call('POST', `/api/admin/hub/news/papers/${paper.id}/review`, staff, { decision: 'approve' });
    if (rv.status !== 200) throw new Error(`approve ${rv.status}`);
    const [ed] = await db.select().from(newsEditions).where(eq(newsEditions.paperId, paper.id));
    await db.update(newsPapers).set({ proTrialEndsAt: new Date(Date.now() + 7 * 86_400_000) } as any).where(eq(newsPapers.id, paper.id));
    await db.insert(newsAds).values({ paperId: paper.id, title: 'Shri Durga Sweets — Deepavali offer', advertiser: 'Shri Durga Sweets', imageUrl: `${BASE}/favicon.ico`, linkUrl: 'https://example.test/sweets', startsOn: ist(), endsOn: ist(), status: 'active' } as any);

    // A reader with an account (as if they had just signed in on the web).
    const [u] = await db.insert(users).values({ phone: `+918${String(Date.now()).slice(-9)}`, username: 'QA Web Reader', role: 'user', isActive: true } as any).returning();
    userIds.push(u.id);
    const access = jwt.sign({ userId: u.id, role: 'user' }, process.env.JWT_SECRET as string, { expiresIn: '1h' });
    const sessionFor = (accessToken: string) => JSON.stringify({ accessToken, refreshToken: 'not-a-real-refresh-token', phone: u.phone, name: 'QA Web Reader' });

    const browser = await chromium.launch();
    const watch = (page: Page, tag: string) => {
        page.on('console', m => {
            const t = m.text();
            if (m.type() !== 'error' || /favicon|Failed to load resource/.test(t)) return;
            // Firebase's own complaint about the dummy key is the expected outcome.
            if (/api-key-not-valid|API key not valid|invalid-api-key|identitytoolkit/i.test(t)) return;
            errors.push(`${tag}: ${t.slice(0, 220)}`);
        });
        page.on('pageerror', e => errors.push(`${tag}: ${e.message.slice(0, 200)}`));
    };
    const overflow = async (page: Page, tag: string) => { if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail(`${tag}: horizontal overflow`); };
    const phone = async (ua: string, width = 390): Promise<BrowserContext> => browser.newContext({ viewport: { width, height: 844 }, userAgent: ua, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const shared = `${BASE}/news/e/${ed.publicToken}`;

    // ── iPhone, signed out ──
    console.log('iPhone, signed out');
    const ictx = await phone(IPHONE);
    const ip = await ictx.newPage(); watch(ip, 'iphone');
    await ip.goto(shared, { waitUntil: 'networkidle' });
    let body = await ip.locator('body').innerText();
    expect(/Read all 6 pages free/.test(body) && await ip.getByRole('button', { name: 'Read the full paper' }).isVisible(), 'the shared link offers "Read the full paper"');
    expect(/iPhone app is on its way/.test(body), '…and says the iPhone app is coming');
    expect(!/Share this link with someone on Android/.test(body), '…no longer sends them away');
    await overflow(ip, 'iphone shared');
    await ip.screenshot({ path: `${OUT}/iphone-shared.png`, fullPage: true });
    await ip.getByRole('button', { name: 'Read the full paper' }).click();
    await ip.waitForSelector('[role=dialog]');
    expect(/Sign in to read/.test(await ip.locator('[role=dialog]').innerText()), 'reading asks them to sign in with their number');
    await ip.screenshot({ path: `${OUT}/iphone-signin.png` });
    await ip.fill('#uf-phone', '12345');
    await ip.getByRole('button', { name: 'Send code' }).click();
    expect(/10-digit mobile number/.test(await ip.locator('[role=alert]').innerText()), 'a short number is caught before any SMS');
    await ip.fill('#uf-phone', '98765 43210');
    await ip.getByRole('button', { name: 'Send code' }).click();
    try { await ip.waitForFunction(() => /isn't available on this website|Something went wrong|No connection/.test(document.querySelector('[role=alert]')?.textContent ?? ''), null, { timeout: 30_000 }); } catch { /* reported below */ }
    const fbMsg = (await ip.locator('[role=alert]').innerText().catch(() => '')) ?? '';
    expect(/isn't available on this website/.test(fbMsg), `Firebase loads under the site's security policy and a bad key is explained (${fbMsg.slice(0, 80)})`);
    await ip.screenshot({ path: `${OUT}/iphone-signin-error.png` });
    await ip.keyboard.press('Escape');
    expect(!(await ip.locator('[role=dialog]').isVisible()), 'Escape closes the sign-in');

    // ── iPhone, signed in: read ──
    console.log('iPhone, signed in');
    await ip.evaluate(s => localStorage.setItem('uf-news-session', s), sessionFor(access));
    await ip.reload({ waitUntil: 'networkidle' });
    body = await ip.locator('body').innerText();
    expect(/Signed in as/.test(body) && /QA Web Reader/.test(body), 'shows who is signed in, with Sign out');
    await Promise.all([ip.waitForURL(/\/news\/read\/\d+\?exp=\d+&sig=/, { timeout: 15_000 }), ip.getByRole('button', { name: 'Read the full paper' }).click()]);
    ok('"Read the full paper" opens the reader with a signed link');
    try { await ip.waitForSelector('.stf__parent, [aria-label="Newspaper pages, swipe to turn"] img', { timeout: 45_000 }); } catch { fail('reader: the book did not appear'); }
    await ip.waitForTimeout(2500);
    body = await ip.locator('body').innerText();
    expect(await ip.getByRole('button', { name: 'Back' }).isVisible(), 'the web reader has a Back button');
    expect(/Shri Durga Sweets — Deepavali offer/.test(body) && /Sponsored/.test(body), "the paper's ad shows on the web reader");
    expect(/Page 1 of 6/.test(body), 'the reader shows page 1 of 6');
    const [read] = await db.select().from(newsReads).where(and(eq(newsReads.userId, u.id), eq(newsReads.editionId, ed.id)));
    expect(!!read, 'the read is counted for the paper');
    const [adRow] = await db.select().from(newsAds).where(eq(newsAds.paperId, paper.id));
    expect(adRow.views === 1, `the ad view is counted (${adRow.views})`);
    const box = await ip.evaluate(() => { const h = document.querySelector('[aria-label="Newspaper pages, swipe to turn"]')!.getBoundingClientRect(); return { top: h.top, bottom: h.bottom, vh: window.innerHeight }; });
    expect(box.top >= 55 && box.bottom <= box.vh, `the pages sit below the top bar and inside the screen (${JSON.stringify(box)})`);
    await overflow(ip, 'iphone reader');
    await ip.screenshot({ path: `${OUT}/iphone-reader.png` });
    await ip.getByRole('button', { name: 'Next page' }).click();
    await ip.waitForTimeout(1500);
    expect(/Page 2 of 6|Page 3 of 6/.test(await ip.locator('body').innerText()), 'pages turn');
    await ip.getByRole('button', { name: 'Hide the ad' }).click();
    expect(!/Sponsored/.test(await ip.locator('body').innerText()), 'the ad can be hidden');
    await ip.getByRole('button', { name: 'Back' }).click();
    await ip.waitForURL(/\/news\/e\//, { timeout: 10_000 }).then(() => ok('Back returns to the shared page'), () => fail('Back did not return to the shared page'));

    // ── iPhone, signed in: follow page ──
    await ip.goto(`${BASE}/news/p/${bpRow.code}`, { waitUntil: 'networkidle' });
    await ip.waitForTimeout(500);
    body = await ip.locator('body').innerText();
    expect(/Follow Karavali Web Daily/.test(body) && /Recent editions/i.test(body) && /Today/.test(body), 'the follow page offers Follow and lists recent editions');
    await ip.getByRole('button', { name: 'Follow', exact: true }).click();
    await ip.waitForSelector('text=You follow Karavali Web Daily', { timeout: 10_000 }).catch(() => null);
    const [f] = await db.select().from(newsFollows).where(and(eq(newsFollows.userId, u.id), eq(newsFollows.paperId, paper.id)));
    expect(!!f && f.source === 'web', `Follow is saved, marked as from the web (${f?.source})`);
    await ip.reload({ waitUntil: 'networkidle' }); await ip.waitForTimeout(600);
    expect(/You follow Karavali Web Daily/.test(await ip.locator('body').innerText()), '…and stays shown as followed');
    await overflow(ip, 'iphone paper');
    await ip.screenshot({ path: `${OUT}/iphone-paper.png`, fullPage: true });

    // ── An expired session asks to sign in again ──
    await ip.evaluate(s => localStorage.setItem('uf-news-session', s), sessionFor('expired.token.value'));
    await ip.goto(shared, { waitUntil: 'networkidle' });
    await ip.getByRole('button', { name: 'Read the full paper' }).click();
    await ip.waitForSelector('[role=dialog]', { timeout: 10_000 }).then(() => ok('an expired session asks them to sign in again'), () => fail('expired session: no sign-in'));
    await ictx.close();

    // ── Small phone (320) and computer ──
    const small = await phone(IPHONE, 320); const sp = await small.newPage(); watch(sp, 'iphone-320');
    await sp.goto(shared, { waitUntil: 'networkidle' });
    await overflow(sp, 'iphone 320 shared');
    await sp.getByRole('button', { name: 'Read the full paper' }).click();
    await sp.waitForSelector('[role=dialog]');
    await overflow(sp, 'iphone 320 sign-in');
    await sp.screenshot({ path: `${OUT}/iphone-320-signin.png` });
    await small.close();
    const desk = await browser.newPage({ viewport: { width: 1280, height: 860 } }); watch(desk, 'desktop');
    await desk.goto(shared, { waitUntil: 'networkidle' });
    body = await desk.locator('body').innerText();
    expect(/Read the full paper/.test(body) && /On an Android phone\?/.test(body), 'a computer can read too, with the app link for Android');
    await desk.getByRole('button', { name: 'Read the full paper' }).click();
    await desk.waitForSelector('[role=dialog]');
    await desk.screenshot({ path: `${OUT}/desktop-signin.png` });

    // ── Android keeps the app ──
    const actx = await phone(ANDROID); const ap = await actx.newPage(); watch(ap, 'android');
    await ap.goto(shared, { waitUntil: 'networkidle' });
    body = await ap.locator('body').innerText();
    expect(/Open in the UniteFix app/.test(body) && !/Read the full paper/.test(body), 'Android still opens the app');
    await actx.close();

    // ── Sign-in not set up: iPhone sees the old card ──
    const octx = await phone(IPHONE); const op = await octx.newPage(); watch(op, 'iphone-off');
    await op.route('**/api/public/news/web-signin', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { enabled: false } }) }));
    await op.goto(shared, { waitUntil: 'networkidle' });
    body = await op.locator('body').innerText();
    expect(!/Read the full paper/.test(body) && /Android phone\? Get it on Google Play/.test(body), 'without the Firebase settings, iPhone keeps the app card');
    await octx.close();

    await browser.close();
    console.log(errors.length ? `FAIL\n${errors.join('\n')}` : 'OK — web reading for iPhone and computers');
    process.exitCode = errors.length ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
    try {
        if (bpIds.length) {
            const papers = await db.select({ id: newsPapers.id }).from(newsPapers).where(inArray(newsPapers.businessPartnerId, bpIds));
            if (papers.length) {
                const left = await db.select({ k: newsEditions.fileKey }).from(newsEditions).where(inArray(newsEditions.paperId, papers.map(p => p.id)));
                const { NewsStorage } = await import('../server/lib/news-storage');
                for (const x of left) if (x.k) await NewsStorage.remove(x.k);
            }
        }
    } catch (e) { console.error('file cleanup', e); }
    const uids = userIds.join(',') || '0';
    await cleanupPartners(bpIds, adminIds, [
        `DELETE FROM news_events WHERE user_id IN (${uids})`,
        `DELETE FROM news_reads WHERE user_id IN (${uids})`,
        `DELETE FROM news_follows WHERE user_id IN (${uids})`,
        `DELETE FROM refresh_tokens WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
    ]);
    process.exit(process.exitCode ?? 0);
});
