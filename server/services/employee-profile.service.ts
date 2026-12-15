/**
 * Who an expert is and how they got here, for the admin employee page.
 *
 * The page had jobs, wallet, payouts and ratings, but not the questions staff
 * actually ask first: when did they join, how (signed up in the app, added by
 * staff, added by a partner, joined a partner with a code), which partner
 * they work for, who verified them and when, which devices they use, and what
 * has happened on the account. This collects that, plus one timeline.
 *
 * Read-only. Identity numbers arrive already masked (redactEmployee); nothing
 * here widens what a role can see: money events in the timeline follow the same
 * payments:view / withdrawals:view gates as the Wallet and Payouts tabs.
 *
 * How someone joined is recorded from 15 Dec 2026 ('employee_created' audit
 * rows). For older accounts it is worked out from what each path leaves
 * behind, and marked as inferred:
 *   - only staff and Partner Hub get an SP… id (createServiceProvider); the app
 *     sign-up paths never assign one;
 *   - Partner Hub sets partner_type 'Partner staff' or 'Partner owner'.
 */

import { db } from '../db';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
    adminUsers, auditLogs, authSessions, businessPartners, partnerTechnicianInvites,
    serviceRequests, withdrawalRequests, ratings, users,
} from '@shared/schema';
import { recordAudit } from '../lib/audit';

export type JoinedVia = 'app_signup' | 'admin' | 'partner_hub' | 'partner_owner' | 'unknown';

/** Record how an expert came to exist. Call right after creating the employees row. */
export async function recordEmployeeCreated(employeeId: number, via: JoinedVia, opts: { changedBy?: number | null; method?: string; businessPartnerId?: number } = {}) {
    await recordAudit({
        entityType: 'employee', entityId: employeeId, action: 'employee_created', changedBy: opts.changedBy ?? null,
        metadata: { via, ...(opts.method ? { method: opts.method } : {}), ...(opts.businessPartnerId ? { businessPartnerId: opts.businessPartnerId } : {}) },
    });
}

/**
 * Is there a record that someone checked this expert's documents and verified
 * them? Either the verified-by / verified-at columns (the verification page,
 * Verify on the Employees page, Add expert with "documents checked"), or an
 * 'employee_verified' audit row. Being created already verified, or being
 * activated, is not a check of documents and does not count.
 */
export async function verificationOnRecord(emp: { id: number; documentVerifiedAt?: Date | null }): Promise<boolean> {
    if (emp.documentVerifiedAt) return true;
    const [row] = await db.select({ id: auditLogs.id }).from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'employee'), eq(auditLogs.entityId, emp.id), eq(auditLogs.action, 'employee_verified')))
        .limit(1);
    return !!row;
}

export interface ActivityItem {
    at: string;
    kind: 'account' | 'verification' | 'partner' | 'job' | 'payout' | 'rating' | 'sign_in' | 'payout_details' | 'admin';
    title: string;
    detail?: string | null;
    by?: string | null;
}

const ACTION_TITLES: Record<string, string> = {
    employee_created: 'Account created',
    employee_verified: 'Verified',
    employee_rejected: 'Rejected',
    employee_suspended: 'Suspended',
    employee_activated: 'Activated (unsuspended)',
    employee_joined_partner: 'Joined a partner with a joining code',
    employee_bank_changed: 'Bank details changed by staff',
    payout_details_changed: 'Payout details changed',
    upi_verified: 'UPI ID verified',
    upi_not_found: 'UPI ID checked: not found',
    wallet_topped_up: 'Wallet topped up by staff',
    wallet_deducted: 'Wallet deduction by staff',
};
const VIA_LABEL: Record<JoinedVia, string> = {
    app_signup: 'Signed up in the expert app',
    admin: 'Added by UniteFix staff (Add expert)',
    partner_hub: 'Added by a partner in Partner Hub',
    partner_owner: 'Partner owner, added themselves as a technician',
    unknown: 'Not recorded',
};

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null);
const rows = (r: unknown): any[] => (r as any)?.rows ?? (Array.isArray(r) ? r : []);

