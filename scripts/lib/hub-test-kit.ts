/**
 * Test kit for the Partner Hub smoke suites.
 *
 * Boots the REAL route stack (registerRoutes — every global guard, the
 * capability map, rate limits) on a random local port, so the suites test
 * what production runs rather than handlers in isolation. Talks to the local
 * database from .env. Fixtures are tagged with a run stamp and removed at the
 * end of each suite.
 */

import 'dotenv/config';
import express from 'express';
import type { AddressInfo } from 'net';
import bcrypt from 'bcrypt';
import { db, runStartupMigrations } from '../../server/db';
import { registerRoutes } from '../../server/routes';
import { adminUsers } from '../../shared/schema';
import { webSessionFromCookie } from '../../server/lib/web-session';

export const results: Array<{ name: string; pass: boolean }> = [];
export function check(name: string, pass: boolean, detail = '') {
    results.push({ name, pass });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
export function summary(): number {
    const passed = results.filter(r => r.pass).length;
    console.log(`\n${passed}/${results.length} passed`);
    return passed === results.length ? 0 : 1;
}

export async function bootServer() {
    // The local box reaches rate limits fast when a suite logs in many times.
    process.env.RATE_LIMIT_DISABLED = '1';
    // Never upload test files to the real CDN: force the dev (data-URI) path.
    delete process.env.CLOUDINARY_CLOUD_NAME; delete process.env.CLOUDINARY_API_KEY; delete process.env.CLOUDINARY_API_SECRET;
    // Never send real email or SMS from a test run.
    for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'ADMIN_ALERT_EMAIL', 'MSG91_API_KEY', 'TWILIO_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE']) delete process.env[k];
    // Couriers: never book a real parcel from a test.
    process.env.DELHIVERY_MODE = 'mock'; delete process.env.DELHIVERY_API_KEY;
    process.env.INDIA_POST_MODE = 'mock'; for (const k of ['INDIA_POST_USERNAME', 'INDIA_POST_PASSWORD', 'INDIA_POST_PROXY_URL']) delete process.env[k];
    await runStartupMigrations();
    const app = express();
    // Keeps the untouched request bytes, exactly as server/index.ts does: the
    // webhook routes verify their signature against req.rawBody.
    app.use(express.json({ limit: '5mb', verify: (req, _res, buf) => { if (buf?.length) (req as any).rawBody = Buffer.from(buf); } }));
    app.use(express.urlencoded({ extended: false }));
    app.use(webSessionFromCookie());   // the website's sign-in cookie, as in server/index.ts
    const server = await registerRoutes(app);
    app.use((err: any, _req: any, res: any, _next: any) => {
        if (err?.name === 'ZodError') return res.status(400).json({ success: false, message: 'Invalid input', issues: err.issues });
        if (err?.code === '23505') return res.status(409).json({ success: false, message: 'duplicate' });
        res.status(err.status || 500).json({ success: false, message: err.message });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, close: () => new Promise<void>(r => server.close(() => r())) };
}

/** Temporary passwords the kit replaced on first sign-in → the password chosen. */
const replaced = new Map<string, string>();

export function client(base: string) {
    const call = async (method: string, path: string, opts: { token?: string | null; body?: any; form?: FormData } = {}) => {
        const headers: Record<string, string> = {};
        if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
        let body: any;
        if (opts.form) body = opts.form;
        else if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
        const res = await fetch(base + path, { method, headers, body });
        const text = await res.text();
        let json: any = null;
        try { json = JSON.parse(text); } catch { json = { raw: text }; }
        return { status: res.status, body: json };
    };
    return {
        get: (p: string, token?: string | null) => call('GET', p, { token }),
        post: (p: string, body?: any, token?: string | null) => call('POST', p, { body, token }),
        put: (p: string, body?: any, token?: string | null) => call('PUT', p, { body, token }),
        patch: (p: string, body?: any, token?: string | null) => call('PATCH', p, { body, token }),
        del: (p: string, token?: string | null) => call('DELETE', p, { token }),
        upload: (p: string, form: FormData, token?: string | null) => call('POST', p, { form, token }),
        /**
         * Sign in. A Hub login on a temporary password chooses its own first,
         * as a real partner must (the new one is `${password}-own`), unless
         * `keepTemporary` is set to test that gate itself.
         */
        async login(username: string, password: string, opts: { keepTemporary?: boolean } = {}): Promise<string | null> {
            // Signing in again with the temporary password a suite was given: use the one chosen for it.
            const pw = replaced.get(`${username}\u0000${password}`) ?? password;
            const r = await call('POST', '/api/admin/auth/login', { body: { username, password: pw } });
            const token: string | null = r.body?.token ?? null;
            if (token && !opts.keepTemporary) {
                // Read the flag directly: /api/hub/me has side effects (it sets up a broadband operator) that suites test.
                const { eq } = await import('drizzle-orm');
                const [row] = await db.select({ must: adminUsers.mustChangePassword }).from(adminUsers).where(eq(adminUsers.username, username)).limit(1);
                if (row?.must) {
                    const ch = await call('POST', '/api/hub/password', { token, body: { currentPassword: pw, newPassword: `${pw}-own` } });
                    if (ch.status === 200) replaced.set(`${username}\u0000${password}`, `${pw}-own`);
                }
            }
            return token;
        },
    };
}

