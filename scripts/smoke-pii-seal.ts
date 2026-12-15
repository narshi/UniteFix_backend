/**
 * Security 3.1, stages 1 and 2: encrypted copies of Aadhaar, PAN and bank numbers, and the app reading them.
 *   - pii-box: round trip, wrong key / tampering → null, lookup fingerprint
 *     stable and normalised, clear messages for a missing or bad key;
 *   - the sealer does nothing unless switched on, then seals every copy and
 *     NEVER changes the plain columns;
 *   - the guard trigger: changing a plain value blanks its copy (and the next
 *     run seals the new value); changing anything else keeps it;
 *   - the status page shows counts only — no value, no copy;
 *   - staff screens never receive the copies.
 * Local test DB only. Leaves the DB as it found it (also the copies of rows it didn't create).
 *
 *   npm run smoke:pii-seal
 */

import crypto from 'crypto';
import { sql, eq } from 'drizzle-orm';
import { bootServer, check, summary, makeSuperAdmin, db } from './lib/hub-test-kit';
import { users, employees, businessPartners, partnerBankChangeRequests } from '../shared/schema';
import { sealPii, openPii, piiLookupHash, piiKeyProblem, piiKeyReady } from '../server/lib/pii-box';
import { PiiSeal, PII_COLUMNS } from '../server/services/pii-seal.service';
import { redactEmployee } from '../server/lib/employee-privacy';
import { runStartupMigrations } from '../server/db';

const stamp = Date.now().toString(36);
const n9 = () => String(Math.floor(1e8 + Math.random() * 9e8));
const made = { users: [] as number[], employees: [] as number[], bps: [] as number[], admins: [] as number[] };
/** Rows whose copies were already filled before this run: left as they were. */
const before = new Map<string, Set<number>>();

const copyOf = async (table: string, column: string, id: number) => (await db.execute(sql`
    SELECT ${sql.identifier(column)} AS v, ${sql.identifier(column + '_enc')} AS e, ${sql.identifier(column + '_hash')} AS h
    FROM ${sql.identifier(table)} WHERE id = ${id}`)).rows[0] as { v: string | null; e: string | null; h: string | null };

