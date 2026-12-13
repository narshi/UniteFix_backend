/**
 * The visitor's real address.
 *
 * Production traffic reaches Express through Cloudflare and then Render's
 * proxy. With `trust proxy = 1`, `req.ip` is the address the LAST proxy saw —
 * a Cloudflare edge, which changes from one request to the next. Rate limits
 * keyed on it put one visitor in a new bucket almost every request (measured:
 * remaining 149, 149, 149, 147, 149 on a 150/min limit), so they did nothing.
 *
 * Cloudflare sets `CF-Connecting-IP` to the visitor's address on every request
 * it forwards and overwrites any value the visitor sends, so it can be trusted
 * when present and well-formed. Locally (no Cloudflare) it is absent and we
 * fall back to `req.ip`.
 */

import net from 'net';
import type { Request } from 'express';

export function clientIp(req: Request): string {
    const cf = req.get('cf-connecting-ip')?.trim();
    if (cf && net.isIP(cf)) return cf;
    return req.ip || req.socket?.remoteAddress || 'unknown';
}
