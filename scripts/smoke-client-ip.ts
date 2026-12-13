/**
 * The visitor's address (rate limits, logs, agreement evidence, webhook
 * allow-lists): Cloudflare's CF-Connecting-IP is believed only on requests
 * that come from a Cloudflare edge. Anyone calling the onrender.com address
 * directly can't reset the limits with a made-up header.
 *
 *   npm run smoke:client-ip
 */

import { check, summary } from './lib/hub-test-kit';
import { clientIp, fromCloudflare } from '../server/lib/client-ip';

const req = (ip: string, headers: Record<string, string> = {}) => ({
    ip, socket: { remoteAddress: ip },
    get: (h: string) => headers[h.toLowerCase()],
}) as any;

check('a Cloudflare edge (IPv4) is recognised', fromCloudflare('172.70.34.12') && fromCloudflare('104.23.1.9') && fromCloudflare('162.158.0.1'));
check('…seen on an IPv6 socket (::ffff:) too', fromCloudflare('::ffff:172.70.34.12'));
check('…and over IPv6', fromCloudflare('2606:4700:10::ac43:1'));
check('ordinary addresses are not Cloudflare', !fromCloudflare('49.36.10.20') && !fromCloudflare('127.0.0.1') && !fromCloudflare('::1') && !fromCloudflare('garbage') && !fromCloudflare(undefined));

check('through Cloudflare: the visitor\'s address from the header', clientIp(req('172.70.34.12', { 'cf-connecting-ip': '49.36.10.20' })) === '49.36.10.20');
check('direct to onrender.com with a made-up header: the real caller, not the header', clientIp(req('49.36.10.20', { 'cf-connecting-ip': '203.0.113.7' })) === '49.36.10.20');
check('locally: the header is ignored', clientIp(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' })) === '127.0.0.1');
check('a malformed header from Cloudflare: the edge address, no crash', clientIp(req('172.70.34.12', { 'cf-connecting-ip': 'not-an-ip' })) === '172.70.34.12');
check('no header: req.ip', clientIp(req('49.36.10.20')) === '49.36.10.20');

process.exit(summary());
