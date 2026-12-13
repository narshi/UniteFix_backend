/**
 * Login lock-out for admin_users logins — staff, Partner Hub owners and staff,
 * FTTH operators all sign in at /api/admin/auth/login.
 *
 * Every 5th wrong password in a row locks the login: 15 minutes, then 30, 60…
 * up to 24 hours. A good password resets it. Staff with 'accounts' access can
 * unlock early.
 *
 * The attempt is counted, and the lock set, in ONE statement that refuses a
 * locked row — so 100 guesses fired at once can't all be checked before the
 * lock lands: the 5th sets it, the rest are refused without a password check.
 *
 * Times are passed as UTC text (never NOW(), never a raw Date, which the driver
 * sends as local time): Drizzle reads these columns as UTC, so they must agree.
 */

import bcrypt from 'bcrypt';
import { sql, eq } from 'drizzle-orm';
import { db } from '../db';
import { adminUsers } from '@shared/schema';
import { recordAudit } from '../lib/audit';
import logger from '../lib/logger';

export const LOCK_EVERY = 5;
export const FIRST_LOCK_MINUTES = 15;
export const MAX_LOCK_MINUTES = 24 * 60;

/** How long the n-th failure locks for (n = failures in a row), or 0 if it doesn't. */
export function lockMinutesFor(n: number): number {
    if (n < LOCK_EVERY || n % LOCK_EVERY !== 0) return 0;
    return Math.min(FIRST_LOCK_MINUTES * 2 ** (n / LOCK_EVERY - 1), MAX_LOCK_MINUTES);
}

// A real bcrypt hash of a random string: comparing against it takes as long as
// a real check, so an unknown username isn't answered faster than a wrong
// password (which would tell a guesser which usernames exist).
const DUMMY_HASH = bcrypt.hashSync(`no-such-user-${Math.random()}`, 10);
export async function spendPasswordCheckTime(password: string) {
    await bcrypt.compare(password, DUMMY_HASH).catch(() => false);
}

export type AttemptStart =
    | { ok: true; failuresSoFar: number; lockedNow: boolean }
    | { ok: false; lockedUntil: Date };

export class LoginGuard {
    /**
     * Before checking the password: count this attempt as a failure (undone by
     * `succeeded`) and set the lock if it's the 5th, 10th…; refuse if already locked.
     */
    static async begin(adminId: number, now = new Date()): Promise<AttemptStart> {
        // As UTC text: the driver would otherwise send local time, and Drizzle reads these columns as UTC.
        const utc = now.toISOString();
        const rows = await db.execute(sql`
            UPDATE admin_users
               SET failed_login_count = failed_login_count + 1,
                   last_failed_login_at = ${utc}::timestamp,
                   locked_until = CASE
                       WHEN (failed_login_count + 1) >= ${LOCK_EVERY} AND (failed_login_count + 1) % ${LOCK_EVERY} = 0
                       THEN ${utc}::timestamp + make_interval(mins => LEAST(${FIRST_LOCK_MINUTES} * POWER(2, ((failed_login_count + 1) / ${LOCK_EVERY}) - 1), ${MAX_LOCK_MINUTES})::int)
                       ELSE locked_until END
             WHERE id = ${adminId} AND (locked_until IS NULL OR locked_until <= ${utc}::timestamp)
         RETURNING failed_login_count, locked_until`);
        const row = (rows as any).rows?.[0] ?? (rows as any)[0];
        if (!row) {
            const [cur] = await db.select({ lockedUntil: adminUsers.lockedUntil }).from(adminUsers).where(eq(adminUsers.id, adminId)).limit(1);
            return { ok: false, lockedUntil: cur?.lockedUntil ?? new Date(now.getTime() + FIRST_LOCK_MINUTES * 60_000) };
        }
        const n = Number(row.failed_login_count);
        return { ok: true, failuresSoFar: n, lockedNow: lockMinutesFor(n) > 0 };
    }

    /** The password was right: clear the count and any lock this attempt set. */
    static async succeeded(adminId: number) {
        await db.update(adminUsers).set({ failedLoginCount: 0, lockedUntil: null }).where(eq(adminUsers.id, adminId));
    }

    /** The password was wrong. If this attempt locked the login, record it and tell super admins. */
    static async failed(admin: { id: number; username: string | null; role: string | null }, attempt: { failuresSoFar: number; lockedNow: boolean }, ip: string) {
        if (!attempt.lockedNow) return;
        const minutes = lockMinutesFor(attempt.failuresSoFar);
        logger.warn('[AUTH] Login locked after repeated wrong passwords', { adminId: admin.id, username: admin.username, failures: attempt.failuresSoFar, minutes, ip });
        await recordAudit({
            entityType: 'admin_user', entityId: admin.id, action: 'login_locked', changedBy: null,
            metadata: { failures: attempt.failuresSoFar, minutes, ip },
        });
        try {
            const { NotificationService } = await import('./notification.service');
            await NotificationService.sendToAdmins(
                'Login locked',
                `${admin.username ?? `Account #${admin.id}`} (${admin.role ?? 'account'}) was locked for ${minutes} minutes after ${attempt.failuresSoFar} wrong passwords in a row, from ${ip}. If this wasn't them, check the account.`,
                { type: 'login_locked', adminId: admin.id },
            );
        } catch (e: any) { logger.warn(`[AUTH] lock alert failed: ${e?.message}`); }
    }

    /** Staff unlock: clears the count and the lock. */
    static async unlock(adminId: number, byAdminId: number) {
        const [row] = await db.update(adminUsers).set({ failedLoginCount: 0, lockedUntil: null })
            .where(eq(adminUsers.id, adminId)).returning({ id: adminUsers.id, username: adminUsers.username });
        if (!row) return null;
        await recordAudit({ entityType: 'admin_user', entityId: adminId, action: 'login_unlocked', changedBy: byAdminId, metadata: {} });
        return row;
    }

    static minutesLeft(until: Date, now = new Date()) {
        return Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 60_000));
    }
}
