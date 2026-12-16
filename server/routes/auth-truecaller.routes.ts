/**
 * Truecaller OAuth Authentication Routes
 * 
 * Handles the server-side exchange of Truecaller authorization codes
 * for user profile data, then creates/logs in users with JWT tokens.
 * 
 * SDK 3.x OAuth Flow:
 * 1. Mobile gets authorizationCode from Truecaller SDK
 * 2. Backend exchanges code for access_token via Truecaller API  
 * 3. Backend uses access_token to get user profile
 * 4. Backend creates/finds user, issues JWT + refresh token
 */

import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { storage } from '../storage';
import { recordEmployeeCreated } from '../services/employee-profile.service';
import { admin } from '../lib/firebase';
import { TokenService } from '../services/token.service';
import { NotificationService } from '../services/notification.service';
import logger from '../lib/logger';
import { logPhone } from '../lib/log-mask';
import { getPendingOnboardingSteps } from '../lib/onboarding';
import crypto from 'crypto';
import { db } from '../db';
import { type User } from '@shared/schema';
import { sql } from 'drizzle-orm';
import { FtthService } from '../services/ftth.service';

/** Minimum gap between OTP requests for the same phone. */
const OTP_REQUEST_COOLDOWN_MS = 60 * 1000;

/**
 * Daily cap on email sign-in codes, per phone number (the account), over the
 * last 24 hours: at most this many codes sent and this many wrong guesses.
 * Past either, email sign-in for that number pauses until the oldest of them
 * is a day old, and the account's owner is told by email (once a day).
 *
 * The cooldown and the 5-tries-per-code limit already slow one burst down;
 * this stops a patient guesser working through codes all day.
 */
const EMAIL_CODES_PER_DAY = Number(process.env.EMAIL_CODES_PER_DAY ?? 10);
const EMAIL_CODE_WRONG_PER_DAY = Number(process.env.EMAIL_CODE_WRONG_PER_DAY ?? 30);
const EMAIL_CODES_PAUSED = {
  success: false,
  code: 'EMAIL_CODES_PAUSED',
  message: 'Too many sign-in codes for this number today, so email sign-in is paused for up to 24 hours. Sign in with your phone number instead, or try again tomorrow.',
};

/**
 * Codes sent and wrong guesses for this number in the last 24 hours. Compared
 * in the database's own clock (LOCALTIMESTAMP), the same clock created_at was
 * written with, so the window is right whatever time zone the server runs in.
 */
async function emailCodeDayUsage(phone: string): Promise<{ sent: number; wrong: number }> {
  const r: any = await db.execute(sql`
    SELECT count(*)::int AS sent, COALESCE(sum(attempts), 0)::int AS wrong
      FROM otp_verifications
     WHERE phone = ${phone} AND purpose = 'fallback_login'
       AND created_at > LOCALTIMESTAMP - interval '24 hours'`);
  const row = r.rows?.[0] ?? r[0] ?? {};
  return { sent: Number(row.sent ?? 0), wrong: Number(row.wrong ?? 0) };
}

const overDailyCap = (u: { sent: number; wrong: number }, forRequest: boolean) =>
  u.wrong >= EMAIL_CODE_WRONG_PER_DAY || (forRequest && u.sent >= EMAIL_CODES_PER_DAY);

// One warning a day per number (per server), so the owner isn't flooded.
const capAlertSent = new Map<string, number>();

/** Tell the account's owner someone has been trying to sign in by email. */
async function alertEmailCodeAbuse(user: { id: number; email: string | null } | undefined | null, phone: string) {
  if (!user?.email) return;
  const last = capAlertSent.get(phone) ?? 0;
  if (Date.now() - last < 24 * 3_600_000) return;
  capAlertSent.set(phone, Date.now());
  if (capAlertSent.size > 10_000) capAlertSent.clear();
  logger.warn('[FALLBACK_OTP] Daily email-code cap reached', { userId: user.id });
  const html = `
    <div style="font-family: sans-serif; padding: 20px; line-height: 1.5;">
      <h2>Someone tried to sign in to your UniteFix account</h2>
      <p>Many sign-in codes were requested, or wrong codes entered, for your account today. To keep it safe, signing in with an email code is paused for up to 24 hours.</p>
      <p><b>If this was you</b>, sign in with your phone number instead, or wait until tomorrow.</p>
      <p><b>If it wasn't you</b>, your account is still safe — they would need the code sent to this inbox. Never share a code with anyone, including people who say they are from UniteFix. If you're worried, reply to this email or contact UniteFix support.</p>
    </div>`;
  try { await NotificationService.sendEmail(user.email, 'Someone tried to sign in to your UniteFix account', html); }
  catch (e: any) { logger.warn(`[FALLBACK_OTP] cap alert email failed: ${e?.message}`); }
}

