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
