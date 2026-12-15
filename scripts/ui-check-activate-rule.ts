/**
 * Browser check: Employees page.
 *  - Add Employee has the "I have checked this person's ID documents" box, and
 *    its note says what each choice means.
 *  - Reactivate on a suspended expert whose documents were never checked shows
 *    the server's reason (not raw JSON), and the Verify button is offered.
 *   npm run build; NODE_ENV=test PORT=3058 node dist/index.js
 *   UI_BASE=http://127.0.0.1:3058 npx tsx scripts/ui-check-activate-rule.ts
 */
import { chromium } from 'playwright';
import { sql } from 'drizzle-orm';
import { check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { users, employees } from '../shared/schema';

const BASE = process.env.UI_BASE ?? 'http://localhost:3000';
const OUT = process.env.SHOTS ?? '.';
const stamp = Date.now().toString(36);
const n9 = () => String(Math.floor(100000000 + Math.random() * 899999999));
let adminId = 0, userId = 0, empId = 0;

async function main() {
    const sa = await makeSuperAdmin(stamp); adminId = sa.id;
    const login = async () => (await (await fetch(`${BASE}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: sa.username, password: sa.password }) })).json()) as any;
    const name = `QA Suspended ${stamp}`;
    const [u] = await db.insert(users).values({ phone: `7${n9()}`, username: name, email: `qa-act-${stamp}@example.test`, role: 'serviceman', isActive: false } as any).returning(); userId = u.id;
    const [e] = await db.insert(employees).values({ userId: u.id, fullName: name, partnerId: `SPZ${stamp.slice(-5)}`, documentVerificationStatus: 'suspended', isActive: false } as any).returning(); empId = e.id;

    const b = await chromium.launch();
    try {
        const p = await b.newPage({ viewport: { width: 1440, height: 1000 } });
        const errors: string[] = []; p.on('pageerror', x => errors.push(x.message));
        await p.goto(BASE + '/admin/login');
        const fresh = await login();
        await p.evaluate(([t, a]) => { document.cookie = 'uf_s=' + encodeURIComponent(t) + '; path=/'; document.cookie = 'uf_csrf=uitest; path=/'; localStorage.setItem('adminUser', a); localStorage.setItem('adminToken', t); }, [fresh.token, JSON.stringify(fresh.admin ?? {})]);
        await p.goto(`${BASE}/partners`, { waitUntil: 'networkidle' });

        // Add Employee: the tick box.
        await p.getByRole('button', { name: /Add Employee/ }).click();
        const box = p.getByTestId('add-expert-documents-checked');
        await box.waitFor({ timeout: 10000 });
        const unticked = await box.innerText();
        check('Add Employee has the "checked ID documents" box, unticked by default', /checked this person's ID documents/.test(unticked) && !(await box.locator('input').isChecked()));
        check('…unticked, it explains they start pending', /start pending/.test(unticked));
        await box.locator('input').check();
        check('…ticked, it says they start verified under your name', /start verified/.test(await box.innerText()) && /Your name is recorded/.test(await box.innerText()));
        await p.screenshot({ path: `${OUT}/add-expert-documents.png` });
        await p.keyboard.press('Escape');

        // Reactivate refused, with a readable reason.
        await p.getByPlaceholder('Name, partner ID, phone, email…').fill(`SPZ${stamp.slice(-5)}`);
        const row = p.locator('tr', { hasText: name });
        await row.waitFor({ timeout: 15000 });
        check('a suspended expert offers Verify as well as Reactivate', await row.getByRole('button', { name: /Verify/ }).isVisible() && await row.getByRole('button', { name: /Reactivate/ }).isVisible());
        await row.getByRole('button', { name: /Reactivate/ }).click();
        const toast = p.getByText(/No record shows .* documents were ever checked/);
        await toast.first().waitFor({ timeout: 10000 });
        const toastText = await toast.first().innerText();
        check('Reactivate is refused with the reason in plain words', !toastText.includes('{') && /use Verify/.test(toastText), toastText);
        await p.screenshot({ path: `${OUT}/reactivate-refused.png` });
        const [still] = (await db.execute(sql`SELECT document_verification_status s FROM employees WHERE id = ${e.id}`) as any).rows;
        check('…and the expert stays suspended', still?.s === 'suspended');
        check('no page errors', errors.length === 0, errors.join(' | '));
    } finally { await b.close(); }
}
main().catch(x => { console.error(x); check('no crash', false, x?.message); }).finally(async () => {
    await db.execute(sql`DELETE FROM audit_logs WHERE entity_type = 'employee' AND entity_id = ${empId}`).catch(() => {});
    await db.execute(sql`DELETE FROM employees WHERE id = ${empId}`).catch(() => {});
    await db.execute(sql`DELETE FROM users WHERE id = ${userId}`).catch(() => {});
    await db.execute(sql`DELETE FROM audit_logs WHERE changed_by = ${adminId}`).catch(() => {});
    await db.execute(sql`DELETE FROM auth_sessions WHERE admin_user_id = ${adminId}`).catch(() => {});
    await db.execute(sql`DELETE FROM admin_users WHERE id = ${adminId}`).catch(() => {});
    process.exit(summary());
});