/** A throwaway super_admin for staff-side steps. */
export async function makeSuperAdmin(stamp: string) {
    const password = `Sa-${stamp}-pw!`;
    const [row] = await db.insert(adminUsers).values({
        username: `qa_sa_${stamp}`, email: `qa_sa_${stamp}@example.test`, password: await bcrypt.hash(password, 10), role: 'super_admin', isActive: true,
    }).returning();
    return { id: row.id, username: row.username, password };
}

/** Valid GSTIN for a state + PAN-shaped body, with the right check digit. */
export async function gstinFor(stateCode: string, pan: string, entity = '1') {
    const { gstinCheckDigit } = await import('../../shared/hub');
    const first14 = `${stateCode}${pan}${entity}Z`;
    return first14 + gstinCheckDigit(first14);
}

/** A tiny but real PDF, for document uploads. */
export function tinyPdf(label: string) {
    const pdf = `%PDF-1.1\n1 0 obj<<>>endobj\ntrailer<<>>\n%${label}\n%%EOF`;
    return new Blob([pdf], { type: 'application/pdf' });
}

export { db };

/**
 * Remove every Hub fixture belonging to these partners and logins. Runs the
 * deletes in passes so foreign-key order does not matter; tables that a
 * later phase adds are listed here too and skipped when absent.
 */
export async function cleanupPartners(bpIds: number[], adminIds: number[] = [], extra: string[] = []) {
    // `extra` alone is a reason to run: suites with no partner or admin of
    // their own (payment guards, booking advance) pass only their own deletes,
    // and returning here left every fixture of theirs in the database.
    if (!bpIds.length && !adminIds.length && !extra.length) return;
    const { sql } = await import('drizzle-orm');
    const bp = bpIds.length ? bpIds.join(',') : '0';
    const ad = adminIds.length ? adminIds.join(',') : '0';
    const stmts = [
        // Before the test's own statements: those often delete catalogue
        // services, which a partner's service list points at.
        `DELETE FROM partner_services WHERE business_partner_id IN (${bp})`,
        `DELETE FROM partner_technician_invites WHERE business_partner_id IN (${bp})`,
        ...extra,
        `UPDATE tax_documents SET original_document_id = NULL WHERE issuer_partner_id IN (${bp}) OR recipient_partner_id IN (${bp})`,
        `UPDATE partner_quotations SET invoice_document_id = NULL WHERE business_partner_id IN (${bp})`,
        `DELETE FROM partner_invoice_payments WHERE business_partner_id IN (${bp})`,
        `DELETE FROM tax_document_lines WHERE document_id IN (SELECT id FROM tax_documents WHERE issuer_partner_id IN (${bp}) OR recipient_partner_id IN (${bp}))`,
        `DELETE FROM tax_documents WHERE issuer_partner_id IN (${bp}) OR recipient_partner_id IN (${bp})`,
        `DELETE FROM document_series WHERE series_key ~ '^bp-(${bpIds.join('|') || '0'})-'`,
        `DELETE FROM partner_quotations WHERE business_partner_id IN (${bp})`,
        `DELETE FROM partner_customers WHERE business_partner_id IN (${bp})`,
        `DELETE FROM partner_purchase_bills WHERE business_partner_id IN (${bp})`,
        `DELETE FROM settlement_runs WHERE business_partner_id IN (${bp})`,
        `DELETE FROM business_partner_ledger WHERE business_partner_id IN (${bp})`,
        `DELETE FROM ftth_operator_ledger WHERE operator_id IN (SELECT id FROM ftth_operators WHERE business_partner_id IN (${bp}))`,
        `DELETE FROM ftth_operators WHERE business_partner_id IN (${bp})`,
        `DELETE FROM partner_documents WHERE business_partner_id IN (${bp})`,
        `DELETE FROM partner_agreements WHERE business_partner_id IN (${bp})`,
        `DELETE FROM partner_modules WHERE business_partner_id IN (${bp})`,
        `DELETE FROM partner_users WHERE business_partner_id IN (${bp}) OR admin_user_id IN (${ad})`,
        `DELETE FROM business_partner_verticals WHERE business_partner_id IN (${bp})`,
        `DELETE FROM business_partners WHERE id IN (${bp})`,
        `DELETE FROM admin_users WHERE id IN (${ad})`,
    ];
    let pending = stmts;
    for (let pass = 0; pass < 5 && pending.length; pass++) {
        const failed: string[] = [];
        for (const s of pending) {
            try { await db.execute(sql.raw(s)); }
            catch (e: any) { if (e?.code !== '42P01') failed.push(s); }
        }
        pending = failed;
    }
    if (pending.length) console.error('cleanup left rows behind:', pending.map(p => p.slice(0, 80)));
}

/** For browser checks that hand an API token to the page: the login counts as having chosen its own password. */
export async function ownPasswordChosen(username: string) {
    const { eq } = await import('drizzle-orm');
    await db.update(adminUsers).set({ mustChangePassword: false }).where(eq(adminUsers.username, username));
}