/**
 * A phone number can be registered again after its previous account was deleted.
 * The delete flow soft-deletes the user (sets users.deletedAt) and marks the
 * employee row 'suspended'. getUserByPhone does not filter soft-deleted rows, so
 * without this a re-signup resurrects that same row: the returning serviceman is
 * shown "Account Suspended" and every partner API call 403s, because the old
 * suspension is still attached to the record.
 *
 * On an explicit signup we treat a *deleted* account as a fresh start — clear the
 * soft-delete and reset the employee back to 'pending' so they go through
 * verification again. A *suspended-but-not-deleted* account (deletedAt is null,
 * i.e. an admin actively banned a live partner) is left untouched, so a ban
 * cannot be shed simply by re-registering.
 *
 * Returns the up-to-date user row so callers respond with the reactivated state.
 */
async function reactivateDeletedAccountOnSignup(user: User, mode: string): Promise<User> {
    if (mode !== 'signup' || !user?.deletedAt) return user;

    logger.info(
        `[AUTH] Re-signup of a deleted account (userId=${user.id}, role=${user.role}) — resetting to a fresh pending state.`
    );

    // Customers are usable immediately; servicemen await admin verification.
    const updatedUser = await storage.updateUser(user.id, {
        deletedAt: null as any,
        isActive: user.role !== 'serviceman',
    });

    if (user.role === 'serviceman') {
        await storage.updateEmployee(user.id, {
            documentVerificationStatus: 'pending' as any,
            isActive: false,
            isOnline: false,
        });
    }

    return updatedUser ?? user;
}

/**
 * The caller has just PROVED they hold this account's phone number (Truecaller,
 * a Truecaller drop call, or a Firebase SMS code).
 *
 * An account whose number was never proven — created by the email-code
 * fallback, by the old password signup, or by staff — may have been set up by
 * someone else who only typed this number. Whoever proves the number owns the
 * account from here on, so anything the earlier holder could still sign in
 * with is cut off:
 *   - every existing session ends
 *   - the email on file stops being a way in (it stays on the profile, marked
 *     unverified; the fallback routes below refuse an unverified email on a
 *     proven number)
 *   - any password is removed (the app has no password sign-in)
 *
 * A no-op for an account whose number is already proven.
 */
async function claimAccountForProvenPhone(user: User, via: string): Promise<User> {
    if (user.phoneVerified) return user;

    await TokenService.revokeUserTokens(user.id, 'replaced');
    const updated = await storage.updateUser(user.id, {
        phoneVerified: true,
        emailVerified: false,
        password: null as any,
    });
    logger.warn('[AUTH] Phone proven on an account that had never verified it — earlier sessions, email sign-in and password ended', {
        userId: user.id, via,
    });
    return updated ?? user;
}

/**
 * May this account be signed into with a code sent to its email?
 *
 * Only while the email is the account's sole proof of identity (the number was
 * never proven), or when the email was confirmed after the number was. On a
 * proven number with an unconfirmed email, the email could have been typed by
 * anyone — the owner signs in with the number instead.
 */
function emailSignInAllowed(user: User): boolean {
    return !!user.email && (!user.phoneVerified || !!user.emailVerified);
}

const USE_PHONE_SIGN_IN = {
    success: false,
    code: 'PHONE_SIGNIN_REQUIRED',
    message: 'This number already has a UniteFix account. Sign in from the UniteFix app with Truecaller or an SMS code.',
} as const;

const router = Router();

const TRUECALLER_CLIENT_ID = process.env.TRUECALLER_CLIENT_ID || '';
const TRUECALLER_TOKEN_URL = 'https://oauth-account-noneu.truecaller.com/v1/token';
const TRUECALLER_USERINFO_URL = 'https://oauth-account-noneu.truecaller.com/v1/userinfo';

// ── Validation Schemas ────────────────────────────────────────────────

/**
 * Signup and login are distinct intents even though they share a verification
 * step. `mode` lets the server refuse to silently create an account when the
 * user believed they were logging in. Defaults to 'signup' so older clients
 * keep their previous find-or-create behaviour.
 */
const authModeSchema = z.enum(['login', 'signup']).optional().default('signup');

const truecallerVerifySchema = z.object({
  authorizationCode: z.string().min(1, 'Authorization code is required'),
  codeVerifier: z.string().min(1, 'Code verifier is required'),
  role: z.enum(['user', 'serviceman']),
  mode: authModeSchema,
});

const phoneLoginSchema = z.object({
  phone: z.string().regex(/^(\+91)?[6-9]\d{9}$/, 'Valid Indian mobile number required'),
  role: z.enum(['user', 'serviceman']),
});

const fallbackRequestSchema = z.object({
  phone: z.string().regex(/^(\+91)?[6-9]\d{9}$/, 'Valid Indian mobile number required'),
  email: z.string().email('Valid email is required').optional(),
  role: z.enum(['user', 'serviceman']),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
});

