/**
 * Security 3.2 small fixes:
 *  - recharge tracking: only the connection's holder or the recharge's payer
 *    (an unlinked connection no longer opens it to everyone);
 *  - uploads: an explicit photo list (HEIC in, SVG out); a refused or too-big
 *    file is a 400 with the reason, not a 500;
 *  - news reader links signed with their own key, not the login key.
 *
 *   npm run smoke:phase3-small
 */

import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { sql } from 'drizzle-orm';
import { bootServer, check, summary, db } from './lib/hub-test-kit';
import { users, adminUsers, ftthOperators, ftthConnections, ftthPlans, ftthRecharges } from '../shared/schema';
import { isPhoto } from '../server/lib/upload-types';
import { NewsService } from '../server/services/news.service';

const stamp = Date.now().toString(36);
const n9 = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
const userIds: number[] = [], adminIds: number[] = [];
let operatorId = 0;

async function main() {
    const { base, close } = await bootServer();
    const SECRET = process.env.JWT_SECRET as string;
    const get = async (path: string, tok: string) => {
        const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${tok}` } });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    try {
        // ── recharge tracking ──
        const [admin] = await db.insert(adminUsers).values({ username: `qa_p3_${stamp}`, email: `qa_p3_${stamp}@example.test`, password: await bcrypt.hash('x-pass-123', 10), role: 'operator', isActive: true } as any).returning();
        adminIds.push(admin.id);
        const [op] = await db.insert(ftthOperators).values({ adminUserId: admin.id, companyName: 'QA P3 ISP', contactEmail: `qa_p3_${stamp}@example.test`, contactPhone: `9${n9()}`, status: 'active' } as any).returning();
        operatorId = op.id;
        const [plan] = await db.insert(ftthPlans).values({ operatorId, name: 'QA 50', speedMbps: 50, durationMonths: 1, listPricePaise: 49900, isActive: true } as any).returning();
        const person = async (name: string) => {
            const [u] = await db.insert(users).values({ phone: `+919${n9()}`, username: name, role: 'user', isActive: true, email: `qa.p3.${stamp}.${userIds.length}@example.test` } as any).returning();
            userIds.push(u.id);
            return { u, t: jwt.sign({ userId: u.id, role: 'user' }, SECRET, { expiresIn: '1h' }) };
        };
        const payer = await person('QA Payer'), holder = await person('QA Holder'), stranger = await person('QA Stranger');
        const connection = async (userId: number | null, tag: string) =>
            (await db.insert(ftthConnections).values({ operatorId, ispConnectionId: `QAP3-${stamp}-${tag}`, customerName: 'QA P3', customerPhone: payer.u.phone, userId, status: 'active' } as any).returning())[0];
        const recharge = async (connectionId: number, paidByUserId: number | null, tag: string) =>
            (await db.insert(ftthRecharges).values({ connectionId, planId: plan.id, paidByUserId, planName: 'QA 50', speedMbps: 50, durationMonths: 1, listPricePaise: 49900, totalPaise: 49900, operatorPayablePaise: 45000, platformRevenuePaise: 4900, status: 'success', razorpayOrderId: `order_qa_p3_${stamp}_${tag}` } as any).returning())[0];

        const unlinked = await connection(null, 'U');
        const r1 = await recharge(unlinked.id, payer.u.id, '1');
        check('an unlinked connection\'s recharge: a stranger can\'t track it', (await get(`/api/ftth/recharges/${r1.id}/tracking`, stranger.t)).status === 403);
        check('…the customer who paid still can', (await get(`/api/ftth/recharges/${r1.id}/tracking`, payer.t)).status === 200);
        const old = await recharge(unlinked.id, null, '2');
        check('an older recharge with no payer on record, on an unlinked connection: closed to others', (await get(`/api/ftth/recharges/${old.id}/tracking`, stranger.t)).status === 403);
        const linked = await connection(holder.u.id, 'L');
        const r3 = await recharge(linked.id, payer.u.id, '3');
        check('the connection\'s holder can track it', (await get(`/api/ftth/recharges/${r3.id}/tracking`, holder.t)).status === 200);
        check('…and so can whoever paid for it', (await get(`/api/ftth/recharges/${r3.id}/tracking`, payer.t)).status === 200);
        check('…but nobody else', (await get(`/api/ftth/recharges/${r3.id}/tracking`, stranger.t)).status === 403);

        // ── uploads ──
        check('iPhone photos (HEIC/HEIF) are accepted', isPhoto({ mimetype: 'image/heic' }) && isPhoto({ mimetype: 'image/heif' }) && isPhoto({ mimetype: 'application/octet-stream', originalname: 'IMG_0001.HEIC' }));
        check('JPG, PNG, WebP are accepted', ['image/jpeg', 'image/png', 'image/webp'].every(m => isPhoto({ mimetype: m })));
        check('SVG and other non-photos are refused', !isPhoto({ mimetype: 'image/svg+xml' }) && !isPhoto({ mimetype: 'text/html' }) && !isPhoto({ mimetype: 'application/octet-stream', originalname: 'x.svg' }));

        const upload = async (path: string, field: string, blob: Blob, name: string, tok: string) => {
            const fd = new FormData(); fd.append(field, blob, name);
            const r = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, body: fd });
            return { status: r.status, body: await r.json().catch(() => null) };
        };
        const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/svg+xml' });
        const pic = await upload('/api/client/profile/picture', 'image', svg, 'x.svg', payer.t);
        check('an SVG profile picture: 400 with the reason, not 500', pic.status === 400 && /photo/i.test(pic.body?.message ?? ''), `${pic.status} ${pic.body?.message}`);
        const big = new Blob([Buffer.alloc(12 * 1024 * 1024, 1)], { type: 'image/jpeg' });
        const tooBig = await upload('/api/client/profile/picture', 'image', big, 'big.jpg', payer.t);
        check('a too-large photo: 400 "too large", not 500', tooBig.status === 400 && /too large/i.test(tooBig.body?.message ?? ''), `${tooBig.status} ${tooBig.body?.message}`);

        // ── news reader links ──
        const exp = Math.floor(Date.now() / 1000) + 600;
        const sig = NewsService.sign(42, exp);
        const withLoginKey = crypto.createHmac('sha256', SECRET).update(`news:42:${exp}`).digest('base64url');
        check('reader links are signed with their own key, not the login key', sig !== withLoginKey);
        check('…and still check out', NewsService.verify(42, exp, sig) && !NewsService.verify(43, exp, sig) && !NewsService.verify(42, exp, withLoginKey));
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    const op = operatorId || 0, uids = userIds.join(',') || '0';
    for (const q of [
        `DELETE FROM ftth_recharges WHERE connection_id IN (SELECT id FROM ftth_connections WHERE operator_id = ${op})`,
        `DELETE FROM ftth_connection_phones WHERE connection_id IN (SELECT id FROM ftth_connections WHERE operator_id = ${op})`,
        `DELETE FROM ftth_connections WHERE operator_id = ${op}`,
        `DELETE FROM ftth_plans WHERE operator_id = ${op}`,
        `DELETE FROM ftth_operators WHERE id = ${op}`,
        `DELETE FROM notifications WHERE user_id IN (${uids})`,
        `DELETE FROM users WHERE id IN (${uids})`,
        `DELETE FROM admin_users WHERE id IN (${adminIds.join(',') || '0'})`,
    ]) { try { await db.execute(sql.raw(q)); } catch (e: any) { console.error('cleanup:', e.message); } }
    process.exit(summary());
});
