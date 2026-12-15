/**
 * Fills the encrypted copies of identity and bank numbers (security 3.1).
 *
 * Off unless PII_SEAL=1 and PII_ENCRYPTION_KEY is set: turning it on is the
 * approved "data step" (after a verified backup). It only writes the new
 * <col>_enc / <col>_hash columns; the plain columns are never changed here.
 *
 * Safe to run any number of times: it picks rows whose copy is missing. The
 * guard trigger (hub-migrations "pii encrypted copies") blanks a copy when the
 * plain value changes, so the next run seals the new value. Each write checks
 * the plain value is still the one that was sealed, so a change made while a
 * run is going can't leave an old copy behind.
 *
 * verify(): per column, how many plain values, how many sealed, how many still
 * to do, and whether every sealed copy opens to exactly the plain value.
 */

import { sql } from 'drizzle-orm';
import { db } from '../db';
import { sealPii, openPii, piiLookupHash, piiKeyReady, piiKeyProblem } from '../lib/pii-box';
import logger from '../lib/logger';

export const PII_COLUMNS = [
    { table: 'employees', column: 'aadhaar_number' },
    { table: 'employees', column: 'pan_number' },
    { table: 'employees', column: 'bank_account_number' },
    { table: 'business_partners', column: 'pan' },
    { table: 'business_partners', column: 'bank_account_number' },
    { table: 'partner_bank_change_requests', column: 'account_number' },
] as const;

const BATCH = 500;

export const piiSealEnabled = () => process.env.PII_SEAL === '1' && piiKeyReady();

export interface ColumnReport { table: string; column: string; plain: number; sealed: number; toDo: number; checked: number; mismatched: number }

export const PiiSeal = {
    /** Seal every missing copy. Returns how many values were sealed. */
    async run(opts: { force?: boolean } = {}): Promise<{ sealed: number; skipped?: string }> {
        if (!opts.force && process.env.PII_SEAL !== '1') return { sealed: 0, skipped: 'PII_SEAL is not 1' };
        const problem = piiKeyProblem();
        if (problem) return { sealed: 0, skipped: problem };
        let sealed = 0;
        for (const { table, column } of PII_COLUMNS) {
            const T = sql.identifier(table), C = sql.identifier(column);
            const E = sql.identifier(`${column}_enc`), H = sql.identifier(`${column}_hash`);
            for (;;) {
                const rows = (await db.execute(sql`
                    SELECT id, ${C} AS v FROM ${T}
                    WHERE ${C} IS NOT NULL AND ${C} <> '' AND ${E} IS NULL
                    ORDER BY id LIMIT ${BATCH}`)).rows as Array<{ id: number; v: string }>;
                if (!rows.length) break;
                let wrote = 0;
                for (const r of rows) {
                    const res = await db.execute(sql`
                        UPDATE ${T} SET ${E} = ${sealPii(r.v)}, ${H} = ${piiLookupHash(r.v)}
                        WHERE id = ${r.id} AND ${C} = ${r.v} AND ${E} IS NULL`);
                    wrote += Number((res as any).rowCount ?? 0);
                }
                sealed += wrote;
                // Every row in the batch changed under us (or failed to write): stop, the next run picks them up.
                if (wrote === 0) break;
            }
        }
        // Aadhaar: its last four digits, the only part kept from stage 3 on.
        const a = await db.execute(sql`
            UPDATE employees SET aadhaar_last4 = right(regexp_replace(aadhaar_number, '\\D', '', 'g'), 4)
            WHERE aadhaar_number IS NOT NULL AND regexp_replace(aadhaar_number, '\\D', '', 'g') <> ''
              AND aadhaar_last4 IS DISTINCT FROM right(regexp_replace(aadhaar_number, '\\D', '', 'g'), 4)`);
        const aadhaarLast4 = Number((a as any).rowCount ?? 0);
        if (sealed || aadhaarLast4) logger.info('[PII] sealed encrypted copies', { sealed, aadhaarLast4 });
        return { sealed };
    },

    /** Counts per column, and a check that every sealed copy opens to the plain value. */
    async verify(): Promise<{ keyReady: boolean; keyProblem: string | null; enabled: boolean; columns: ColumnReport[]; aadhaar: { fullNumbersStored: number; last4Stored: number }; allSealed: boolean; allMatch: boolean }> {
        const columns: ColumnReport[] = [];
        for (const { table, column } of PII_COLUMNS) {
            const T = sql.identifier(table), C = sql.identifier(column);
            const E = sql.identifier(`${column}_enc`), H = sql.identifier(`${column}_hash`);
            const rows = (await db.execute(sql`
                SELECT ${C} AS v, ${E} AS e, ${H} AS h FROM ${T}
                WHERE (${C} IS NOT NULL AND ${C} <> '') OR ${E} IS NOT NULL`)).rows as Array<{ v: string | null; e: string | null; h: string | null }>;
            let plain = 0, sealed = 0, toDo = 0, checked = 0, mismatched = 0;
            for (const r of rows) {
                const hasPlain = r.v != null && r.v !== '';
                if (hasPlain) plain++;
                if (r.e) sealed++;
                if (hasPlain && !r.e) toDo++;
                if (r.e && piiKeyReady()) {
                    checked++;
                    const opened = openPii(r.e);
                    if (opened !== r.v || r.h !== (hasPlain ? piiLookupHash(r.v!) : null)) mismatched++;
                }
            }
            columns.push({ table, column, plain, sealed, toDo, checked, mismatched });
        }
        const [al] = (await db.execute(sql`
            SELECT count(*) FILTER (WHERE aadhaar_number IS NOT NULL AND aadhaar_number <> '')::int AS "withNumber",
                   count(*) FILTER (WHERE aadhaar_last4 IS NOT NULL)::int AS "withLast4"
            FROM employees`)).rows as Array<{ withNumber: number; withLast4: number }>;
        return {
            keyReady: piiKeyReady(), keyProblem: piiKeyProblem(), enabled: piiSealEnabled(), columns,
            aadhaar: { fullNumbersStored: al.withNumber, last4Stored: al.withLast4 },
            allSealed: columns.every(c => c.toDo === 0),
            allMatch: columns.every(c => c.mismatched === 0 && c.checked === c.sealed),
        };
    },
};