const fallbackVerifySchema = z.object({
  phone: z.string().regex(/^(\+91)?[6-9]\d{9}$/, 'Valid Indian mobile number required'),
  email: z.string().email('Valid email is required').optional(),
  code: z.string().min(6, 'Code must be 6 digits'),
  role: z.enum(['user', 'serviceman']),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  mode: authModeSchema,
});

// ── Indian Phone Validation Helper ────────────────────────────────────

function normalizeIndianPhone(phone: string): string {
  const cleaned = phone.replace(/[\s\-()]/g, '');
  if (cleaned.startsWith('+91')) return cleaned;
  if (cleaned.startsWith('91') && cleaned.length === 12) return '+' + cleaned;
  if (cleaned.length === 10 && /^[6-9]/.test(cleaned)) return '+91' + cleaned;
  return cleaned;
}

// Masked so the OTP response can say where the code went without letting an
// unauthenticated caller enumerate a phone number's full account email.
function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain || !local) return email;
  const visible = local.length <= 2
    ? local[0]
    : `${local[0]}${'•'.repeat(Math.min(local.length - 2, 6))}${local[local.length - 1]}`;
  return `${visible}@${domain}`;
}

// ── Route: Check Phone (Fallback UX Streamlining) ─────────────────────

router.post('/check-phone', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phone } = req.body;
    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone number is required' });
    }
    const normalizedPhone = normalizeIndianPhone(phone);
    const user = await storage.getUserByPhone(normalizedPhone);

    // Whether the number is registered, and nothing else.
    //
    // This needs no login, and it used to answer with the account's full email
    // and name — so anyone could turn a phone number into a person's name and
    // email address, one request each. The app only ever read `exists` (to
    // avoid spending an SMS on a number with no account).
    res.json({ success: true, exists: !!user });
  } catch (error) {
    next(error);
  }
});

// ── Route: Truecaller OAuth Verify ────────────────────────────────────