export async function employeeProfile(
    emp: Record<string, any>,            // the employees row, already through redactEmployee
    user: { id: number; createdAt: Date | null; deletedAt: Date | null; isActive: boolean | null; phoneVerified: boolean | null; truecallerId: string | null } | null,
    caps: Set<string> | undefined,
) {
    const id: number = emp.id;
    const canSeeWallet = caps?.has('payments:view') ?? false;
    const canSeeWithdrawals = caps?.has('withdrawals:view') ?? false;

    const audits = await db.select({
        at: auditLogs.createdAt, action: auditLogs.action, fromState: auditLogs.fromState, toState: auditLogs.toState,
        metadata: auditLogs.metadata, byId: auditLogs.changedBy, by: adminUsers.username,
    }).from(auditLogs).leftJoin(adminUsers, eq(adminUsers.id, auditLogs.changedBy))
        .where(and(eq(auditLogs.entityType, 'employee'), eq(auditLogs.entityId, id)))
        .orderBy(desc(auditLogs.createdAt)).limit(300);

    // ── How they joined ──
    const created = audits.find(a => a.action === 'employee_created');
    let joined: { via: JoinedVia; label: string; at: string | null; by: string | null; method: string | null; inferred: boolean };
    if (created) {
        const m: any = created.metadata ?? {};
        const via = (m.via as JoinedVia) ?? 'unknown';
        joined = { via, label: VIA_LABEL[via] ?? VIA_LABEL.unknown, at: iso(created.at), by: created.by ?? null, method: m.method ?? null, inferred: false };
    } else {
        const via: JoinedVia = emp.partnerType === 'Partner staff' ? 'partner_hub'
            : emp.partnerType === 'Partner owner' ? 'partner_owner'
                : !emp.partnerId ? 'app_signup'
                    : 'admin';
        joined = { via, label: VIA_LABEL[via], at: iso(emp.createdAt), by: null, method: null, inferred: true };
    }

    // ── Partner ──
    let partner: any = null;
    if (emp.managedByPartnerId) {
        const [bp] = await db.select({
            id: businessPartners.id, partnerCode: businessPartners.partnerCode, displayName: businessPartners.displayName,
            legalName: businessPartners.legalName, contactName: businessPartners.contactName, contactPhone: businessPartners.contactPhone,
            district: businessPartners.district, status: businessPartners.status,
        }).from(businessPartners).where(eq(businessPartners.id, emp.managedByPartnerId)).limit(1);
        const [invite] = await db.select({ acceptedAt: partnerTechnicianInvites.acceptedAt, sentAt: partnerTechnicianInvites.createdAt })
            .from(partnerTechnicianInvites)
            .where(and(eq(partnerTechnicianInvites.employeeId, id), eq(partnerTechnicianInvites.businessPartnerId, emp.managedByPartnerId), eq(partnerTechnicianInvites.status, 'accepted')))
            .orderBy(desc(partnerTechnicianInvites.acceptedAt)).limit(1);
        partner = {
            ...(bp ?? { id: emp.managedByPartnerId }),
            isOwner: !!emp.isPartnerOwner,
            how: invite ? 'joining_code' : emp.isPartnerOwner ? 'owner' : 'added',
            since: iso(invite?.acceptedAt) ?? iso(emp.createdAt),
            commission: emp.partnerCommissionType ? { type: emp.partnerCommissionType, value: emp.partnerCommissionValue } : null,
        };
    }

    // ── Verification ──
    let verifiedBy: string | null = null;
    if (emp.documentVerifiedBy) {
        const [a] = await db.select({ username: adminUsers.username }).from(adminUsers).where(eq(adminUsers.id, emp.documentVerifiedBy)).limit(1);
        verifiedBy = a?.username ?? `admin #${emp.documentVerifiedBy}`;
    }
    const lastDecision = audits.find(a => /^employee_(verified|rejected|suspended|activated)$/.test(a.action));
    const verification = {
        status: emp.documentVerificationStatus,
        at: iso(emp.documentVerifiedAt) ?? iso(lastDecision?.at),
        by: verifiedBy ?? lastDecision?.by ?? null,
        remarks: emp.adminRemarks ?? null,
        // Only the verification page recorded who and when before 15 Dec 2026.
        recorded: !!(emp.documentVerifiedAt || lastDecision),
        documents: { aadhaar: !!emp.hasAadhaarDoc, pan: !!emp.hasPanDoc, photo: !!emp.profilePhotoUrl },
        aadhaar: emp.aadhaarNumber ?? null,      // masked, ••••1234
        pan: emp.panNumber ?? null,              // masked
    };

    // ── Devices and sign-ins ──
    const sessions = user ? await db.select({
        createdAt: authSessions.createdAt, lastSeenAt: authSessions.lastSeenAt, endedAt: authSessions.endedAt, endedReason: authSessions.endedReason,
        platform: authSessions.platform, appVersion: authSessions.appVersion, city: authSessions.city, country: authSessions.country,
    }).from(authSessions).where(eq(authSessions.userId, user.id)).orderBy(desc(authSessions.createdAt)).limit(100) : [];
    const lastSeen = sessions.reduce<Date | null>((m, s) => { const t = s.lastSeenAt ?? s.createdAt; return t && (!m || t > m) ? t : m; }, null);

    // ── Work ──
    const [work] = rows(await db.execute(sql`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE status = 'completed')::int AS completed,
               count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
               count(*) FILTER (WHERE status NOT IN ('completed','cancelled'))::int AS open,
               min(created_at) AS first_at, max(created_at) AS last_at, max(completed_at) AS last_completed_at
          FROM service_requests WHERE provider_id = ${id}`));

    let partsGrantedBy: string | null = null;
    if (emp.partsAccessGrantedBy) {
        const [a] = await db.select({ username: adminUsers.username }).from(adminUsers).where(eq(adminUsers.id, emp.partsAccessGrantedBy)).limit(1);
        partsGrantedBy = a?.username ?? null;
    }

    // ── One timeline ──
    const activity: ActivityItem[] = [];
    const push = (a: ActivityItem | null) => { if (a && a.at) activity.push(a); };
    for (const a of audits) {
        const money = a.action === 'wallet_topped_up' || a.action === 'wallet_deducted';
        if (money && !canSeeWallet) continue;
        const m: any = a.metadata ?? {};
        const detail = a.action === 'employee_created' ? (VIA_LABEL[m.via as JoinedVia] ?? null) + (m.method ? ` (${m.method})` : '')
            : m.remarks ? `"${m.remarks}"`
                : a.fromState && a.toState ? `${a.fromState} → ${a.toState}`
                    : m.registeredName ? `Registered to ${m.registeredName}` : m.amount ? `₹${m.amount}` : null;
        push({ at: iso(a.at)!, kind: /verified|rejected|suspended|activated/.test(a.action) ? 'verification' : a.action.includes('partner') ? 'partner' : /bank|payout_details|upi/.test(a.action) ? 'payout_details' : a.action === 'employee_created' ? 'account' : 'admin', title: ACTION_TITLES[a.action] ?? a.action.replace(/_/g, ' '), detail, by: a.by ?? null });
    }
    if (!created) push({ at: iso(emp.createdAt)!, kind: 'account', title: 'Expert profile created', detail: `${joined.label} (worked out from the record)` });
    if (user?.createdAt && iso(user.createdAt) !== iso(emp.createdAt)) push({ at: iso(user.createdAt)!, kind: 'account', title: 'Login account created', detail: null });
    if (emp.documentVerifiedAt && !audits.some(a => a.action === 'employee_verified')) push({ at: iso(emp.documentVerifiedAt)!, kind: 'verification', title: `Marked ${emp.documentVerificationStatus}`, detail: null, by: verifiedBy });
    if (partner?.how === 'joining_code' && !audits.some(a => a.action === 'employee_joined_partner')) push({ at: partner.since, kind: 'partner', title: `Joined ${partner.displayName ?? 'a partner'} with a joining code` });
    if (emp.upiVerifiedAt && !audits.some(a => a.action === 'upi_verified')) push({ at: iso(emp.upiVerifiedAt)!, kind: 'payout_details', title: 'UPI ID verified', detail: emp.upiVerifiedName ? `Registered to ${emp.upiVerifiedName}` : null });
    if (emp.partsAccessGrantedAt) push({ at: iso(emp.partsAccessGrantedAt)!, kind: 'admin', title: 'Parts access granted', by: partsGrantedBy });
    for (const s of sessions) {
        push({ at: iso(s.createdAt)!, kind: 'sign_in', title: 'Signed in', detail: [s.platform, s.appVersion ? `app ${s.appVersion}` : null, s.city].filter(Boolean).join(' · ') || null });
        if (s.endedAt) push({ at: iso(s.endedAt)!, kind: 'sign_in', title: 'Signed out', detail: s.endedReason ?? null });
    }
    const jobs = await db.select({ id: serviceRequests.id, serviceId: serviceRequests.serviceId, serviceType: serviceRequests.serviceType, status: serviceRequests.status, createdAt: serviceRequests.createdAt, completedAt: serviceRequests.completedAt })
        .from(serviceRequests).where(eq(serviceRequests.providerId, id)).orderBy(desc(serviceRequests.createdAt)).limit(100);
    for (const j of jobs) {
        push({ at: iso(j.createdAt)!, kind: 'job', title: `Job ${j.serviceId ?? `#${j.id}`}`, detail: `${j.serviceType ?? 'Service'} · now ${j.status}` });
        if (j.completedAt) push({ at: iso(j.completedAt)!, kind: 'job', title: `Completed ${j.serviceId ?? `#${j.id}`}`, detail: j.serviceType ?? null });
    }
    const rated = await db.select({ at: ratings.createdAt, rating: ratings.rating, serviceId: serviceRequests.serviceId })
        .from(ratings).leftJoin(serviceRequests, eq(serviceRequests.id, ratings.serviceRequestId))
        .where(eq(ratings.toProviderId, id)).orderBy(desc(ratings.createdAt)).limit(100);
    for (const r of rated) push({ at: iso(r.at)!, kind: 'rating', title: `Rated ${r.rating}★`, detail: r.serviceId ?? null });
    if (canSeeWithdrawals) {
        const w = await db.select({ at: withdrawalRequests.createdAt, amount: withdrawalRequests.amount, method: withdrawalRequests.method, status: withdrawalRequests.status })
            .from(withdrawalRequests).where(eq(withdrawalRequests.partnerId, id)).orderBy(desc(withdrawalRequests.id)).limit(100);
        for (const x of w) push({ at: iso(x.at)!, kind: 'payout', title: `Payout request ₹${x.amount}`, detail: `${x.method} · ${x.status}` });
    }
    activity.sort((a, b) => b.at.localeCompare(a.at));

    return {
        profile: {
            joined,
            expertSince: iso(emp.createdAt),
            loginSince: iso(user?.createdAt),
            deletedAt: iso(user?.deletedAt),
            partner,
            verification,
            personal: {
                dateOfBirth: emp.dateOfBirth ?? null, gender: emp.gender ?? null, experienceYears: emp.experienceYears ?? null,
                qualifications: emp.qualifications ?? null, emergencyContact: emp.emergencyContact ?? null,
                skills: emp.skills ?? null, partnerType: emp.partnerType ?? null, businessName: emp.businessName ?? null,
            },
            account: {
                expertActive: !!emp.isActive, loginActive: user?.isActive ?? null, online: !!emp.isOnline,
                phoneVerified: user?.phoneVerified ?? null, truecaller: !!user?.truecallerId,
                lastSeenAt: iso(lastSeen), lastLocationAt: iso(emp.lastLocationUpdate),
                signIns: sessions.length,
                devices: sessions.filter(s => !s.endedAt).slice(0, 10).map(s => ({
                    platform: s.platform ?? null, appVersion: s.appVersion ?? null, place: [s.city, s.country].filter(Boolean).join(', ') || null,
                    signedInAt: iso(s.createdAt), lastSeenAt: iso(s.lastSeenAt),
                })),
            },
            parts: emp.partsAccess ? { access: emp.partsAccess, grantedAt: iso(emp.partsAccessGrantedAt), grantedBy: partsGrantedBy, depositWaived: !!emp.partsDepositWaived, depositWaivedReason: emp.partsDepositWaivedReason ?? null } : null,
            work: {
                total: work?.total ?? 0, completed: work?.completed ?? 0, cancelled: work?.cancelled ?? 0, open: work?.open ?? 0,
                firstJobAt: iso(work?.first_at), lastJobAt: iso(work?.last_at), lastCompletedAt: iso(work?.last_completed_at),
            },
        },
        activity: activity.slice(0, 400),
    };
}
