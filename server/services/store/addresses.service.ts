/**
 * A customer's delivery addresses for the Shop — kept on the account, so they
 * follow the customer to a new phone and several can be kept (home, work…).
 *
 * Separate from the service-booking addresses (customers.saved_addresses),
 * which are map points; these are full postal addresses that go on the GST
 * invoice and the India Post label.
 *
 *   list(userId)            most recently used first
 *   save(userId, id, a)     add (an identical one is reused, not duplicated) or edit
 *   used(userId, id)        mark as the one used last (opens first next time)
 *   remove(userId, id)
 */

import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db';
import { storeAddresses } from '@shared/schema';
import { HubError } from '../partner-hub.service';

export const MAX_ADDRESSES = 10;

export type AddressInput = {
    label?: string | null; name: string; phone: string; line1: string; line2?: string | null; city: string; pincode: string; stateCode: string;
};

const clean = (a: AddressInput) => ({
    label: a.label?.trim() ? a.label.trim().slice(0, 30) : null,
    name: a.name.trim(), phone: a.phone.replace(/\D/g, '').slice(-10),
    line1: a.line1.trim(), line2: a.line2?.trim() || null,
    city: a.city.trim(), pincode: a.pincode.trim(), stateCode: a.stateCode,
});
const view = (r: typeof storeAddresses.$inferSelect) => ({
    id: r.id, label: r.label, name: r.name, phone: r.phone, line1: r.line1, line2: r.line2, city: r.city,
    pincode: r.pincode, stateCode: r.stateCode, lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
});
const same = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[\s,.-]+/g, ' ').trim();

export class StoreAddresses {
    static async list(userId: number) {
        const rows = await db.select().from(storeAddresses).where(eq(storeAddresses.userId, userId))
            .orderBy(sql`${storeAddresses.lastUsedAt} DESC NULLS LAST`, desc(storeAddresses.createdAt));
        return rows.map(view);
    }

    static async save(userId: number, id: number | null, input: AddressInput) {
        const v = clean(input);
        if (!/^[6-9]\d{9}$/.test(v.phone)) throw new HubError('A 10-digit mobile number.', 'BAD_PHONE');
        if (id) {
            const [r] = await db.update(storeAddresses).set({ ...v, updatedAt: new Date() })
                .where(and(eq(storeAddresses.id, id), eq(storeAddresses.userId, userId))).returning();
            if (!r) throw new HubError('That address is not on your account.', 'NOT_FOUND', 404);
            return view(r);
        }
        const mine = await db.select().from(storeAddresses).where(eq(storeAddresses.userId, userId));
        // The same address typed again is the one already saved.
        const dup = mine.find(m => same(m.line1) === same(v.line1) && same(m.line2) === same(v.line2) && m.pincode === v.pincode && same(m.name) === same(v.name) && m.phone === v.phone);
        if (dup) {
            const [r] = await db.update(storeAddresses).set({ label: v.label ?? dup.label, city: v.city, stateCode: v.stateCode, updatedAt: new Date() }).where(eq(storeAddresses.id, dup.id)).returning();
            return view(r);
        }
        if (mine.length >= MAX_ADDRESSES) throw new HubError(`You can keep ${MAX_ADDRESSES} addresses. Remove one you no longer use.`, 'TOO_MANY');
        const [r] = await db.insert(storeAddresses).values({ userId, ...v }).returning();
        return view(r);
    }

    static async used(userId: number, id: number) {
        const [r] = await db.update(storeAddresses).set({ lastUsedAt: new Date() })
            .where(and(eq(storeAddresses.id, id), eq(storeAddresses.userId, userId))).returning();
        if (!r) throw new HubError('That address is not on your account.', 'NOT_FOUND', 404);
        return view(r);
    }

    static async remove(userId: number, id: number) {
        const r = await db.delete(storeAddresses).where(and(eq(storeAddresses.id, id), eq(storeAddresses.userId, userId))).returning({ id: storeAddresses.id });
        if (!r.length) throw new HubError('That address is not on your account.', 'NOT_FOUND', 404);
    }
}