async function main() {
    await runStartupMigrations();   // the new columns and the guard trigger

    // ── The box ──
    delete process.env.PII_ENCRYPTION_KEY;
    check('no key: clear message, nothing sealable', piiKeyProblem() === 'PII_ENCRYPTION_KEY is not set' && !piiKeyReady());
    process.env.PII_ENCRYPTION_KEY = 'c2hvcnQ=';
    check('a short key is refused with a clear message', /32 bytes/.test(piiKeyProblem() ?? ''));
    const keyA = crypto.randomBytes(32).toString('base64');
    process.env.PII_ENCRYPTION_KEY = keyA;
    const s1 = sealPii('123456789012'), s2 = sealPii('123456789012');
    check('seal → open gives the value back', openPii(s1) === '123456789012');
    check('the same value seals differently each time (random IV), and holds no digits of it', s1 !== s2 && !s1.includes('123456789012') && s1.startsWith('pii1:'));
    const parts = s1.split(':'); parts[3] = Buffer.from('tampered!!').toString('base64');
    check('a tampered copy opens to null', openPii(parts.join(':')) === null);
    check('fingerprint: same for the same value, written differently ("abcde 1234 f" = "ABCDE1234F")', piiLookupHash('abcde 1234 f') === piiLookupHash('ABCDE1234F') && piiLookupHash('ABCDE1234F') !== piiLookupHash('ABCDE1234G'));
    process.env.PII_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    check('another key cannot open it', openPii(s1) === null);
    process.env.PII_ENCRYPTION_KEY = keyA;

    // Remember which copies already existed (other rows of this test DB).
    for (const { table, column } of PII_COLUMNS) {
        const r = (await db.execute(sql`SELECT id FROM ${sql.identifier(table)} WHERE ${sql.identifier(column + '_enc')} IS NOT NULL`)).rows as Array<{ id: number }>;
        before.set(`${table}.${column}`, new Set(r.map(x => x.id)));
    }

    // ── Test rows with plain values ──
    const [u] = await db.insert(users).values({ phone: `+917${n9()}`, username: `qa_pii_${stamp}`, role: 'serviceman', isActive: true, email: `qa.pii.${stamp}@example.test` } as any).returning();
    made.users.push(u.id);
    const AADHAAR = '9999' + n9().slice(0, 8), PAN = 'QAPII' + n9().slice(0, 4) + 'Z', ACCT = '50100' + n9();
    const [emp] = await db.insert(employees).values({ userId: u.id, fullName: 'QA PII Tech', isActive: true, aadhaarNumber: AADHAAR, panNumber: PAN, bankAccountNumber: ACCT, bankIfsc: 'HDFC0000001' } as any).returning();
    made.employees.push(emp.id);
    const BP_PAN = 'QABPP' + n9().slice(0, 4) + 'Q', BP_ACCT = '60200' + n9();
    const [bp] = await db.insert(businessPartners).values({ partnerCode: `QAPII-${stamp}`, legalName: 'QA PII Co', displayName: 'QA PII Co', contactPhone: `9${n9()}`, pan: BP_PAN, bankAccountNumber: BP_ACCT, bankIfsc: 'ICIC0000001' } as any).returning();
    made.bps.push(bp.id);
    const REQ_ACCT = '70300' + n9();
    const [req] = await db.insert(partnerBankChangeRequests).values({ businessPartnerId: bp.id, beneficiaryName: 'QA PII Co', accountNumber: REQ_ACCT, ifsc: 'SBIN0000001', reason: 'qa', proofUrl: 'data:,qa' } as any).returning();

    // ── Switched off ──
    delete process.env.PII_SEAL;
    const off = await PiiSeal.run();
    check('PII_SEAL not set: the sealer does nothing', off.sealed === 0 && off.skipped === 'PII_SEAL is not 1' && !(await copyOf('employees', 'bank_account_number', emp.id)).e);
    process.env.PII_SEAL = '1';
    delete process.env.PII_ENCRYPTION_KEY;
    const nokey = await PiiSeal.run();
    check('switched on but no key: does nothing, says why', nokey.sealed === 0 && nokey.skipped === 'PII_ENCRYPTION_KEY is not set');
    process.env.PII_ENCRYPTION_KEY = keyA;

    // ── Sealing ──
    const run = await PiiSeal.run();
    check('switched on: seals the missing copies', run.sealed >= 6, `sealed ${run.sealed}`);
    const want: Array<[string, string, number, string]> = [
        ['employees', 'aadhaar_number', emp.id, AADHAAR], ['employees', 'pan_number', emp.id, PAN], ['employees', 'bank_account_number', emp.id, ACCT],
        ['business_partners', 'pan', bp.id, BP_PAN], ['business_partners', 'bank_account_number', bp.id, BP_ACCT],
        ['partner_bank_change_requests', 'account_number', req.id, REQ_ACCT],
    ];
    for (const [t, c, id, v] of want) {
        const r = await copyOf(t, c, id);
        check(`${t}.${c}: copy opens to the value, fingerprint matches, plain column unchanged`, openPii(r.e) === v && r.h === piiLookupHash(v) && r.v === v, `${!!r.e} ${r.v === v}`);
    }
    const again = await PiiSeal.run();
    check('a second run has nothing to do', again.sealed === 0, String(again.sealed));

    // ── The guard ──
    const keptE = (await copyOf('employees', 'pan_number', emp.id)).e;
    await db.update(employees).set({ fullName: 'QA PII Tech renamed' } as any).where(eq(employees.id, emp.id));
    check('changing something else (name): the copies stay', (await copyOf('employees', 'pan_number', emp.id)).e === keptE);
    const ACCT2 = '50199' + n9();
    await db.update(employees).set({ bankAccountNumber: ACCT2 } as any).where(eq(employees.id, emp.id));
    const blank = await copyOf('employees', 'bank_account_number', emp.id);
    check('changing the bank number: its copy and fingerprint are blanked at once (never stale)', blank.e === null && blank.h === null && blank.v === ACCT2);
    check('…the other copies on that row stay', (await copyOf('employees', 'pan_number', emp.id)).e === keptE);
    await PiiSeal.run();
    const re = await copyOf('employees', 'bank_account_number', emp.id);
    check('…the next run seals the new number', openPii(re.e) === ACCT2 && re.h === piiLookupHash(ACCT2));
    await db.execute(sql`UPDATE partner_bank_change_requests SET status = 'cancelled' WHERE id = ${req.id}`);
    check('raw SQL changing other columns: copy stays', !!(await copyOf('partner_bank_change_requests', 'account_number', req.id)).e);
    await db.update(businessPartners).set({ pan: null } as any).where(eq(businessPartners.id, bp.id));
    const cleared = await copyOf('business_partners', 'pan', bp.id);
    check('clearing a value clears its copy too', cleared.v === null && cleared.e === null && cleared.h === null);

    // ── Status and screens ──
    const v = await PiiSeal.verify();
    check('verify: key ready, switched on, every copy opens to its value', v.keyReady && v.enabled && v.allMatch, JSON.stringify(v.columns.map(c => [c.column, c.sealed, c.mismatched])));
    const { base, close } = await bootServer();
    try {
        const sa = await makeSuperAdmin(stamp); made.admins.push(sa.id);
        const login = await (await fetch(base + '/api/admin/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: sa.username, password: sa.password }) })).json();
        const r = await fetch(base + '/api/admin/security/pii-status', { headers: { Authorization: `Bearer ${login.token}` } });
        const text = await r.text();
        check('status page (super admin): counts per column', r.status === 200 && /"column":"bank_account_number"/.test(text) && /"toDo":\d+/.test(text), `${r.status}`);
        check('…and no value or copy in it', ![ACCT2, PAN, AADHAAR, BP_ACCT, REQ_ACCT].some(x => text.includes(x)) && !text.includes('pii1:'));
        const noAuth = await fetch(base + '/api/admin/security/pii-status');
        check('status page without sign-in: 401', noAuth.status === 401);
        check('status page: Aadhaar counts (full numbers still stored / last four stored)', /"aadhaar":\{"fullNumbersStored":\d+,"last4Stored":\d+\}/.test(text), text.match(/"aadhaar":\{[^}]*\}/)?.[0] ?? 'missing');

        // ── Stage 2: staff edit a partner's bank account and PAN ──
        const NEW_ACCT = '61400' + n9(), NEW_PAN = 'QANEW' + n9().slice(0, 4) + 'K';
        const edit = await fetch(base + `/api/admin/business-partners/${bp.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` }, body: JSON.stringify({ bankAccountNumber: NEW_ACCT, pan: NEW_PAN }) });
        const ej = await edit.json().catch(() => null);
        const ea = await copyOf('business_partners', 'bank_account_number', bp.id), ep = await copyOf('business_partners', 'pan', bp.id);
        check('stage 2: a staff edit writes the encrypted copy at once (no waiting for the sealer)', edit.status === 200 && openPii(ea.e) === NEW_ACCT && ea.h === piiLookupHash(NEW_ACCT) && openPii(ep.e) === NEW_PAN, `${edit.status} ${ej?.message ?? ''}`);
        check('…the partner view shows the PAN and only the last four of the account', ej?.data?.pan === NEW_PAN && ej?.data?.payout?.bankLast4 === NEW_ACCT.slice(-4) && !JSON.stringify(ej).includes(NEW_ACCT) && !JSON.stringify(ej).includes('pii1:'));
        const audit = (await db.execute(sql`SELECT metadata FROM audit_logs WHERE entity_type = 'business_partner' AND entity_id = ${bp.id} AND action LIKE 'payout%' ORDER BY id DESC LIMIT 1`)).rows[0] as any;
        const meta = JSON.stringify(audit?.metadata ?? {});
        check('payout-change alert: "account ending" names the ACCOUNT\'s last four, not the IFSC\'s', meta.includes(`ending ${NEW_ACCT.slice(-4)}`) && !meta.includes(NEW_ACCT), meta.slice(0, 160));
    } finally { await close(); }

    // ── Stage 2: reading, finding, failing safe ──
    const { piiOf, piiSet, piiEquals } = await import('../server/lib/pii-fields');
    const ONLY_COPY = '50777' + n9();
    // As after stage 3: the plain column empty, the copy holding the number (one statement writes both).
    await db.update(employees).set({ bankAccountNumber: null, bankAccountNumberEnc: sealPii(ONLY_COPY), bankAccountNumberHash: piiLookupHash(ONLY_COPY) } as any).where(eq(employees.id, emp.id));
    let [e2] = await db.select().from(employees).where(eq(employees.id, emp.id));
    check('stage 2: with the plain column empty, the app still reads the number from its copy', piiOf(e2, 'bankAccountNumber') === ONLY_COPY);
    const [found] = await db.select({ id: employees.id }).from(employees).where(piiEquals(employees.bankAccountNumber, employees.bankAccountNumberHash, ONLY_COPY.replace(/(\d{5})/, '$1 ')));
    check('…and finds it by fingerprint (typed with a space)', found?.id === emp.id);
    process.env.PII_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    [e2] = await db.select().from(employees).where(eq(employees.id, emp.id));
    check('wrong key: the number reads as missing (payouts stop, never go elsewhere)', piiOf(e2, 'bankAccountNumber') === null);
    process.env.PII_ENCRYPTION_KEY = keyA;
    const set = piiSet('bankAccountNumber', ACCT2);
    check('piiSet: plain, copy and fingerprint together; clearing clears all three', set.bankAccountNumber === ACCT2 && openPii(set.bankAccountNumberEnc) === ACCT2 && JSON.stringify(piiSet('pan', null)) === '{"pan":null,"panEnc":null,"panHash":null}');
    delete process.env.PII_ENCRYPTION_KEY;
    check('piiSet without a key: plain only (the guard blanks the old copy; sealed later)', JSON.stringify(piiSet('pan', 'ABCDE1234F')) === '{"pan":"ABCDE1234F"}');
    process.env.PII_ENCRYPTION_KEY = keyA;
    await db.update(employees).set(piiSet('bankAccountNumber', ACCT2) as any).where(eq(employees.id, emp.id));
    const kept = await copyOf('employees', 'bank_account_number', emp.id);
    check('a write through piiSet keeps its copy (the guard leaves it alone)', kept.v === ACCT2 && openPii(kept.e) === ACCT2);

    // ── Aadhaar: last four only ──
    await PiiSeal.run();
    const [al] = (await db.execute(sql`SELECT aadhaar_last4 FROM employees WHERE id = ${emp.id}`)).rows as any[];
    check('Aadhaar: the sealer keeps its last four digits', al?.aadhaar_last4 === AADHAAR.slice(-4), al?.aadhaar_last4);
    const [row] = await db.select().from(employees).where(eq(employees.id, emp.id));
    const shown = redactEmployee(row as any);
    check('staff screens (redactEmployee): no copies or fingerprints, numbers masked', !Object.keys(shown).some(k => /Enc$|Hash$/.test(k)) && String(shown.bankAccountNumber).endsWith(ACCT2.slice(-4)) && shown.bankAccountNumber !== ACCT2);
    check('…Aadhaar shown as its last four only', shown.aadhaarNumber === `••••${AADHAAR.slice(-4)}` && !('aadhaarLast4' in shown), String(shown.aadhaarNumber));
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    // Copies this run made on rows it didn't create: blank them again (state as found).
    for (const { table, column } of PII_COLUMNS) {
        const keep = [...(before.get(`${table}.${column}`) ?? [])];
        try {
            await db.execute(sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column + '_enc')} = NULL, ${sql.identifier(column + '_hash')} = NULL
                WHERE ${sql.identifier(column + '_enc')} IS NOT NULL ${keep.length ? sql`AND id NOT IN (${sql.join(keep.map(k => sql`${k}`), sql`, `)})` : sql``}`);
        } catch (e: any) { console.error('cleanup:', e.message); }
    }
    const bps = made.bps.join(',') || '0', emps = made.employees.join(',') || '0', us = made.users.join(',') || '0', aids = made.admins.join(',') || '0';
    for (const q of [
        `DELETE FROM partner_bank_change_requests WHERE business_partner_id IN (${bps})`,
        `DELETE FROM audit_logs WHERE entity_type = 'business_partner' AND entity_id IN (${bps})`,
        `DELETE FROM business_partners WHERE id IN (${bps})`,
        `DELETE FROM employees WHERE id IN (${emps})`,
        `DELETE FROM users WHERE id IN (${us})`,
        `DELETE FROM auth_sessions WHERE admin_user_id IN (${aids})`,
        `DELETE FROM audit_logs WHERE changed_by IN (${aids})`,
        `DELETE FROM admin_users WHERE id IN (${aids})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { if (!/does not exist/.test(e.message)) console.error('cleanup:', e.message); } }
    process.exit(summary());
});
