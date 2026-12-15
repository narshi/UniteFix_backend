/**
 * Encryption for identity and bank numbers (security 3.1): Aadhaar, PAN,
 * bank account numbers.
 *
 * Key: PII_ENCRYPTION_KEY, 32 random bytes in base64, set on Render — never
 * in the database, never derived from JWT_SECRET (rotating the sign-in secret
 * must not make bank numbers unreadable). Losing it makes the encrypted
 * copies unreadable, so keep a copy somewhere safe (a password manager).
 *   Make one:  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 *
 * From it, two separate keys (HKDF):
 *   - encryption: AES-256-GCM, random IV per value → "pii1:<iv>:<tag>:<data>"
 *   - lookup fingerprint: HMAC-SHA256 of the normalised value, so "is this
 *     account number already on file?" can be answered without decrypting.
 */

import crypto from 'crypto';

const VERSION = 'pii1';

function master(): Buffer | null {
    const raw = process.env.PII_ENCRYPTION_KEY?.trim();
    if (!raw) return null;
    const k = Buffer.from(raw, 'base64');
    return k.length === 32 ? k : null;
}

let cache: { raw: string; enc: Buffer; mac: Buffer } | null = null;
function keys(): { enc: Buffer; mac: Buffer } | null {
    const raw = process.env.PII_ENCRYPTION_KEY?.trim() ?? '';
    if (cache && cache.raw === raw) return cache;
    const m = master();
    if (!m) return null;
    const derive = (info: string) => Buffer.from(crypto.hkdfSync('sha256', m, Buffer.alloc(0), Buffer.from(`unitefix:${info}`), 32));
    cache = { raw, enc: derive('pii-encrypt'), mac: derive('pii-lookup') };
    return cache;
}

/** Is a usable key configured? (Set, and exactly 32 bytes.) */
export const piiKeyReady = () => !!keys();

/** Why the key isn't usable, for the status page. */
export function piiKeyProblem(): string | null {
    const raw = process.env.PII_ENCRYPTION_KEY?.trim();
    if (!raw) return 'PII_ENCRYPTION_KEY is not set';
    return master() ? null : 'PII_ENCRYPTION_KEY must be 32 bytes in base64 (44 characters)';
}

/** Same value, same form: spaces and dashes out, letters upper-case. */
export function normalisePii(v: string): string {
    return v.replace(/[\s-]/g, '').toUpperCase();
}

export function sealPii(plain: string): string {
    const k = keys();
    if (!k) throw new Error('PII_ENCRYPTION_KEY is not configured');
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', k.enc, iv);
    const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return [VERSION, iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join(':');
}

/** The plain value, or null (empty, wrong key, or tampered with). */
export function openPii(sealed: string | null | undefined): string | null {
    if (!sealed) return null;
    const k = keys();
    if (!k) return null;
    try {
        const [v, iv, tag, body] = sealed.split(':');
        if (v !== VERSION) return null;
        const d = crypto.createDecipheriv('aes-256-gcm', k.enc, Buffer.from(iv, 'base64'));
        d.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
    } catch {
        return null;
    }
}

/** Lookup fingerprint of a value (normalised first). */
export function piiLookupHash(plain: string): string {
    const k = keys();
    if (!k) throw new Error('PII_ENCRYPTION_KEY is not configured');
    return crypto.createHmac('sha256', k.mac).update(normalisePii(plain)).digest('hex');
}
