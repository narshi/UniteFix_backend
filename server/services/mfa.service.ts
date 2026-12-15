/**
 * Two-step login (TOTP) for website logins: staff, Partner Hub, operators.
 *
 * Who MUST use it is a deployment setting, MFA_REQUIRED (comma list; empty =
 * nobody, so turning the feature on changes nothing until it is set):
 *   super_admin      super admins
 *   finance          staff who can manage withdrawals or payments
 *   staff            every staff login
 *   partner_payouts  Partner Hub logins of a business with a bank account or UPI ID on file
 *   partners         every Partner Hub login
 *   operators        FTTH operator logins
 *   all              everyone
 * Anyone may set it up before it's required.
 *
 * Partner Hub, by date: PARTNER_MFA_FROM=YYYY-MM-DD makes partner_payouts
 * required from 00:00 IST that day, without anyone touching Render on the
 * day. Before it, those partners see a banner with the date; from it, a Hub
 * login without two-step can only set it up (authenticateHub), including a
 * login that signed in before the date.
 *
 * Sign-in: password → (if set up) a 6-digit code or a backup code → token.
 * Not set up but required: password → set up now (QR) → token. Between the
 * steps the browser holds a 10-minute "half sign-in" token signed with a
 * DIFFERENT key, so no other check in the system can mistake it for a login.
 *
 * Wrong codes count toward the same lock-out as wrong passwords (LoginGuard).
 * A code can't be used twice (mfa_last_step). Backup codes are single use,
 * stored hashed.
 *
 * Step-up: payouts, bank-change decisions and the database console ask for a
 * code again if this sign-in hasn't entered one in the last 10 minutes.
 */

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';
import type { Request, Response, NextFunction } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { adminUsers, authSessions } from '@shared/schema';
import { seal, open } from '../lib/secret-box';
import { verifyCode, newSecret, otpauthUrl } from '../lib/totp';
import { recordAudit } from '../lib/audit';
import logger from '../lib/logger';
import { piiOf } from '../lib/pii-fields';

export const STEP_UP_MINUTES = 10;
const HALF_TOKEN_MINUTES = 10;
const BACKUP_CODE_COUNT = 10;
const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i

export type MfaGroup = 'super_admin' | 'finance' | 'staff' | 'partner_payouts' | 'partners' | 'operators' | 'all';

const halfKey = () => crypto.createHash('sha256').update(`mfa-half-signin:${process.env.JWT_SECRET ?? ''}`).digest('hex');
const hashBackup = (c: string) => crypto.createHash('sha256').update(`backup:${c.toLowerCase().replace(/[^a-z0-9]/g, '')}`).digest('hex');

