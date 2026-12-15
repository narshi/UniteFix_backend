/**
 * Payout-detail changes: alert the owner, and hold payouts for 24 hours.
 *
 * The usual way money is stolen from a payout platform is not breaking into
 * the bank: it's taking over someone's account, changing the UPI ID or bank
 * account to the thief's, and withdrawing at once. So when a technician's or
 * a partner's payout details CHANGE (not the first time they're set):
 *   - the owner is told at once (push + email; Hub alert for partners):
 *     "not you? call us" — a real owner notices within the day;
 *   - payouts wait PAYOUT_HOLD_HOURS (24) from the change: withdrawals can
 *     still be requested, but no payout (automatic, manual, scheduled) goes
 *     out until then, and staff see why.
 *
 * Times are JS Dates written and compared by the server, never the
 * database's now(), so the window is right in any time zone.
 */

import { eq } from 'drizzle-orm';
import { db } from '../db';
import { employees, businessPartners, users } from '@shared/schema';
import { recordAudit } from '../lib/audit';
import logger from '../lib/logger';

export const PAYOUT_HOLD_HOURS = Number(process.env.PAYOUT_HOLD_HOURS ?? 24);
const SUPPORT_LINE = process.env.SUPPORT_PHONE ? ` Call ${process.env.SUPPORT_PHONE}` : ' Contact UniteFix support';

const istTime = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });

export interface PayoutHold { held: true; changedAt: Date; until: Date; hoursAgo: number; message: string }

/** Is a payout to these details on hold? */
export function holdFrom(changedAt: Date | null | undefined, now = new Date()): PayoutHold | null {
    if (!changedAt) return null;
    const until = new Date(changedAt.getTime() + PAYOUT_HOLD_HOURS * 3_600_000);
    if (until <= now) return null;
    const hoursAgo = Math.max(0, Math.floor((now.getTime() - changedAt.getTime()) / 3_600_000));
    return {
        held: true, changedAt, until, hoursAgo,
        message: `Payout details were changed ${hoursAgo < 1 ? 'less than an hour' : `${hoursAgo} hour${hoursAgo === 1 ? '' : 's'}`} ago. For safety, payouts to new details wait ${PAYOUT_HOLD_HOURS} hours: this can be paid from ${istTime(until)}.`,
    };
}

const mask = (v: string | null | undefined, kind: 'upi' | 'bank') =>
    // Bank changes arrive as "account|IFSC": the last four are the account's, not the IFSC's.
    !v ? 'none' : kind === 'upi' ? v.replace(/^(.{2}).*(@.*)$/, '$1•••$2') : `account ending ${v.split('|')[0].trim().slice(-4)}`;

export class PayoutGuard {
    /**
     * A technician's UPI ID or bank account was saved. Only a CHANGE (there was
     * one before, and it's different) starts the hold and the alert.
     */
    static async technicianChanged(employeeId: number, change: { kind: 'upi' | 'bank'; from: string | null | undefined; to: string | null | undefined; by: 'self' | 'staff'; byAdminId?: number | null }) {
        const from = (change.from ?? '').trim().toLowerCase(), to = (change.to ?? '').trim().toLowerCase();
        if (!from || from === to) return null;
        const now = new Date();
        const [emp] = await db.update(employees).set({ payoutDetailsChangedAt: now }).where(eq(employees.id, employeeId))
            .returning({ id: employees.id, userId: employees.userId });
        if (!emp) return null;
        await recordAudit({
            entityType: 'employee', entityId: employeeId, action: 'payout_details_changed', changedBy: change.byAdminId ?? null,
            metadata: { kind: change.kind, from: mask(change.from, change.kind), to: mask(change.to, change.kind), by: change.by, holdUntil: holdFrom(now, now)?.until },
        });
        const what = change.kind === 'upi' ? 'UPI ID' : 'bank account';
        const title = `Your payout ${what} was changed`;
        const body = `Payouts now go to ${mask(change.to, change.kind)}${change.by === 'staff' ? ' (changed by UniteFix staff)' : ''}. For your safety, the next payout waits ${PAYOUT_HOLD_HOURS} hours. Not you?${SUPPORT_LINE} right away.`;
        void this.tellUser(emp.userId, title, body);
        return holdFrom(now, now);
    }

    /** A partner business's payout bank account or UPI ID changed (not the first time). */
    static async partnerChanged(bpId: number, change: { kind: 'upi' | 'bank'; from: string | null | undefined; to: string | null | undefined; byAdminId?: number | null }) {
        const from = (change.from ?? '').trim().toLowerCase(), to = (change.to ?? '').trim().toLowerCase();
        if (!from || from === to) return null;
        const now = new Date();
        const [bp] = await db.update(businessPartners).set({ payoutDetailsChangedAt: now }).where(eq(businessPartners.id, bpId))
            .returning({ id: businessPartners.id, email: businessPartners.contactEmail, name: businessPartners.displayName });
        if (!bp) return null;
        await recordAudit({
            entityType: 'business_partner', entityId: bpId, action: 'payout_details_changed', changedBy: change.byAdminId ?? null,
            metadata: { kind: change.kind, from: mask(change.from, change.kind), to: mask(change.to, change.kind), holdUntil: holdFrom(now, now)?.until },
        });
        const what = change.kind === 'upi' ? 'UPI ID' : 'bank account';
        const title = `Your payout ${what} was changed`;
        const body = `UniteFix payouts for ${bp.name} now go to ${mask(change.to, change.kind)}. For your safety, the next payout waits ${PAYOUT_HOLD_HOURS} hours. Not you?${SUPPORT_LINE} right away.`;
        try {
            const { HubAlerts } = await import('./hub-alerts.service');
            await HubAlerts.send(bpId, 'payout_details_changed', { title, body, link: '/partner/money' });
        } catch (e: any) { logger.warn(`[PAYOUT_GUARD] hub alert failed: ${e?.message}`); }
        if (bp.email) void this.email(bp.email, title, body);
        return holdFrom(now, now);
    }

    static async technicianHold(employeeId: number, now = new Date()) {
        const [e] = await db.select({ at: employees.payoutDetailsChangedAt }).from(employees).where(eq(employees.id, employeeId)).limit(1);
        return holdFrom(e?.at, now);
    }

    static async partnerHold(bpId: number, now = new Date()) {
        const [b] = await db.select({ at: businessPartners.payoutDetailsChangedAt }).from(businessPartners).where(eq(businessPartners.id, bpId)).limit(1);
        return holdFrom(b?.at, now);
    }

    private static async tellUser(userId: number, title: string, body: string) {
        try {
            const { NotificationService } = await import('./notification.service');
            await NotificationService.sendToUser(userId, title, body, 'security', { type: 'payout_details_changed' });
            const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
            if (u?.email) await this.email(u.email, title, body);
        } catch (e: any) { logger.warn(`[PAYOUT_GUARD] alert failed: ${e?.message}`); }
    }

    private static async email(to: string, title: string, body: string) {
        try {
            const { NotificationService } = await import('./notification.service');
            await NotificationService.sendEmail(to, title, `<div style="font-family: sans-serif; padding: 20px; line-height: 1.5;"><h2>${title}</h2><p>${body}</p></div>`);
        } catch (e: any) { logger.warn(`[PAYOUT_GUARD] email failed: ${e?.message}`); }
    }
}
