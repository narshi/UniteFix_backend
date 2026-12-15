/**
 * Browser check: the DB console shows long results in full and copies them.
 *  - a long value is cut short in the table, opens in full (JSON laid out) on a click
 *  - Copy (one value), Copy as JSON and Copy as CSV put the right text on the clipboard
 *  - "Wrap long values" shows the whole value in the table
 *   npm run build
 *   NODE_ENV=test PORT=3058 node dist/index.js
 *   UI_BASE=http://127.0.0.1:3058 npx tsx scripts/ui-check-db-console.ts
 * Read-only queries only (SELECT of literals); cleans up its admin.
 */
import { chromium } from 'playwright';
import { sql } from 'drizzle-orm';
import { check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';

const BASE = process.env.UI_BASE ?? 'http://localhost:3000';
const OUT = process.env.SHOTS ?? '.';
const stamp = Date.now().toString(36);
let adminId = 0;

const LONG = 'x'.repeat(900);
const QUERY = `SELECT 1 AS n, json_build_object('technician', json_build_object('partner_id', 'SP00002', 'notes', '${LONG}'), 'audit', json_build_array('employee_verified')) AS report, 'a, "quoted" value' AS tricky`;

async function main() {
    const sa = await makeSuperAdmin(stamp); adminId = sa.id;
    const res: any = await (await fetch(`${BASE}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: sa.username, password: sa.password }) })).json();
    const b = await chromium.launch();
    try {
        const ctx = await b.newContext({ viewport: { width: 1360, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
        const p = await ctx.newPage();
        const errors: string[] = []; p.on('pageerror', e => errors.push(e.message));
        await p.goto(BASE + '/admin/login');
        await p.evaluate(([t, u]) => { document.cookie = 'uf_s=' + encodeURIComponent(t) + '; path=/'; document.cookie = 'uf_csrf=uitest; path=/'; localStorage.setItem('adminUser', u); }, [res.token, JSON.stringify(res.admin ?? {})]);
        await p.goto(BASE + '/admin/developer', { waitUntil: 'networkidle' });
        await p.getByRole('tab', { name: /query/i }).click();
        await p.locator('textarea').first().fill(QUERY);
        await p.getByRole('button', { name: 'Run' }).click();
        await p.getByTestId('db-cell').first().waitFor({ timeout: 15000 });

        const cell = p.getByTestId('db-cell').nth(1);
        const inner = cell.locator('div').first();
        const box = await inner.boundingBox();
        const cut = await inner.evaluate(el => el.scrollWidth > el.clientWidth);
        check('a long value is cut short in the table (capped at 320px, with the rest hidden)', !!box && box.width <= 321 && cut, JSON.stringify({ box, cut }));

        await cell.click();
        const full = p.getByTestId('db-cell-full');
        await full.waitFor();
        const shown = await full.locator('pre').innerText();
        check('clicking it shows the whole value', shown.includes(LONG) && shown.includes('SP00002') && shown.includes('employee_verified'));
        check('…with JSON laid out on separate lines', /\{\n\s+"technician": \{\n\s+"partner_id": "SP00002"/.test(shown), shown.slice(0, 120));
        check('…and says which row and column it is', /Row 1 · report ·/.test(await full.innerText()));
        await p.screenshot({ path: `${OUT}/db-console-full-value.png` });

        await p.getByTestId('db-copy-cell').click();
        // The Windows clipboard stores line breaks as CRLF; the text is the same.
        const clipCell = (await p.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
        const expected = JSON.stringify({ technician: { partner_id: 'SP00002', notes: LONG }, audit: ['employee_verified'] }, null, 2);
        const at = [...expected].findIndex((ch, k) => clipCell[k] !== ch);
        check('Copy puts the whole value on the clipboard, exactly', clipCell === expected, `${clipCell.length} vs ${expected.length} chars; first difference at ${at}: got ${JSON.stringify(clipCell.slice(Math.max(0, at - 30), at + 30))}`);

        await p.getByTestId('db-copy-json').click();
        const clipJson = JSON.parse(await p.evaluate(() => navigator.clipboard.readText()));
        check('Copy as JSON gives every row with every column', Array.isArray(clipJson) && clipJson.length === 1 && clipJson[0].n === 1
            && clipJson[0].report?.technician?.notes === LONG && clipJson[0].tricky === 'a, "quoted" value', JSON.stringify(clipJson).slice(0, 120));

        await p.getByTestId('db-copy-csv').click();
        const clipCsv = await p.evaluate(() => navigator.clipboard.readText());
        const lines = clipCsv.split('\r\n');
        check('Copy as CSV has a header row and the data row', lines.length === 2 && lines[0] === '"n","report","tricky"', lines[0]);
        check('…with commas and quotes kept intact', lines[1].endsWith(',"a, ""quoted"" value"') && lines[1].includes(LONG), lines[1].slice(-40));

        await p.getByTestId('db-wrap').click();
        const wrapped = await p.getByTestId('db-cell').nth(1).innerText();
        check('"Wrap long values" shows the whole value in the table', wrapped.includes(LONG));
        await p.screenshot({ path: `${OUT}/db-console-wrapped.png` });

        await p.getByRole('button', { name: 'Close' }).click();
        check('the full-value panel closes', (await p.getByTestId('db-cell-full').count()) === 0);
        check('no page errors', errors.length === 0, errors.join(' | '));
    } finally { await b.close(); }
}
main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    await db.execute(sql.raw(`DELETE FROM audit_logs WHERE changed_by = ${adminId || 0}`)).catch(() => {});
    await db.execute(sql.raw(`DELETE FROM auth_sessions WHERE admin_user_id = ${adminId || 0}`)).catch(() => {});
    await db.execute(sql.raw(`DELETE FROM admin_users WHERE id = ${adminId || 0}`)).catch(() => {});
    process.exit(summary());
});
