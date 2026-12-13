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
 * it forwards and overwrites any value the visitor sends — but only on requests
 * that actually pass through Cloudflare. The service is ALSO reachable directly
 * at its onrender.com address (installed apps call it there), and there anyone
 * can send the header with any value: a fresh made-up address per request
 * reset every per-address limit (found in the end-to-end pass: 16 wrong
 * passwords in a row, all let through, vs. a 429 at the 6th without it).
 *
 * So the header is believed only when the request came from a Cloudflare edge
 * (req.ip inside Cloudflare's published ranges); otherwise req.ip — the real
 * caller as Render's proxy saw it — is used. Locally neither applies and req.ip
 * is the loopback address.
 */

import net from 'net';
import type { Request } from 'express';

// https://www.cloudflare.com/ips/ (stable for years; CLOUDFLARE_EXTRA_RANGES adds more, comma-separated CIDRs).
const CLOUDFLARE_RANGES = [
    '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
    '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
    '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
    '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];

let edges: net.BlockList | null = null;
function cloudflareEdges(): net.BlockList {
    if (edges) return edges;
    const list = new net.BlockList();
    const extra = (process.env.CLOUDFLARE_EXTRA_RANGES ?? '').split(',').map(s => s.trim()).filter(Boolean);
    for (const cidr of [...CLOUDFLARE_RANGES, ...extra]) {
        const [addr, bits] = cidr.split('/');
        const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
        if (net.isIP(addr) && bits) list.addSubnet(addr, Number(bits), type);
    }
    return (edges = list);
}

/** "::ffff:1.2.3.4" (IPv4 seen on an IPv6 socket) → "1.2.3.4". */
const plain = (ip: string) => (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip);

/** True when the connection reaching us came from a Cloudflare edge. */
export function fromCloudflare(ip: string | undefined): boolean {
    if (!ip) return false;
    const p = plain(ip);
    const type = net.isIPv4(p) ? 'ipv4' : net.isIPv6(p) ? 'ipv6' : null;
    return !!type && cloudflareEdges().check(p, type);
}

export function clientIp(req: Request): string {
    const direct = req.ip || req.socket?.remoteAddress || 'unknown';
    const cf = req.get('cf-connecting-ip')?.trim();
    if (cf && net.isIP(cf) && fromCloudflare(direct)) return cf;
    return direct;
}
