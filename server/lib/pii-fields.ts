/**
 * Reading, writing and finding identity and bank numbers (security 3.1, stage 2).
 *
 * Each sensitive column `x` has an encrypted copy `xEnc` and a lookup
 * fingerprint `xHash` (pii-box.ts). From stage 2 the app treats the copy as
 * the source and the plain column as a fallback, so stage 3 can empty the
 * plain columns without the app noticing:
 *
 *   piiOf(row, 'bankAccountNumber')   the value: the opened copy, else the plain column
 *   piiSet('bankAccountNumber', v)    columns to write: plain + copy + fingerprint together
 *   piiEquals(plainCol, hashCol, v)   WHERE condition matching a value (fingerprint, or
 *                                     plain for rows not sealed yet)
 *
 * A copy that can't be opened (key missing or changed) falls back to the plain
 * column; once that is empty, the value reads as missing. So a key problem
 * stops payouts ("bank not added") instead of paying anywhere wrong.
 */

import { sql, eq, type SQL, type AnyColumn } from 'drizzle-orm';
import { openPii, sealPii, piiLookupHash, piiKeyReady, normalisePii } from './pii-box';

export type PiiField = 'bankAccountNumber' | 'accountNumber' | 'pan' | 'panNumber' | 'aadhaarNumber';

/** The value of a sensitive field on a row (select the `Enc` column with it). */
export function piiOf(row: Record<string, any> | null | undefined, field: PiiField): string | null {
    if (!row) return null;
    const enc = row[`${field}Enc`];
    if (enc) {
        const v = openPii(enc);
        if (v != null) return v;
    }
    const plain = row[field];
    return plain == null || plain === '' ? null : String(plain);
}

/** Last 4 characters of a sensitive field, for screens and messages. */
export function piiLast4(row: Record<string, any> | null | undefined, field: PiiField): string | null {
    const v = piiOf(row, field);
    return v ? v.slice(-4) : null;
}

/**
 * The columns to write for a new value: plain, encrypted copy and fingerprint
 * together. Without a key only the plain column is written; the guard trigger
 * blanks the old copy and PiiSeal seals the new value later.
 */
export function piiSet(field: PiiField, value: string | null | undefined): Record<string, string | null> {
    const v = value == null || value === '' ? null : String(value);
    if (v == null) return { [field]: null, [`${field}Enc`]: null, [`${field}Hash`]: null };
    if (!piiKeyReady()) return { [field]: v };
    return { [field]: v, [`${field}Enc`]: sealPii(v), [`${field}Hash`]: piiLookupHash(v) };
}

/** WHERE: this column holds `value` (by fingerprint; plain for rows not yet sealed). */
export function piiEquals(plainCol: AnyColumn, hashCol: AnyColumn, value: string): SQL {
    if (!piiKeyReady()) return eq(plainCol, value);
    return sql`(${hashCol} = ${piiLookupHash(value)} OR (${hashCol} IS NULL AND upper(replace(${plainCol}, ' ', '')) = ${normalisePii(value)}))`;
}

/** Same value? (normalised: spaces, dashes and letter case ignored) */
export const samePii = (a: string | null | undefined, b: string | null | undefined) =>
    !!a && !!b && normalisePii(a) === normalisePii(b);
