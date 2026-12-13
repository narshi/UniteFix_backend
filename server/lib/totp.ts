/**
 * TOTP (RFC 6238) — the 6-digit codes from Google Authenticator, Microsoft
 * Authenticator, Authy, 1Password… Built on Node's crypto, no dependency.
 *
 * SHA-1, 30-second steps, 6 digits: the defaults every authenticator app
 * supports. Verification accepts the step before and after (±30 s of clock
 * drift) and returns WHICH step matched, so the caller can refuse a code that
 * was already used (replay).
 */

import crypto from 'crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const STEP_SECONDS = 30;
const DIGITS = 6;

export function base32Encode(buf: Buffer): string {
    let bits = 0, value = 0, out = '';
    for (const byte of Array.from(buf)) {
        value = (value << 8) | byte; bits += 8;
        while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += B32[(value << (5 - bits)) & 31];
    return out;
}

export function base32Decode(s: string): Buffer {
    const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
    let bits = 0, value = 0;
    const out: number[] = [];
    for (const ch of clean.split("")) {
        value = (value << 5) | B32.indexOf(ch); bits += 5;
        if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return Buffer.from(out);
}

/** A new random secret: 160 bits, base32 (what the QR code carries). */
export function newSecret(): string {
    return base32Encode(crypto.randomBytes(20));
}

export function currentStep(at = Date.now()): number {
    return Math.floor(at / 1000 / STEP_SECONDS);
}

export function codeAt(secret: string, step: number): string {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
    const off = h[h.length - 1] & 0x0f;
    const n = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
    return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * The step the code belongs to, or null if it matches none of now-1, now,
 * now+1. Constant-time compare per candidate.
 */
export function verifyCode(secret: string, code: string, at = Date.now()): number | null {
    const c = String(code ?? '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(c)) return null;
    const now = currentStep(at);
    for (const step of [now - 1, now, now + 1]) {
        const want = codeAt(secret, step);
        if (crypto.timingSafeEqual(Buffer.from(want), Buffer.from(c))) return step;
    }
    return null;
}

/** otpauth:// link the authenticator app reads from the QR code. */
export function otpauthUrl(secret: string, account: string, issuer = 'UniteFix'): string {
    const label = encodeURIComponent(`${issuer}:${account}`);
    return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}
