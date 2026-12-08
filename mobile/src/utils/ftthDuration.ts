/**
 * FTTH plan durations: months, or days (mirror of shared/ftth-duration.ts on
 * the server). A days plan has `durationDays`; it starts on the day of the
 * recharge and ends at 11:59 PM on its last day. `durationMonths` on a days
 * plan is only the nearest month count.
 */

export type PlanDuration = { durationMonths: number; durationDays?: number | null };

export const isDaysPlan = (p: PlanDuration) => !!p.durationDays && p.durationDays > 0;

/** "30 days", "1 month", "6 months"; short: "30 Days", "6 Mo" for chips. */
export function durationLabel(p: PlanDuration, short = false): string {
    if (isDaysPlan(p)) {
        const d = p.durationDays!;
        return short ? `${d} ${d === 1 ? 'Day' : 'Days'}` : `${d} day${d === 1 ? '' : 's'}`;
    }
    const m = p.durationMonths;
    return short ? `${m} Mo` : `${m} month${m === 1 ? '' : 's'}`;
}

export const approxDays = (p: PlanDuration) => (isDaysPlan(p) ? p.durationDays! : p.durationMonths * 30);

/** Price per month — per 30 days for a days plan. */
export const perMonthPrice = (price: number, p: PlanDuration) =>
    Math.round(isDaysPlan(p) ? (price * 30) / p.durationDays! : price / Math.max(1, p.durationMonths));

/** A year or longer: the "annual" styling. */
export const isAnnual = (p: PlanDuration) => approxDays(p) >= 360;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Wed, 6 Jan, 11:59 PM" in IST, without relying on the phone's timezone data. */
export function istDateTime(at: string | Date): string {
    const w = new Date(new Date(at).getTime() + 330 * 60_000); // UTC fields read as IST
    const h = w.getUTCHours(), m = w.getUTCMinutes();
    const time = `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
    return `${WEEKDAYS[w.getUTCDay()]}, ${w.getUTCDate()} ${MONTHS[w.getUTCMonth()]}, ${time}`;
}

export type ValidityTone = 'ok' | 'soon' | 'urgent' | 'expired';

/**
 * What a connection's validity says. `daysRemaining` comes from the server and
 * counts today (1 = the last day), the same count as the renewal reminders.
 */
export function validityInfo(c: { validTill?: string | null; daysRemaining?: number | null; isExpired?: boolean }) {
    if (!c.validTill) return null;
    const when = istDateTime(c.validTill);
    const time = when.split(', ').pop()!;
    const days = c.daysRemaining ?? 0;
    if (c.isExpired || days <= 0) {
        return { tone: 'expired' as ValidityTone, count: null, headline: 'Expired', detail: `Ended ${when}. Recharge to get back online.` };
    }
    if (days === 1) {
        return { tone: 'urgent' as ValidityTone, count: null, headline: time === '11:59 PM' ? 'Ends tonight' : 'Ends today', detail: `Last day — active till ${time}. Recharge now to stay online.` };
    }
    if (days === 2) {
        return { tone: 'urgent' as ValidityTone, count: null, headline: 'Ends tomorrow', detail: `Active till ${when}.` };
    }
    return {
        tone: (days <= 5 ? 'soon' : 'ok') as ValidityTone,
        count: days,
        headline: 'days left',
        detail: days <= 5 ? `Active till ${when}. Recharge early — you lose nothing.` : `Active till ${when}`,
    };
}
