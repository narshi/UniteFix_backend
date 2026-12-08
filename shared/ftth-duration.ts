/**
 * FTTH plan durations: months, or days.
 *
 * A months plan stores `durationMonths` and no `durationDays`. A days plan
 * stores `durationDays`, and `durationMonths` holds the nearest whole number of
 * months (at least 1): apps already installed only know months and divide by
 * them, and per-month add-ons (telephone rental) bill by them.
 *
 * Validity: a months plan runs to the same moment N months later. A days plan
 * counts the day it starts as day 1 and ends at 11:59:59 PM IST on day N —
 * recharge 30 days at any time on the 1st and it ends on the 30th at 11:59 PM.
 * Renewed early, the new days start the day after the current validity ends.
 */

export type PlanDuration = { durationMonths: number; durationDays?: number | null };

export const MAX_PLAN_DAYS = 1095;

export const isDaysPlan = (p: PlanDuration) => !!p.durationDays && p.durationDays > 0;

/** The month count stored alongside a days plan. */
export const monthsForDays = (days: number) => Math.max(1, Math.round(days / 30));

/** One key per duration: "d30" or "m6". Two plans of one speed clash on it. */
export const durationKey = (p: PlanDuration) => (isDaysPlan(p) ? `d${p.durationDays}` : `m${p.durationMonths}`);

/** "30 days", "1 month", "6 months"; short: "30 days", "6 mo". */
export function durationLabel(p: PlanDuration, short = false): string {
    if (isDaysPlan(p)) return `${p.durationDays} day${p.durationDays === 1 ? '' : 's'}`;
    const m = p.durationMonths;
    return short ? `${m} mo` : `${m} month${m === 1 ? '' : 's'}`;
}

/** Roughly how many days a plan lasts — for sorting and per-day figures. */
export const approxDays = (p: PlanDuration) => (isDaysPlan(p) ? p.durationDays! : p.durationMonths * 30);

/** Price per month (30 days for a days plan), rounded to the rupee. */
export const perMonthPrice = (price: number, p: PlanDuration) =>
    Math.round(isDaysPlan(p) ? (price * 30) / p.durationDays! : price / Math.max(1, p.durationMonths));

const IST_MS = 330 * 60_000;

/**
 * When a days plan ends: 11:59:59 PM IST on its last day. Day 1 is the IST
 * date of `start` — unless `start` is itself the end of a day (11:59:59 PM,
 * the end of the validity being extended), when day 1 is the next date.
 */
export function daysPlanEnd(start: Date, days: number): Date {
    const wall = new Date(start.getTime() + 1000 + IST_MS); // UTC fields now read as IST wall time
    return new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + days - 1, 23, 59, 59) - IST_MS);
}

const istDayNumber = (d: Date) => Math.floor((d.getTime() + IST_MS) / 86_400_000);

/**
 * Days left on a validity, counting today: a 30-day plan bought today has 30,
 * its last day has 1 ("ends tonight"), and once it has ended, 0. IST calendar
 * days — the app's "days left" and the renewal reminders both use this.
 */
export function daysLeftIst(validTill: Date, now = new Date()): number {
    if (validTill.getTime() <= now.getTime()) return 0;
    return istDayNumber(validTill) - istDayNumber(now) + 1;
}