/** PARTNER_MFA_FROM as the moment it starts (00:00 IST), or null when unset or malformed. */
export function partnerRequiredFrom(): Date | null {
    const v = String(process.env.PARTNER_MFA_FROM ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
    const d = new Date(`${v}T00:00:00+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
}

export function requiredGroups(now: Date = new Date()): Set<MfaGroup> {
    const groups = new Set(String(process.env.MFA_REQUIRED ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean) as MfaGroup[]);
    const from = partnerRequiredFrom();
    if (from && now.getTime() >= from.getTime()) groups.add('partner_payouts');
    return groups;
}

/** Could a Partner Hub login be required to use two-step at all right now? (Cheap: no database.) */
function hubRequirementActive(): boolean {
    const req = requiredGroups();
    return req.has('all') || req.has('partners') || req.has('partner_payouts') || req.has('operators');
}

/**
 * For authenticateHub, on every Hub request: true when this login must have
 * two-step and has not set it up. Logins that have it, or when nothing is
 * required, cost no lookup; the answer is kept for a minute per login.
 */
const hubCache = new Map<number, { at: number; required: boolean }>();
export async function hubNeedsTwoStep(adminUserId: number, mfaEnabled: boolean): Promise<boolean> {
    if (mfaEnabled || !hubRequirementActive()) return false;
    const hit = hubCache.get(adminUserId);
    if (hit && Date.now() - hit.at < 60_000) return hit.required;
    const required = await isRequiredFor(adminUserId);
    hubCache.set(adminUserId, { at: Date.now(), required });
    if (hubCache.size > 5000) hubCache.clear();
    return required;
}

/** The groups this login belongs to (for MFA_REQUIRED). */
export async function groupsOf(adminUserId: number): Promise<Set<MfaGroup>> {
    const groups = new Set<MfaGroup>(['all']);
    const { resolveAdminIdentity } = await import('../middleware/auth.middleware');
    const id = await resolveAdminIdentity(adminUserId);
    if (!id) return groups;
    const { PartnerHubService } = await import('./partner-hub.service');
    const hub = await PartnerHubService.resolve(adminUserId).catch(() => null);
    if (hub) {
        groups.add('partners');
        const bp = hub.bp as any;
        if (piiOf(bp, 'bankAccountNumber') || bp.upiId) groups.add('partner_payouts');
    } else if (id.scope === 'operator') {
        groups.add('operators');
    } else {
        groups.add('staff');
        if (id.role === 'super_admin') groups.add('super_admin');
        if (['withdrawals:manage', 'payments:manage'].some(c => id.capabilities.has(c))) groups.add('finance');
    }
    return groups;
}

export async function isRequiredFor(adminUserId: number): Promise<boolean> {
    const req = requiredGroups();
    if (!req.size) return false;
    const mine = await groupsOf(adminUserId);
    return Array.from(req).some(g => mine.has(g));
}

function newBackupCodes(): { plain: string[]; hashed: string[] } {
    const plain = Array.from({ length: BACKUP_CODE_COUNT }, () => {
        const b = crypto.randomBytes(8);
        const s = Array.from(b, x => BACKUP_ALPHABET[x % BACKUP_ALPHABET.length]).join('');
        return `${s.slice(0, 4)}-${s.slice(4)}`;
    });
    return { plain, hashed: plain.map(hashBackup) };
}

export class MfaService {
    // ── half sign-in token (between password and code) ──

    /** `weak`: the password just used is a well-known one (carried so the final step can still warn). */
    static halfToken(adminUserId: number, purpose: 'verify' | 'setup', weak = false): string {
        return jwt.sign({ mfa: purpose, uid: adminUserId, weak }, halfKey(), { expiresIn: `${HALF_TOKEN_MINUTES}m` });
    }

    static readHalfToken(token: unknown): { adminUserId: number; purpose: 'verify' | 'setup'; weak: boolean } | null {
        if (typeof token !== 'string') return null;
        try {
            const d: any = jwt.verify(token, halfKey());
            return Number.isInteger(d?.uid) && (d.mfa === 'verify' || d.mfa === 'setup') ? { adminUserId: d.uid, purpose: d.mfa, weak: d.weak === true } : null;
        } catch { return null; }
    }

    // ── state ──

    static async status(adminUserId: number) {
        const [r] = await db.select({ enabledAt: adminUsers.mfaEnabledAt, codes: adminUsers.mfaBackupCodes })
            .from(adminUsers).where(eq(adminUsers.id, adminUserId)).limit(1);
        const groups = await groupsOf(adminUserId);
        const req = requiredGroups();
        const from = partnerRequiredFrom();
        return {
            enabled: !!r?.enabledAt,
            enabledAt: r?.enabledAt ?? null,
            backupCodesLeft: r?.codes?.length ?? 0,
            required: Array.from(req).some(g => groups.has(g)),
            // A date ahead, for this login: the Hub's banner shows it.
            requiredFrom: from && from.getTime() > Date.now() && groups.has('partner_payouts') ? from.toISOString() : null,
            isPartner: groups.has('partners'),
        };
    }

    static async isEnabled(adminUserId: number): Promise<boolean> {
        const [r] = await db.select({ enabledAt: adminUsers.mfaEnabledAt }).from(adminUsers).where(eq(adminUsers.id, adminUserId)).limit(1);
        return !!r?.enabledAt;
    }

    // ── setup ──

    /** Start (or restart) setup: a new secret, waiting for its first code. */
    static async beginSetup(adminUserId: number) {
        const [a] = await db.select({ username: adminUsers.username, email: adminUsers.email }).from(adminUsers).where(eq(adminUsers.id, adminUserId)).limit(1);
        if (!a) throw Object.assign(new Error('Account not found'), { status: 404 });
        const secret = newSecret();
        await db.update(adminUsers).set({ mfaPendingSecret: seal(secret) }).where(eq(adminUsers.id, adminUserId));
        const url = otpauthUrl(secret, a.username || a.email || `account-${adminUserId}`);
        return { secret, otpauthUrl: url, qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }) };
    }

    /** The first code from the app proves it has the secret: switch two-step on and hand out backup codes (shown once). */
    static async confirmSetup(adminUserId: number, code: string): Promise<{ ok: true; backupCodes: string[] } | { ok: false; message: string }> {
        const [a] = await db.select({ pending: adminUsers.mfaPendingSecret }).from(adminUsers).where(eq(adminUsers.id, adminUserId)).limit(1);
        const secret = open(a?.pending);
        if (!secret) return { ok: false, message: 'Start the setup again: scan a new QR code.' };
        const step = verifyCode(secret, code);
        if (step == null) return { ok: false, message: 'That code is not right. Check the phone\'s time is set automatically, and enter the code showing now.' };
        const { plain, hashed } = newBackupCodes();
        await db.update(adminUsers).set({
            mfaSecret: seal(secret), mfaPendingSecret: null, mfaEnabledAt: new Date(), mfaLastStep: step, mfaBackupCodes: hashed,
        }).where(eq(adminUsers.id, adminUserId));
        await recordAudit({ entityType: 'admin_user', entityId: adminUserId, action: 'mfa_enabled', changedBy: adminUserId, metadata: {} });
        return { ok: true, backupCodes: plain };
    }

    // ── checking a code ──

    /**
     * A 6-digit code from the app, or a backup code (used up). Refuses a code
     * already used. Atomic on mfa_last_step so two requests can't both spend it.
     */
    static async check(adminUserId: number, input: string): Promise<{ ok: boolean; usedBackup?: boolean; backupCodesLeft?: number }> {
        const [a] = await db.select({ secret: adminUsers.mfaSecret, last: adminUsers.mfaLastStep, codes: adminUsers.mfaBackupCodes, enabledAt: adminUsers.mfaEnabledAt })
            .from(adminUsers).where(eq(adminUsers.id, adminUserId)).limit(1);
        if (!a?.enabledAt) return { ok: false };
        const raw = String(input ?? '').trim();
        if (/^\d{3}\s?\d{3}$/.test(raw)) {
            const secret = open(a.secret);
            if (!secret) { logger.error('[MFA] stored secret cannot be opened (key changed?)', { adminUserId }); return { ok: false }; }
            const step = verifyCode(secret, raw);
            if (step == null || (a.last != null && step <= a.last)) return { ok: false };
            const won = await db.update(adminUsers).set({ mfaLastStep: step })
                .where(and(eq(adminUsers.id, adminUserId), a.last == null ? isNull(adminUsers.mfaLastStep) : eq(adminUsers.mfaLastStep, a.last)))
                .returning({ id: adminUsers.id });
            return { ok: won.length === 1 };
        }
        const h = hashBackup(raw);
        const codes = a.codes ?? [];
        if (!raw || !codes.includes(h)) return { ok: false };
        const left = codes.filter(c => c !== h);
        await db.update(adminUsers).set({ mfaBackupCodes: left }).where(eq(adminUsers.id, adminUserId));
        await recordAudit({ entityType: 'admin_user', entityId: adminUserId, action: 'mfa_backup_code_used', changedBy: adminUserId, metadata: { left: left.length } });
        return { ok: true, usedBackup: true, backupCodesLeft: left.length };
    }

    static async newBackupCodes(adminUserId: number): Promise<string[]> {
        const { plain, hashed } = newBackupCodes();
        await db.update(adminUsers).set({ mfaBackupCodes: hashed }).where(eq(adminUsers.id, adminUserId));
        await recordAudit({ entityType: 'admin_user', entityId: adminUserId, action: 'mfa_backup_codes_renewed', changedBy: adminUserId, metadata: {} });
        return plain;
    }

    /** Switch off (the person, with a code; or a super admin's reset for a lost phone). */
    static async disable(adminUserId: number, byAdminId: number, action: 'mfa_disabled' | 'mfa_reset') {
        await db.update(adminUsers).set({ mfaSecret: null, mfaPendingSecret: null, mfaEnabledAt: null, mfaLastStep: null, mfaBackupCodes: null })
            .where(eq(adminUsers.id, adminUserId));
        await recordAudit({ entityType: 'admin_user', entityId: adminUserId, action, changedBy: byAdminId, metadata: {} });
    }

    // ── step-up ──

    static async markSession(sid: number | null | undefined) {
        if (sid) await db.update(authSessions).set({ mfaAt: new Date() }).where(eq(authSessions.id, sid));
    }

    static async recentlyVerified(sid: number | null | undefined): Promise<boolean> {
        if (!sid) return false;
        const [s] = await db.select({ at: authSessions.mfaAt }).from(authSessions).where(eq(authSessions.id, sid)).limit(1);
        return !!s?.at && Date.now() - s.at.getTime() < STEP_UP_MINUTES * 60_000;
    }
}

/** Never send these to a browser. */
export function withoutSecrets<T extends Record<string, any>>(row: T) {
    const { password, mfaSecret, mfaPendingSecret, mfaBackupCodes, mfaLastStep, failedLoginCount, lockedUntil, lastFailedLoginAt, ...rest } = row as any;
    return { ...rest, mfaEnabled: !!(row as any).mfaEnabledAt } as Omit<T, 'password' | 'mfaSecret' | 'mfaPendingSecret' | 'mfaBackupCodes' | 'mfaLastStep'> & { mfaEnabled: boolean };
}

/**
 * Before a sensitive action (payouts, bank-change decisions, database
 * console): if this login has two-step on and hasn't entered a code in the
 * last 10 minutes, answer 403 MFA_STEP_UP — the website asks for a code
 * (POST /api/admin/auth/mfa/step-up) and retries. A login without two-step
 * passes, unless MFA_REQUIRED covers it (then it must set it up first).
 */
export function requireRecentMfa(req: Request, res: Response, next: NextFunction) {
    const adminId: number | undefined = (req as any).admin?.userId;
    if (!adminId) return next();
    let sid: number | undefined;
    try {
        const d: any = jwt.verify(String(req.headers.authorization ?? '').slice(7), process.env.JWT_SECRET as string);
        sid = Number.isInteger(d?.sid) ? d.sid : undefined;
    } catch { /* authenticateAdmin already checked it */ }
    (async () => {
        if (!(await MfaService.isEnabled(adminId))) {
            if (await isRequiredFor(adminId)) {
                return res.status(403).json({ success: false, code: 'MFA_SETUP_REQUIRED', message: 'Set up two-step login first (your name → Two-step login).' });
            }
            return next();
        }
        if (await MfaService.recentlyVerified(sid)) return next();
        res.status(403).json({ success: false, code: 'MFA_STEP_UP', message: 'Enter the 6-digit code from your authenticator app to continue.' });
    })().catch(next);
}