router.post('/truecaller/verify', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { authorizationCode, codeVerifier, role, mode } = truecallerVerifySchema.parse(req.body);

    if (!TRUECALLER_CLIENT_ID) {
      logger.error('[TC_AUTH] TRUECALLER_CLIENT_ID not configured');
      return res.status(503).json({ success: false, message: 'Truecaller authentication not configured' });
    }

    // Step 1: Exchange authorization code for access token
    logger.info('[TC_AUTH] Exchanging authorization code for token');

    const tokenResponse = await fetch(TRUECALLER_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: TRUECALLER_CLIENT_ID,
        code: authorizationCode,
        code_verifier: codeVerifier,
      }),
    });

    if (!tokenResponse.ok) {
      const errorText = await tokenResponse.text();
      logger.error('[TC_AUTH] Token exchange failed', { status: tokenResponse.status, body: errorText });
      
      // Mapped from PDF Page 38
      const errorMap: Record<number, string> = {
        400: 'Invalid request parameters.',
        403: 'Invalid or expired authorization code/verifier.',
        429: 'Too many requests. Please try again later.',
        500: 'Truecaller server error.',
        503: 'Truecaller service unavailable.',
      };
      
      return res.status(tokenResponse.status === 403 ? 401 : 400).json({ 
        success: false, 
        message: errorMap[tokenResponse.status] || 'Truecaller verification failed.' 
      });
    }

    const tokenData = await tokenResponse.json() as { access_token: string; token_type: string };

    // Step 2: Get user profile using access token
    const profileResponse = await fetch(TRUECALLER_USERINFO_URL, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${tokenData.access_token}` },
    });

    if (!profileResponse.ok) {
      const errorText = await profileResponse.text();
      logger.error('[TC_AUTH] Profile fetch failed', { status: profileResponse.status, body: errorText });
      
      if (profileResponse.status === 401) {
        return res.status(401).json({ success: false, message: 'Truecaller session expired. Please login again.' });
      }
      return res.status(401).json({ success: false, message: 'Could not retrieve profile from Truecaller' });
    }

    const profile = await profileResponse.json() as {
      sub: string;          // Truecaller user ID
      phone_number: string; // E.164 format
      phone_number_country_code: string;
      given_name?: string;
      family_name?: string;
      email?: string;
    };

    // Step 3: Validate the phone number
    const phone = normalizeIndianPhone(profile.phone_number);
    if (!phone || !/^\+91[6-9]\d{9}$/.test(phone)) {
      logger.warn('[TC_AUTH] Invalid phone from Truecaller', { phone: logPhone(profile.phone_number) });
      return res.status(400).json({ success: false, message: 'Invalid phone number received from Truecaller' });
    }

    const truecallerId = profile.sub;
    const fullName = [profile.given_name, profile.family_name].filter(Boolean).join(' ') || 'User';
    const email = profile.email || null;

    logger.info('[TC_AUTH] Profile received', { phone: logPhone(phone) });

    // Step 4: Find or create user
    let user = await storage.getUserByPhone(phone);
    let isNewUser = false;

    // Explicit login must not create an account behind the user's back.
    if (!user && mode === 'login') {
      logger.info(`[TC_AUTH] Login attempted for unregistered phone ${logPhone(phone)}`);
      return res.status(404).json({
        success: false,
        code: 'ACCOUNT_NOT_FOUND',
        message: 'No UniteFix account found for this number. Please sign up first.',
      });
    }

    if (!user) {
      // New user — create account
      isNewUser = true;
      const userRole = role === 'serviceman' ? 'serviceman' : 'user';

      user = await storage.createUser({
        phone,
        email,
        password: null as any, // TC users don't need password
        username: fullName,
        role: userRole as any,
        truecallerId,
        phoneVerified: true,
        emailVerified: !!email,
        isVerified: true,
        isActive: userRole === 'user', // Employees need admin approval
      });

      // Create role-specific profile
      if (userRole === 'serviceman') {
        const newExpert = await storage.createEmployee({
          userId: user.id,
          fullName,
          // PHASE 1: partnerId, walletBalance, isOnline etc. are now on employees table
          partnerType: 'Individual',
          services: [],
          isActive: false, // Admin must verify
          isOnline: false,
        });
        await recordEmployeeCreated(newExpert.id, 'app_signup', { method: 'Truecaller' });
        logger.info(`[TC_AUTH] New employee created: ${logPhone(phone)} (ID: ${user.id})`);
      } else {
        await storage.createCustomer({
          userId: user.id,
          fullName,
        });
        logger.info(`[TC_AUTH] New customer created: ${logPhone(phone)} (ID: ${user.id})`);
      }
    } else {
      // Truecaller has just proved this number: an account that never had
      // its number proven now belongs to this caller alone.
      user = await claimAccountForProvenPhone(user, 'truecaller');
      // Existing user — update Truecaller ID if not set
      if (!user.truecallerId) {
        await storage.updateUser(user.id, {
          truecallerId,
          phoneVerified: true,
          ...(email && !user.email ? { email } : {}),
        });
      }
      // A signup on a previously-deleted account is a fresh start, not a login.
      user = await reactivateDeletedAccountOnSignup(user, mode);
      logger.info(`[TC_AUTH] Existing user login: ${logPhone(phone)} (ID: ${user.id})`);
    }

    // Step 5: Generate token pair
    const tokens = await TokenService.generateTokenPair({ userId: user.id, role: user.role }, undefined, { req });

    // Auto-link any pre-seeded FTTH broadband connections for this phone
    void FtthService.autoLinkCustomerConnections(user.id, user.phone);

    // Step 6: Get role-specific profile data
    let profileData = null;
    let employeeRecord = null;
    if (user.role === 'serviceman') {
      employeeRecord = await storage.getEmployeeByUserId(user.id);
      profileData = { employee: employeeRecord };
    } else {
      const customer = await storage.getCustomerByUserId(user.id);
      profileData = { customer };
    }

    const pendingOnboarding = getPendingOnboardingSteps(user, employeeRecord);

    res.json({
      success: true,
      message: isNewUser ? 'Account created successfully' : 'Login successful',
      isNewUser,
      // Set when the caller asked to sign up but the number already had an
      // account — the client greets them instead of claiming a new signup.
      alreadyRegistered: !isNewUser && mode === 'signup',
      onboardingCompleted: pendingOnboarding.length === 0,
      pendingOnboardingSteps: pendingOnboarding,
      user: { ...user, password: undefined },
      profile: profileData,
      ...tokens,
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: error.issues.map(e => ({ field: e.path.join('.'), message: e.message })),
      });
    }
    logger.error('[TC_AUTH] Unexpected error', { error: error.message });
    next(error);
  }
});

// REMOVED: POST /api/auth/email/verify-request. It read req.user, but nothing on this
// router authenticates, so it could only ever answer 401 — and no screen calls it. The
// way to change an email is PATCH /api/client/profile (client-features.routes.ts), which
// keeps a new address unconfirmed and refuses the change on an account whose phone number
// was never proven.

// ── Route: Email Verification Confirm — TEMPORARILY DISABLED ──────────
// TODO: Uncomment when email OTP verification is re-enabled
/*
router.post('/email/confirm', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user;
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const { email, code } = req.body;
    if (!email || !code) {
      return res.status(400).json({ success: false, message: 'Email and verification code are required' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const isValid = await storage.verifyOtp(undefined, normalizedEmail, code, 'email_verify');

    if (!isValid) {
      return res.status(400).json({ success: false, message: 'Invalid or expired verification code' });
    }

    // Mark email as verified
    await storage.updateUser(user.userId, {
      email: normalizedEmail,
      emailVerified: true,
    });

    logger.info(`[EMAIL_VERIFY] Email verified: ${normalizedEmail} for user ${user.userId}`);
    res.json({ success: true, message: 'Email verified successfully' });
  } catch (error) {
    next(error);
  }
});
*/

// ── Route: Fallback Authentication (Non-Truecaller Users) ─────────────

router.post('/fallback/request-otp', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phone, email, role, firstName, lastName } = fallbackRequestSchema.parse(req.body);
    const normalizedPhone = normalizeIndianPhone(phone);

    let user = await storage.getUserByPhone(normalizedPhone);
    let targetEmail = '';

    if (user) {
      // An existing account is only ever sent a code at the email ALREADY on
      // it. This used to save whatever email the caller typed onto an account
      // that had none, and send the code there — so anyone who knew a phone
      // number could attach their own inbox to that account and sign in as its
      // owner. No login is needed to reach this route, so nothing the caller
      // sends here may change an existing account.
      if (!emailSignInAllowed(user)) {
        logger.warn('[FALLBACK_OTP] Email code refused for an existing account', {
          userId: user.id, hasEmail: !!user.email, phoneVerified: !!user.phoneVerified, emailVerified: !!user.emailVerified,
        });
        return res.status(409).json(USE_PHONE_SIGN_IN);
      }
      targetEmail = user.email!;
    } else {
      if (!email) {
        return res.status(400).json({ success: false, message: 'Email is required for new users.' });
      }
      targetEmail = email.trim().toLowerCase();
      const existingEmail = await storage.getUserByEmail(targetEmail);
      if (existingEmail) {
        return res.status(400).json({ success: false, message: 'Email is already registered with another phone number.' });
      }
    }

    // Daily cap (codes sent, wrong guesses) for this number.
    const usage = await emailCodeDayUsage(normalizedPhone);
    if (overDailyCap(usage, true)) {
      await alertEmailCodeAbuse(user, normalizedPhone);
      return res.status(429).json(EMAIL_CODES_PAUSED);
    }

    // Cooldown between OTP requests.
    //
    // verifyOtp caps attempts at 5 PER OTP RECORD and always matches the newest
    // one, so unlimited re-requests reset the lockout — five guesses, ask again,
    // five more. It also let anyone spam a registered user's inbox and burn SMTP
    // quota. A minimum gap makes both impractical without hurting a real user
    // who simply did not receive the first mail.
    //
    // Measured in the database's own clock: created_at is written by its
    // default (now() in the database's time zone), so comparing it with the
    // server's clock was off by the zone difference — on an India-time
    // database every code looked "under a minute old" for 5½ hours.
    const recentRes: any = await db.execute(sql`
        SELECT EXTRACT(EPOCH FROM (LOCALTIMESTAMP - created_at)) * 1000 AS age_ms
          FROM otp_verifications
         WHERE phone = ${normalizedPhone} AND purpose = 'fallback_login'
           AND created_at > LOCALTIMESTAMP - make_interval(secs => ${OTP_REQUEST_COOLDOWN_MS / 1000})
         ORDER BY created_at DESC LIMIT 1`);
    const recentOtp = recentRes.rows?.[0] ?? recentRes[0];

    if (recentOtp) {
        const waitSeconds = Math.max(1, Math.ceil((OTP_REQUEST_COOLDOWN_MS - Number(recentOtp.age_ms)) / 1000));
        return res.status(429).json({
            success: false,
            message: `Please wait ${waitSeconds} second${waitSeconds === 1 ? '' : 's'} before requesting another code.`,
            retryAfterSeconds: waitSeconds,
        });
    }

    // Generate 6-digit OTP
    const otp = crypto.randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    // Save OTP
    await storage.createOtpVerification({
      phone: normalizedPhone,
      email: targetEmail,
      otp,
      purpose: 'fallback_login',
      expiresAt
    });

    const emailHtml = `
      <div style="font-family: sans-serif; padding: 20px;">
        <h2>UniteFix Authentication</h2>
        <p>Your verification code is: <span style="font-size: 24px; font-weight: bold; color: #0095FF;">${otp}</span></p>
        <p>This code will expire in 10 minutes.</p>
      </div>
    `;

    try {
      await NotificationService.sendEmail(targetEmail, 'UniteFix Verification Code', emailHtml);
      logger.info(`[FALLBACK_OTP] OTP sent to ${targetEmail} for phone ${normalizedPhone}`);
    } catch (err: any) {
      logger.error('[EMAIL_FAILED]', { error: err?.message || String(err) });
      return res.status(500).json({ success: false, message: 'Failed to send OTP email. Please check your email address or SMTP configuration.' });
    }

    // When the phone already has an account, the code goes to that account's
    // stored email, which may not be the address the caller just typed (the
    // public website form, for one). Tell the client where to look — masked,
    // so this stays safe to expose pre-auth.
    const typedEmail = email?.trim().toLowerCase();
    const sentToRegisteredEmail = !!user?.email && targetEmail.toLowerCase() !== typedEmail;

    res.json({
      success: true,
      message: 'OTP sent to your email successfully.',
      maskedEmail: maskEmail(targetEmail),
      sentToRegisteredEmail,
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ success: false, message: error.issues[0].message });
    }
    next(error);
  }
});


router.post('/fallback/verify-otp', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phone, email, code, role, firstName, lastName, mode } = fallbackVerifySchema.parse(req.body);
    const normalizedPhone = normalizeIndianPhone(phone);

    // Look up user to find registered email if email wasn't provided (for existing users)
    let user = await storage.getUserByPhone(normalizedPhone);

    // Explicit login must not create an account behind the user's back.
    if (!user && mode === 'login') {
      return res.status(404).json({
        success: false,
        code: 'ACCOUNT_NOT_FOUND',
        message: 'No UniteFix account found for this number. Please sign up first.',
      });
    }
    let targetEmail = '';

    // Same rule as request-otp, checked again here: a code requested earlier
    // must not sign anyone in once the number has been proven by its owner, and
    // a caller-typed email is never accepted for an account that already exists.
    if (user && !emailSignInAllowed(user)) {
      return res.status(409).json(USE_PHONE_SIGN_IN);
    }

    if (user && user.email) {
      targetEmail = user.email;
    } else if (email) {
      targetEmail = email.trim().toLowerCase();
    } else {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }

    // Past the day's wrong guesses even the right code is refused: a guesser
    // must not be able to keep going until they land on it.
    const usage = await emailCodeDayUsage(normalizedPhone);
    if (overDailyCap(usage, false)) {
      await alertEmailCodeAbuse(user, normalizedPhone);
      return res.status(429).json(EMAIL_CODES_PAUSED);
    }

    const isValid = await storage.verifyOtp(normalizedPhone, targetEmail, code, 'fallback_login');
    if (!isValid) {
      if (usage.wrong + 1 >= EMAIL_CODE_WRONG_PER_DAY) await alertEmailCodeAbuse(user, normalizedPhone);
      return res.status(400).json({ success: false, message: 'Invalid or expired OTP' });
    }

    // OTP is valid, proceed to login/signup
    let isNewUser = false;

    if (!user) {
      // Also check email to prevent duplicate accounts if phone changed
      const existingEmail = await storage.getUserByEmail(targetEmail);
      if (existingEmail) {
        return res.status(400).json({ success: false, message: 'Email is already registered with another phone number.' });
      }

      isNewUser = true;
      const userRole = role === 'serviceman' ? 'serviceman' : 'user';
      const fullName = [firstName, lastName].filter(Boolean).join(' ').trim() || 'User';

      user = await storage.createUser({
        phone: normalizedPhone,
        email: targetEmail,
        password: null as any,
        username: fullName,
        role: userRole as any,
        phoneVerified: false, // Phone isn't strictly verified via SMS, but we trust it via Email
        emailVerified: true,
        isVerified: true,
        isActive: userRole === 'user',
      });

      if (userRole === 'serviceman') {
        const newExpert = await storage.createEmployee({
          userId: user.id,
          fullName,
          partnerType: 'Individual',
          services: [],
          isActive: false,
          isOnline: false,
        });
        await recordEmployeeCreated(newExpert.id, 'app_signup', { method: 'SMS code (fallback)' });
      } else {
        await storage.createCustomer({ userId: user.id, fullName });
      }
    } else {
      // Existing user — ensure email is verified
      if (!user.emailVerified) {
        await storage.updateUser(user.id, { emailVerified: true });
      }
      // A signup on a previously-deleted account is a fresh start, not a login.
      user = await reactivateDeletedAccountOnSignup(user, mode);
    }

    const tokens = await TokenService.generateTokenPair({ userId: user.id, role: user.role }, undefined, { req });
    void FtthService.autoLinkCustomerConnections(user.id, user.phone);
    let profileData = null;
    let employeeRecord = null;
    if (user.role === 'serviceman') {
      employeeRecord = await storage.getEmployeeByUserId(user.id);
      profileData = { employee: employeeRecord };
    } else {
      const customer = await storage.getCustomerByUserId(user.id);
      profileData = { customer };
    }

    const pendingOnboarding = getPendingOnboardingSteps(user, employeeRecord);

    res.json({
      success: true,
      message: isNewUser ? 'Account created successfully' : 'Login successful',
      isNewUser,
      alreadyRegistered: !isNewUser && mode === 'signup',
      onboardingCompleted: pendingOnboarding.length === 0,
      pendingOnboardingSteps: pendingOnboarding,
      user: { ...user, password: undefined },
      profile: profileData,
      ...tokens,
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ success: false, message: error.issues[0].message });
    }
    next(error);
  }
});

// ── Route: Drop Call Verification (Non-Truecaller Users) ─────────────

router.post('/truecaller/verify-dropcall', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { accessToken, role } = req.body;
    const mode = req.body.mode === 'login' ? 'login' : 'signup';
    if (!accessToken) return res.status(400).json({ success: false, message: 'Access Token required' });

    logger.info('[TC_DROP_CALL] Validating Drop Call Token');

    const response = await fetch(`https://sdk-otp-verification-noneu.truecaller.com/v1/otp/client/installation/phoneNumberDetail/${accessToken}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'clientId': TRUECALLER_CLIENT_ID || '4gniidv8yotvmqym7nwgcfven6mk36mqep70ikeq8qs',
      },
    });

    if (!response.ok) {
      const errText = await response.text();
      logger.error('[TC_DROP_CALL] Validation failed', { status: response.status, errText });
      return res.status(401).json({ success: false, message: 'Drop Call Verification Failed' });
    }

    const tcProfile = await response.json() as any;
    // Expected tcProfile: { phoneNumber: string, ... }
    if (!tcProfile.phoneNumber) {
      return res.status(400).json({ success: false, message: 'No phone number returned from Truecaller' });
    }

    const phone = normalizeIndianPhone(tcProfile.phoneNumber);
    let user = await storage.getUserByPhone(phone);
    let isNewUser = false;

    if (!user) {
      isNewUser = true;
      const userRole = role === 'serviceman' ? 'serviceman' : 'user';
      const fullName = 'User';

      user = await storage.createUser({
        phone,
        email: null,
        password: null as any,
        username: fullName,
        role: userRole as any,
        truecallerId: null, // Since it's drop call, we might not have a global Truecaller ID
        phoneVerified: true,
        emailVerified: false,
        isVerified: true,
        isActive: userRole === 'user',
      });

      if (userRole === 'serviceman') {
        const newExpert = await storage.createEmployee({
          userId: user.id,
          fullName,
          partnerType: 'Individual',
          services: [],
          isActive: false,
          isOnline: false,
        });
        await recordEmployeeCreated(newExpert.id, 'app_signup', { method: 'Truecaller drop call' });
      } else {
        await storage.createCustomer({ userId: user.id, fullName });
      }
    } else {
      // The drop call has just proved this number (see claimAccountForProvenPhone).
      user = await claimAccountForProvenPhone(user, 'truecaller_dropcall');
      // A signup on a previously-deleted account is a fresh start, not a login.
      user = await reactivateDeletedAccountOnSignup(user, mode);
    }

    const tokens = await TokenService.generateTokenPair({ userId: user.id, role: user.role }, undefined, { req });
    void FtthService.autoLinkCustomerConnections(user.id, user.phone);

    let profileData = null;
    let employeeRecord: any = null;
    if (user.role === 'serviceman') {
      employeeRecord = await storage.getEmployeeByUserId(user.id);
      profileData = { employee: employeeRecord };
    } else {
      const customer = await storage.getCustomerByUserId(user.id);
      profileData = { customer };
    }

    // MUST be returned, as the /truecaller/verify and /fallback/verify-otp paths
    // already do. Without it the client falls back to `?? true`, treats
    // onboarding as finished, and RootNavigator never renders the onboarding
    // stack — so an expert signing up this way was dropped straight into the
    // pending-approval screen, never asked for a location or a single trade.
    const pendingOnboarding = getPendingOnboardingSteps(user, employeeRecord);

    res.json({
      success: true,
      message: isNewUser ? 'Account created successfully' : 'Login successful',
      isNewUser,
      onboardingCompleted: pendingOnboarding.length === 0,
      pendingOnboardingSteps: pendingOnboarding,
      user: { ...user, password: undefined },
      profile: profileData,
      ...tokens,
    });
  } catch (error) {
    logger.error('[TC_DROP_CALL] Error', { error });
    next(error);
  }
});

