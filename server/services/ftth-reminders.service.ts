/**
 * Broadband renewal reminders: every day for the last 5 days of a recharge.
 *
 * On each of the last 5 days, the member the connection belongs to (the one
 * who can recharge it) gets one push and in-app notification, from 9 AM IST:
 * "5 days left" … "3 days left", "ends tomorrow", "ends tonight at 11:59 PM".
 * Days left counts today, in IST — the same number the app shows (daysLeftIst).
 *
 * Exactly once: ftth_renewal_reminders has a unique (connection, valid_till,
 * days_left) row, claimed before the notification goes. The job can run every
 * few minutes and the server can restart all day without anyone getting a
 * second copy; a recharge moves valid_till, so the next period starts fresh
 * and an early recharge stops the rest of this period's reminders.
 *
 * Tunable without a deploy (Settings → Platform config):
 *   FTTH_CONFIG.RENEWAL_REMINDER_FROM_DAYS  5   how many days before the end to start
 *   FTTH_CONFIG.RENEWAL_REMINDER_HOUR_IST   9   the earliest hour (IST) to send
 */

import { and, eq, gt, isNotNull, lte } from 'drizzle-orm';
import { db } from '../db';
import { ftthConnections, ftthOperators, ftthRenewalReminders } from '@shared/schema';
import { daysLeftIst } from '@shared/ftth-duration';
import { configService } from './config.service';
import { NotificationService } from './notification.service';
import logger from '../lib/logger';

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

const istHour = (d: Date) => new Date(d.getTime() + IST_MS).getUTCHours();

/** "Wed, 6 Jan" and "11:59 PM", in IST. */
function istParts(d: Date) {
    const date = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' }).format(d);
    const time = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }).format(d).toUpperCase().replace(/\s+/g, ' ');
    return { date, time };
}

/** The words a member reads; daysLeft counts today (1 = the last day). Exported for the test. */
export function renewalMessage(daysLeft: number, validTill: Date, operator: string, ispId: string | null) {
    const { date, time } = istParts(validTill);
    const conn = ispId ? `${operator} connection (ID ${ispId})` : `${operator} connection`;
    if (daysLeft <= 1) {
        return {
            title: `Your broadband plan ends ${time === '11:59 PM' ? 'tonight' : 'today'} at ${time}`,
            body: `Today is the last day of your ${conn}. Recharge now in UniteFix and your internet keeps running without a break.`,
        };
    }
    if (daysLeft === 2) {
        return {
            title: 'Your broadband plan ends tomorrow',
            body: `Your ${conn} is active till tomorrow, ${date}, ${time}. Recharge today to stay connected without interruption.`,
        };
    }
    return {
        title: `${daysLeft} days left on your broadband plan`,
        body: `Your ${conn} is active till ${date}, ${time}. Recharge early in UniteFix — your new days start after the current plan ends, so you lose nothing.`,
    };
}

/** `operatorId` narrows a run to one operator (tests). */
export async function sendFtthRenewalReminders(now = new Date(), opts: { operatorId?: number } = {}): Promise<{ sent: number; checked: number }> {
    const fromDays = Math.min(30, Math.max(1, Number(await configService.get<number>('FTTH_CONFIG.RENEWAL_REMINDER_FROM_DAYS', 5)) || 0));
    const hour = Math.min(23, Math.max(0, Number(await configService.get<number>('FTTH_CONFIG.RENEWAL_REMINDER_HOUR_IST', 9)) || 0));
    if (istHour(now) < hour) return { sent: 0, checked: 0 };

    // Still running, and ending within the window (+1 day of slack for the IST
    // day boundary; the exact day is worked out below).
    const rows = await db.select({
        id: ftthConnections.id,
        userId: ftthConnections.userId,
        validTill: ftthConnections.validTill,
        ispConnectionId: ftthConnections.ispConnectionId,
        operator: ftthOperators.companyName,
    })
        .from(ftthConnections)
        .innerJoin(ftthOperators, eq(ftthOperators.id, ftthConnections.operatorId))
        .where(and(
            eq(ftthConnections.status, 'active'),
            ...(opts.operatorId ? [eq(ftthConnections.operatorId, opts.operatorId)] : []),
            isNotNull(ftthConnections.userId),
            gt(ftthConnections.validTill, now),
            lte(ftthConnections.validTill, new Date(now.getTime() + (fromDays + 1) * DAY_MS)),
        ));

    let sent = 0;
    for (const c of rows) {
        const validTill = c.validTill!;
        const daysLeft = daysLeftIst(validTill, now);
        if (daysLeft < 1 || daysLeft > fromDays) continue;
        // Claim first: whoever inserts the row sends; a second run, or a second
        // server, finds it there and sends nothing.
        const claimed = await db.insert(ftthRenewalReminders)
            .values({ connectionId: c.id, userId: c.userId!, validTill, daysLeft })
            .onConflictDoNothing()
            .returning({ id: ftthRenewalReminders.id });
        if (!claimed.length) continue;
        const { title, body } = renewalMessage(daysLeft, validTill, c.operator, c.ispConnectionId);
        NotificationService.notify(c.userId, title, body, 'ftth_renewal_reminder', {
            connectionId: c.id, daysLeft, validTill: validTill.toISOString(),
        });
        sent++;
    }
    if (sent) logger.info(`[CRON] Sent ${sent} broadband renewal reminder(s)`);
    return { sent, checked: rows.length };
}
