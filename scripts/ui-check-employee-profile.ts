/**
 * Browser check: the admin employee page shows who the expert is and how they
 * got here (About panels) and one timeline (Activity, the first tab).
 *   npm run build
 *   NODE_ENV=test PORT=3058 node dist/index.js
 *   UI_BASE=http://127.0.0.1:3058 npx tsx scripts/ui-check-employee-profile.ts
 * Local database only; cleans up after itself.
 */
import { chromium } from 'playwright';
import { sql } from 'drizzle-orm';
import { check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { users, employees, businessPartners, authSessions } from '../shared/schema';

const BASE = process.env.UI_BASE ?? 'http://localhost:3000';
const OUT = process.env.SHOTS ?? '.';
const stamp = Date.now().toString(36);
const n9 = () => String(Math.floor(100000000 + Math.random() * 899999999));
let adminId = 0, userId = 0, empId = 0, bpId = 0;

async function main() {
    const sa = await makeSuperAdmin(stamp); adminId = sa.id;
    const login = async () => (await (await fetch(`${BASE}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: sa.username, password: sa.password }) })).json()) as any;
    const res = await login();
    const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${res.token}` };

    const [bp] = await db.insert(businessPartners).values({ partnerCode: `QAUI-${stamp}`, legalName: `QA UI Partner ${stamp}`, displayName: `Sirsi Cool Care ${stamp}`, contactName: 'Ravi', contactPhone: `9${n9()}`, district: 'Uttara Kannada', status: 'active' } as any).returning();
    bpId = bp.id;
    const [u] = await db.insert(users).values({ phone: `7${n9()}`, username: 'Manju Naik', role: 'serviceman', isActive: true, phoneVerified: true } as any).returning(); userId = u.id;
    const [e] = await db.insert(employees).values({
        userId: u.id, fullName: 'Manju Naik', partnerId: `SPU${stamp.slice(-5)}`, partnerType: 'Partner staff', managedByPartnerId: bp.id,
        partnerCommissionType: 'percent', partnerCommissionValue: '15', documentVerificationStatus: 'pending', isActive: false,
        experienceYears: 6, gender: 'male', services: ['AC repair', 'Fridge'], aadhaarNumber: '987698769876', aadhaarDocUrl: 'https://example.test/a.jpg',
    } as any).returning(); empId = e.id;
    await db.insert(authSessions).values({ userId: u.id, kind: 'app', role: 'serviceman', platform: 'android', appVersion: '1.0.41', city: 'Sirsi', country: 'IN', createdAt: new Date(Date.now() - 2 * 86_400_000), lastSeenAt: new Date() } as any);
    // Staff verify them from the Employees page: now recorded.
    await fetch(`${BASE}/api/admin/servicemen/${e.id}/approve`, { method: 'POST', headers: H, body: '{}' });

    const b = await chromium.launch();
    try {
        const p = await b.newPage({ viewport: { width: 1440, height: 1500 } });
        const errors: string[] = []; p.on('pageerror', x => errors.push(x.message));
        await p.goto(BASE + '/admin/login');
        const fresh = await login();
        await p.evaluate(([t, a]) => { document.cookie = 'uf_s=' + encodeURIComponent(t) + '; path=/'; document.cookie = 'uf_csrf=uitest; path=/'; localStorage.setItem('adminUser', a); }, [fresh.token, JSON.stringify(fresh.admin ?? {})]);
        await p.goto(`${BASE}/partners/${e.id}`, { waitUntil: 'networkidle' });
        await p.getByTestId('employee-about').waitFor({ timeout: 15000 });
        const about = await p.getByTestId('employee-about').innerText();
        check('How they joined: added by a partner in Partner Hub', /Added by a partner in Partner Hub/.test(about));
        check('Partner: name, code, role, commission and contact', about.includes(`Sirsi Cool Care ${stamp}`) && about.includes(`QAUI-${stamp}`) && /Technician/.test(about) && /15% per job/.test(about) && /Ravi/.test(about));
        check('Verification: who verified, masked Aadhaar with the document noted', (await p.getByTestId('about-verified-by').innerText()).includes(sa.username) && /••••9876 · document uploaded/.test(about) && !about.includes('987698769876'));
        check('Sign-ins and devices: the phone in use', /android · app 1\.0\.41 · Sirsi, IN/.test(about) && /Last seen/.test(about));
        check('Personal: experience', /6 years/.test(about));
        const activity = await p.getByTestId('employee-activity').innerText();
        check('Activity is the first tab and shows the verification by name', /Verified · by /.test(activity) && activity.includes(sa.username));
        check('…and the sign-in', /Signed in/.test(activity) && /android/.test(activity));
        await p.screenshot({ path: `${OUT}/employee-profile.png`, fullPage: true });
        await p.getByRole('button', { name: /^Sign-ins/ }).click();
        const filtered = await p.getByTestId('activity-item').allInnerTexts();
        check('the activity filter shows only that kind', filtered.length >= 1 && filtered.every(t => /Signed (in|out)/.test(t)), filtered.join(' | '));
        check('no page errors', errors.length === 0, errors.join(' | '));
    } finally { await b.close(); }
}
main().catch(x => { console.error(x); check('no crash', false, x?.message); }).finally(async () => {
    await db.execute(sql`DELETE FROM audit_logs WHERE entity_type = 'employee' AND entity_id = ${empId}`).catch(() => {});
    await db.execute(sql`DELETE FROM notifications WHERE user_id = ${userId}`).catch(() => {});
    await db.execute(sql`DELETE FROM partner_wallets WHERE partner_id = ${empId}`).catch(() => {});
    await db.execute(sql`DELETE FROM employees WHERE id = ${empId}`).catch(() => {});
    await db.execute(sql`DELETE FROM auth_sessions WHERE user_id = ${userId}`).catch(() => {});
    await db.execute(sql`DELETE FROM users WHERE id = ${userId}`).catch(() => {});
    await db.execute(sql`DELETE FROM business_partners WHERE id = ${bpId}`).catch(() => {});
    await db.execute(sql`DELETE FROM audit_logs WHERE changed_by = ${adminId}`).catch(() => {});
    await db.execute(sql`DELETE FROM auth_sessions WHERE admin_user_id = ${adminId}`).catch(() => {});
    await db.execute(sql`DELETE FROM admin_users WHERE id = ${adminId}`).catch(() => {});
    process.exit(summary());
});