/**
 * ──────────────────────────────────────────────────────────────────
 * FIREBASE FALLBACK LOGIN (For Non-Truecaller Users)
 * Route: POST /api/auth/fallback/firebase-verify
 * ──────────────────────────────────────────────────────────────────
 */
const firebaseVerifySchema = z.object({
  idToken: z.string(),
  phone: z.string().min(10).max(15),
  role: z.enum(['user', 'serviceman']),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  email: z.string().optional(),
  mode: authModeSchema,
});

router.post('/fallback/firebase-verify', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = firebaseVerifySchema.parse(req.body);
    const role = data.role;
    const mode = data.mode;
    
    // 1. Verify ID Token with Firebase
    let decodedToken;
    try {
      decodedToken = await admin.auth().verifyIdToken(data.idToken);
    } catch (err: any) {
      logger.error('[FIREBASE_AUTH] Invalid ID token', { error: err.message });
      return res.status(401).json({ success: false, message: 'Invalid or expired authentication token.' });
    }
    
    // 2. The account is chosen by the number FIREBASE verified, never by the
    //    number in the request body.
    //
    //    A mismatch here used to be logged and ignored, and the lookup below
    //    used the body's number — so one valid token (for the caller's own
    //    phone) signed the caller in as ANY number they cared to send. A token
    //    with no phone at all (another Firebase sign-in method) got the same
    //    treatment. Both are refused now.
    const tokenPhone = decodedToken.phone_number ? normalizeIndianPhone(decodedToken.phone_number) : '';
    if (!/^\+91[6-9]\d{9}$/.test(tokenPhone)) {
      logger.warn('[FIREBASE_AUTH] Token carries no verified Indian mobile number — refused', { hasPhone: !!decodedToken.phone_number });
      return res.status(401).json({ success: false, message: 'This sign-in was not verified with a mobile number. Please request a new code.' });
    }
    if (normalizeIndianPhone(data.phone) !== tokenPhone) {
      logger.warn('[FIREBASE_AUTH] Request phone does not match the verified phone — refused');
      return res.status(401).json({
        success: false,
        code: 'PHONE_MISMATCH',
        message: 'The number you entered is not the number that was verified. Please request a new code.',
      });
    }
    const phone = tokenPhone;

    const fullName = [data.firstName, data.lastName].filter(Boolean).join(' ');

    // 3. Find or Create User
    let user = await storage.getUserByPhone(phone);
    let isNewUser = false;

    // Explicit login must not create an account behind the user's back.
    if (!user && mode === 'login') {
      return res.status(404).json({
        success: false,
        code: 'ACCOUNT_NOT_FOUND',
        message: 'No UniteFix account found for this number. Please sign up first.',
      });
    }

    if (!user) {
      isNewUser = true;

      // Require Name and Email for new users
      if (!fullName || !data.email) {
          return res.json({ 
              success: true, 
              requiresProfile: true, 
              isNewUser: true,
              message: "Please provide your name and email to complete registration."
          });
      }

      if (data.email) {
        const existingEmailUser = await storage.getUserByEmail(data.email);
        if (existingEmailUser) {
          return res.status(400).json({ 
            success: false, 
            message: 'This email is already associated with another account.' 
          });
        }
      }

      const userRole = role === 'serviceman' ? 'serviceman' : 'user';

      user = await storage.createUser({
        phone,
        email: data.email || null,
        password: null as any,
        username: fullName,
        role: userRole as any,
        phoneVerified: true,
        emailVerified: false,
        isVerified: true,
        isActive: userRole === 'user',
      });

      if (userRole === 'serviceman') {
        const newExpert = await storage.createEmployee({
          userId: user.id,
          fullName,
          partnerType: 'Individual',
          services: [],
          isActive: false,
          isOnline: false,
        });
        await recordEmployeeCreated(newExpert.id, 'app_signup', { method: 'SMS code (Firebase)' });
        logger.info(`[FIREBASE_AUTH] New employee created: ${phone}`);
      } else {
        await storage.createCustomer({ userId: user.id, fullName });
        logger.info(`[FIREBASE_AUTH] New customer created: ${phone}`);
      }
    } else {
      // The SMS code has just proved this number (see claimAccountForProvenPhone).
      user = await claimAccountForProvenPhone(user, 'firebase_sms');
      // A signup on a previously-deleted account is a fresh start, not a login.
      user = await reactivateDeletedAccountOnSignup(user, mode);
      logger.info(`[FIREBASE_AUTH] Existing user login: ${phone}`);
    }

    // 4. Generate Tokens
    const tokens = await TokenService.generateTokenPair({ userId: user.id, role: user.role }, undefined, { req });
    void FtthService.autoLinkCustomerConnections(user.id, user.phone);

    // 5. Get Profile
    let profileData = null;
    let employeeRecord: any = null;
    if (user.role === 'serviceman') {
      employeeRecord = await storage.getEmployeeByUserId(user.id);
      profileData = { employee: employeeRecord };
    } else {
      const customer = await storage.getCustomerByUserId(user.id);
      profileData = { customer };
    }

    // MUST be returned, as the /truecaller/verify and /fallback/verify-otp paths
    // already do. Without it the client falls back to `?? true`, treats
    // onboarding as finished, and RootNavigator never renders the onboarding
    // stack — so an expert signing up this way was dropped straight into the
    // pending-approval screen, never asked for a location or a single trade.
    const pendingOnboarding = getPendingOnboardingSteps(user, employeeRecord);

    res.json({
      success: true,
      message: isNewUser ? 'Account created successfully' : 'Login successful',
      isNewUser,
      onboardingCompleted: pendingOnboarding.length === 0,
      pendingOnboardingSteps: pendingOnboarding,
      user: { ...user, password: undefined },
      profile: profileData,
      ...tokens,
    });
  } catch (error: any) {
    logger.error('[FIREBASE_AUTH] Error', { error: error.message });
    if (error instanceof z.ZodError) {
      return res.status(400).json({ success: false, message: 'Invalid request data', errors: error.issues });
    }
    next(error);
  }
});


export function registerTruecallerAuthRoutes(app: any) {
  app.use('/api/auth', router);
  logger.info('[ROUTES] Truecaller auth routes registered');
}
