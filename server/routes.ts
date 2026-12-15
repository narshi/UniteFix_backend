import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import {
  insertUserSchema,
  insertAdminUserSchema,
  insertServiceRequestSchema,
  insertProductOrderSchema,
  insertProductSchema,
  insertEmployeeSchema,
  insertServiceablePincodeSchema,
  insertDistrictSchema,
  otpVerifications,
  serviceRequests,
  services as servicesCatalog,
  paymentTransactions,
  users,
  employees,
  invoices as invoicesTable,
  serviceCategories,
  serviceCategoryTechnicianTypes,
  technicianTypes,
  adminRoles,
  partnerWallets,
  walletTransactionsV2,
  withdrawalRequests,
  ratings,
} from "@shared/schema";
import { z } from "zod";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { TokenService } from "./services/token.service";
import { SessionService, sessionGuard } from "./services/session.service";
import { registerAdminMfaRoutes } from "./routes/admin-mfa.routes";
import { configService } from "./services/config.service";
import logger from "./lib/logger";
import { recordAudit } from "./lib/audit";
import { appVersionGate, appVersionInfo } from "./lib/app-version";
import { syncEmployeeTechnicianTypes, getCategoryTechnicianTypes, setCategoryTechnicianTypes } from "./lib/expertise-matching";
import { parsePaginationParams, buildPaginatedResult, getOffset } from "./lib/pagination";
// PHASE 7: Import modular route registrations
import { registerAdminRoutes } from "./routes/admin.routes";
import { registerAdminManagementRoutes } from "./routes/admin-management.routes";
import { AdminOrderManager } from "./services/admin-order.manager";
import { registerManualBillRoutes } from "./routes/manual-bill.routes";
import { registerTechnicianTypeRoutes } from "./routes/technician-type.routes";
import { registerPaymentRoutes } from "./routes/payment.routes";
import { registerFtthRoutes } from "./routes/ftth.routes";
import { registerProductRoutes } from "./routes/product.routes";
// PHASE 0: OTP routes removed — auth OTP replaced by Truecaller SDK v3
// import { registerOtpRoutes } from "./routes/otp.routes";
import { registerClientFeatureRoutes } from "./routes/client-features.routes";
import { registerInventoryRoutes } from "./routes/inventory.routes";
// NOTE: use the shared `configService` singleton imported above. A second
// `new ConfigService()` here shadowed it and carried its own cache, so config
// updates applied through one instance were invisible to the other.

import { NotificationService } from "./services/notification.service";
import { BookingNotifications } from "./services/booking-notifications";
import { registerNotificationRoutes } from "./routes/notification.routes";
import { registerReturnRoutes } from "./routes/return.routes";
import { registerCatalogRoutes } from "./routes/catalog.routes";
import { registerTruecallerAuthRoutes } from "./routes/auth-truecaller.routes";
import { registerGeofenceRoutes } from "./routes/geofence.routes";
import { registerBillingRoutes } from "./routes/billing.routes";
import { registerPartRequestRoutes } from "./routes/part-requests.routes";
import { registerJobProgressRoutes } from "./routes/job-progress.routes";
import { registerEnquiryRoutes } from "./routes/enquiry.routes";
import { registerHomeCardRoutes } from "./routes/home-cards.routes";
import { registerTravelRoutes } from "./routes/travel.routes";
import { registerSafetyRoutes } from "./routes/safety.routes";
import { registerCallBookingRoutes } from "./routes/call-booking.routes";
import { registerIntegrationRoutes } from "./routes/integrations.routes";
import { registerHubEventsShowcaseRoutes } from "./routes/hub-events-showcase.routes";
import { registerCelebrationsRoutes } from "./routes/celebrations.routes";
import { registerPortfolioRoutes } from "./routes/portfolio.routes";
import { registerAccountDeletionRoutes } from "./routes/account-deletion.routes";
import { registerNewsRoutes } from "./routes/news.routes";
import { registerAdminSecurityRoutes } from "./routes/admin-security.routes";
import { registerWarrantyRoutes } from "./routes/warranty.routes";
import { registerBusinessPartnerRoutes } from "./routes/business-partner.routes";
import { registerPartnerHubRoutes } from "./routes/partner-hub.routes";
import { registerHubMoneyRoutes } from "./routes/hub-money.routes";
import { registerHubSalesRoutes } from "./routes/hub-sales.routes";
import { registerHubFieldRoutes } from "./routes/hub-field.routes";
import { registerHubConsultingRoutes } from "./routes/hub-consulting.routes";
import { registerHubEventsRoutes } from "./routes/hub-events.routes";
import { registerHubStoreRoutes } from "./routes/hub-store.routes";
import { registerStoreRoutes } from "./routes/store.routes";
import { registerPartnerEarningsRoutes } from "./routes/partner-earnings.routes";
import { registerPartnerPlatformRoutes } from "./routes/partner-platform.routes";
import { registerHubTravelRoutes } from "./routes/hub-travel.routes";
import { registerHubAlertsRoutes } from "./routes/hub-alerts.routes";
import { registerHubPayLinkRoutes } from "./routes/hub-pay-links.routes";
import { registerHubConsignmentRoutes } from "./routes/hub-consignment.routes";
import { PartnerFieldService, pinFrom } from "./services/partner-field.service";
import { registerSparePartsRoutes } from "./routes/spare-parts.routes";
import { registerPartsAccessRoutes } from "./routes/parts-access.routes";
import { registerB2bOrderRoutes } from "./routes/b2b-order.routes";
import { registerAdminVerificationRoutes } from "./routes/admin-verification.routes";
import { registerAdminWithdrawalRoutes } from "./routes/admin-withdrawals.routes";
import { registerAdminDbConsoleRoutes } from "./routes/admin-db-console.routes";
import { registerUploadRoutes } from "./routes/upload.routes";
import { registerPartnerProfileRoutes } from "./routes/partner-profile.routes";
import { authLimiter, adminAuthLimiter, identityLimiter, sessionLimiter, adminLimiter, partnerLimiter, mobileLimiter, publicLimiter, celebrationsBrowseLimiter } from "./middleware/rate-limit";
import { BillingEngine } from "./services/billing-engine";
import { PaymentTrackingService } from "./services/payment-tracking.service";
import { PaymentService } from "./services/payment.service";
import { InvoiceGenerator } from "./services/invoice-generator";
import { db } from "./db";
import { eq, inArray, desc, and, or, ilike, count, isNull, isNotNull, sql } from "drizzle-orm";
import {
  parseListParams,
  buildOrderBy,
  dateRangeConditions,
  combine,
  paginationMeta,
} from "./lib/list-query";


if (!process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET environment variable is required");
}
const JWT_SECRET: string = process.env.JWT_SECRET;
// PHASE 5: COMMISSION_RATE removed — billing now uses 15% UniteFix fee from config


// Geo-fencing: use shared utility
import { calculateHaversineDistance as calculateDistance } from "./lib/geo";

// Import canonical auth middleware (single source of truth)
import { authenticateToken, authenticateAdmin as _authenticateAdmin, authenticatePartner, authenticateAny, requireSuperAdmin, requireCapability, requireCompleteProfile } from "./middleware/auth.middleware";
import { adminCapabilityGuard } from "./middleware/capability-map";
import { clientErrorFor, badValueKind } from "./lib/client-errors";
import { readCookies, clearWebSession, SESSION_COOKIE } from "./lib/web-session";
import { piiOf, piiLast4, piiSet } from "./lib/pii-fields";
import { redactEmployee, capsOf } from "./lib/employee-privacy";
import { supportWhatsAppLink } from "./lib/business-identity";
/** True on Render. Guards the development-only payment bypass below. */
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// Extended Request type for backward compatibility
interface AuthenticatedRequest extends Request {
  user?: any;
}

// Global error handler middleware
function errorHandler(err: Error, req: Request, res: Response, next: NextFunction) {
  // The caller's to fix (a refused upload, malformed JSON, a body too large, a
  // value Postgres can't take such as letters for an id): 4xx with the reason.
  const clientErr = clientErrorFor(err);
  if (clientErr) {
    logger.warn('Request refused', { path: req.path, code: clientErr.code, kind: badValueKind(err) });
    return res.status(clientErr.status).json({ success: false, code: clientErr.code, message: clientErr.message });
  }

  logger.error('Route error', { message: err.message, name: err.name });

  if (err.name === 'ZodError') {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      errors: (err as any).issues
    });
  }

  if (err.message.includes('not found')) {
    return res.status(404).json({ success: false, message: err.message });
  }

  if (err.message.includes('unauthorized') || err.message.includes('Invalid')) {
    return res.status(401).json({ success: false, message: err.message });
  }

  if (err.message.includes('forbidden') || err.message.includes('too far')) {
    return res.status(403).json({ success: false, message: err.message });
  }

  res.status(500).json({ success: false, message: 'Internal server error' });
}

// Admin authentication wrapper — adds isAdmin flag for backward compat
function authenticateAdmin(req: Request, res: Response, next: NextFunction) {
  _authenticateAdmin(req, res, (err?: any) => {
    if (err) return next(err);
    // Add backward-compat user object with isAdmin flag
    const admin = (req as any).admin;
    if (admin) {
      (req as any).user = { ...admin, isAdmin: true };
    }
    next();
  });
}

// Serviceman authentication — delegates to authenticatePartner
function authenticateServiceman(req: Request, res: Response, next: NextFunction) {
  authenticatePartner(req, res, (err?: any) => {
    if (err) return next(err);
    // Backward compat: ensure req.user is set
    const partner = (req as any).partner;
    if (partner && !(req as any).user) {
      (req as any).user = { userId: partner.userId, role: partner.role };
    }
    next();
  });
}

// Helper to generate OTP
function generateOTP(): string {
  return crypto.randomInt(100000, 999999).toString();
}

// Helper to generate referral code
function generateReferralCode(): string {
  return `UF${Date.now().toString(36).toUpperCase()}`;
}

// Pagination helper
function paginate<T>(data: T[], page: number = 1, limit: number = 20): { data: T[]; pagination: { page: number; limit: number; total: number; pages: number } } {
  const total = data.length;
  const pages = Math.ceil(total / limit);
  const offset = (page - 1) * limit;
  return {
    data: data.slice(offset, offset + limit),
    pagination: { page, limit, total, pages }
  };
}

/** Passwords anyone could guess — the old seed default among them. */
const WEAK_ADMIN_PASSWORDS = ['admin123', 'admin', 'password', 'password123', '12345678', 'admin@123', 'unitefix', 'unitefix123'];

export async function registerRoutes(app: Express): Promise<Server> {

  // ==================== API VERSIONING REWRITE ====================
  // Rewrite /api/v1/... requests to /api/... globally before any route handlers execute.
  // This prevents versioning dead-ends for mobile clients.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.url.startsWith('/api/v1/')) {
      req.url = req.url.replace('/api/v1/', '/api/');
    } else if (req.url === '/api/v1') {
      req.url = '/api';
    }
    next();
  });

  // ==================== FORCED APP UPDATE ====================
  // App builds below the minimum set on Settings → App updates are refused
  // (HTTP 426) before any route runs. See server/lib/app-version.ts.
  app.use(appVersionGate());

  // ==================== RATE LIMITING ====================
  // MUST come before any route registration. Express matches middleware and
  // routes in registration order, so these previously sat at the bottom of this
  // function — after every auth route had already been mounted — and could never
  // fire. Brute-force protection on the Truecaller/OTP/reset paths was therefore
  // absent entirely, and unlimited OTP requests could reset the 5-attempt
  // lockout by simply asking for a fresh code.
  /**
   * Two tiers under /api/auth.
   *
   * Phone/OTP identity verification gets the generous `identityLimiter`; the
   * strict 5-per-15-minutes limit applied to everything here, and a single
   * signup legitimately spends several of those (check-phone, verify, a retry),
   * so users were locked out after two or three attempts. Because the limiter
   * keys on IP and mobile carriers NAT thousands of subscribers behind one
   * address, it also punished unrelated users rather than any attacker.
   *
   * Password login, signup-by-password and password reset keep the strict limit
   * — those are the endpoints where guessing actually gets you something.
   */
  const IDENTITY_PATHS = /^\/(check-phone|truecaller|fallback|email)/;

  /**
   * Session upkeep, NOT authentication. Access tokens live 15 minutes, so every
   * signed-in device hits /refresh about four times an hour. Under the strict
   * 5-per-15-minutes auth limit — keyed on IP, and carriers NAT thousands of
   * subscribers behind one — refreshes started returning 429, the app treated
   * that as a dead session and signed people out, and each logout cost a fresh
   * OTP. There is no credential to guess here: refresh presents a 64-byte random
   * token.
   */
  const SESSION_PATHS = /^\/(refresh|logout)/;

  app.use("/api/auth", (req, res, next) => {
    if (SESSION_PATHS.test(req.path)) return sessionLimiter(req, res, next);
    if (IDENTITY_PATHS.test(req.path)) return identityLimiter(req, res, next);
    return authLimiter(req, res, next);
  });
  // Staff / Partner Hub sign-in: only the steps that check a password or a code
  // count, and only when they fail (see RATE_LIMIT_CONFIG.adminAuth). Sign-out,
  // the two-step status and starting setup are not credential guesses.
  const ADMIN_CREDENTIAL_PATHS = /^\/(login|mfa\/(verify|setup\/confirm|step-up|disable|backup-codes))\/?$/;
  app.use("/api/admin/auth", (req, res, next) => (ADMIN_CREDENTIAL_PATHS.test(req.path) ? adminAuthLimiter(req, res, next) : next()));

  app.use("/api/admin", adminLimiter);
  app.use("/api/serviceman", partnerLimiter);
  app.use("/api/partner", partnerLimiter); // Wallet/Earnings APIs
  app.use("/api/business", partnerLimiter); // Partner onboarding
  // Job progress and billing (arrive, start with the customer's code, bill,
  // cash collected). These had no limit at all.
  app.use("/api/bookings", partnerLimiter);

  app.use("/api/client", mobileLimiter);
  app.use("/api/services", mobileLimiter); // Service creation
  app.use("/api/products", mobileLimiter); // Product listing
  app.use("/api/orders", mobileLimiter);   // Order placement
  app.use("/api/cart", mobileLimiter);     // Cart management
  app.use("/api/catalog", mobileLimiter);  // Product catalog
  app.use("/api/news", mobileLimiter);     // Newspapers in the app

  // Public/Default
  // Celebrations and events pages get a browsing allowance of their own: one
  // customer comparing dates (or a newspaper link shared in a busy WhatsApp
  // group) makes many small requests, and families on the
  // same mobile network share an IP. Submissions have their own limit per route.
  const CELEBRATIONS_PUBLIC = /^\/(halls|photographers|celebrations|events|news)\//;
  app.use("/api/public", (req, res, next) => (CELEBRATIONS_PUBLIC.test(req.path) ? celebrationsBrowseLimiter : publicLimiter)(req, res, next));

  // ==================== AUTHENTICATION ROUTES ====================

  // A token whose sign-in session was ended (signed out, ended by staff) is
  // refused here, before any route; a live one marks its session active.
  app.use("/api", sessionGuard);

  // Apply Admin Authentication Middleware (skipping login/register)
  // This must be registered BEFORE any admin routes
  app.use("/api/admin", (req, res, next) => {
    if (req.path.startsWith("/auth")) return next();
    authenticateAdmin(req, res, next);
  });

  // Capability enforcement, immediately after authentication. One map covers
  // every admin endpoint and DENIES anything unmapped, so a route added later
  // without an access rule fails loudly rather than being silently reachable by
  // every role. See server/middleware/capability-map.ts.
  app.use("/api/admin", adminCapabilityGuard);

  registerInventoryRoutes(app);
  
  // Register Truecaller Auth Routes (SDK 3.x)
  registerTruecallerAuthRoutes(app);

  // Register Partner Profile Routes
  registerPartnerProfileRoutes(app);

  /**
   * RETIRED: password accounts for the app.
   *
   *   POST /api/auth/signup/initiate, /signup/verify, /signup/complete
   *   POST /api/auth/signup
   *   POST /api/auth/login
   *   POST /api/auth/forgot-password, /verify-reset-otp, /reset-password
   *
   * A UniteFix account IS a phone number, and these let anyone claim one
   * without proving it: sign up with someone else's number and a password of
   * your own, and the account that number's owner later reached through
   * Truecaller was the one you already held the password to. The reset trio did
   * the same through an email address typed at signup. Passwords here needed
   * six characters.
   *
   * Nothing calls them. The app signs in by proving the number
   * (/api/auth/truecaller/verify, /truecaller/verify-dropcall,
   * /fallback/firebase-verify) and the website by email code
   * (/api/auth/fallback/request-otp, /verify-otp), which now hands the account
   * over the moment its number is proven. Staff sign in at
   * /api/admin/auth/login, which is separate and unchanged.
   */
  const retiredPasswordRoute = (_req: Request, res: Response) => {
    res.status(410).json({
      success: false,
      code: "PASSWORD_SIGNIN_RETIRED",
      message: "UniteFix no longer uses passwords. Sign in from the UniteFix app with your mobile number.",
    });
  };
  for (const path of [
    "/api/auth/signup/initiate", "/api/auth/signup/verify", "/api/auth/signup/complete", "/api/auth/signup",
    "/api/auth/login",
    "/api/auth/forgot-password", "/api/auth/verify-reset-otp", "/api/auth/reset-password",
  ]) {
    app.post(path, retiredPasswordRoute);
  }

  // Token Refresh — used by mobile app when access token expires
  app.post("/api/auth/refresh", async (req, res, next) => {
    try {
      const { refreshToken } = req.body;

      if (!refreshToken || typeof refreshToken !== 'string') {
        return res.status(400).json({ success: false, message: "Refresh token is required" });
      }

      const tokens = await TokenService.refreshTokens(refreshToken, req);
      if (!tokens) {
        return res.status(401).json({ success: false, message: "Invalid or expired refresh token. Please login again." });
      }

      res.json({
        success: true,
        message: "Tokens refreshed",
        ...tokens,
      });
    } catch (error) {
      next(error);
    }
  });

  // Logout — revoke all refresh tokens for user
  // authenticateAny, not authenticateToken: the latter is customer-only, so a
  // partner's logout 403'd. The mobile client swallowed that error and cleared
  // local state, leaving their refresh token valid server-side for 30 days —
  // a lost or resold device kept a resumable session.
  app.post("/api/auth/logout", authenticateAny, async (req: any, res, next) => {
    try {
      const userId = req.user?.userId;
      if (userId) {
        await TokenService.revokeUserTokens(userId);
      }
      res.json({ success: true, message: "Logged out successfully" });
    } catch (error) {
      next(error);
    }
  });

  // Admin Login — rate-limited: 5 attempts per 15 min
  // authLimiter already covers /api/admin/auth (app.use above); applying it here too counted every attempt twice.
  app.post("/api/admin/auth/login", async (req, res, next) => {
    try {
      const { username, password } = req.body;

      if (!username || typeof username !== 'string') {
        return res.status(400).json({ success: false, message: "Username is required" });
      }
      if (!password || typeof password !== 'string') {
        return res.status(400).json({ success: false, message: "Password is required" });
      }

      const admin = await storage.getAdminByUsername(username) ||
        await storage.getAdminByEmail(username);

      // An archived account must not be able to sign in. Checked alongside
      // isActive rather than after it, so an archived-but-still-active row (a
      // hand-edited one) is refused too.
      const { LoginGuard, spendPasswordCheckTime } = await import("./services/login-guard.service");
      const { clientIp } = await import("./lib/client-ip");
      if (!admin || !admin.isActive || (admin as any).deletedAt) {
        // As slow as a real check, so the answer doesn't reveal which usernames exist.
        await spendPasswordCheckTime(password);
        return res.status(401).json({ success: false, message: "Invalid admin credentials" });
      }

      // Lock-out: every 5th wrong password in a row pauses this login (15 min, doubling, max 24 h).
      const attempt = await LoginGuard.begin(admin.id);
      if (!attempt.ok) {
        const mins = LoginGuard.minutesLeft(attempt.lockedUntil);
        return res.status(429).json({
          success: false, code: "LOGIN_LOCKED", retryAfterMinutes: mins,
          message: `Too many wrong passwords. This login is paused for ${mins} minute${mins === 1 ? "" : "s"}. Ask your administrator if you need it sooner.`,
        });
      }

      const validPassword = await bcrypt.compare(password, admin.password);
      if (!validPassword) {
        await LoginGuard.failed({ id: admin.id, username: admin.username ?? null, role: admin.role ?? null }, attempt, clientIp(req));
        return res.status(401).json({ success: false, message: "Invalid admin credentials" });
      }

      await LoginGuard.succeeded(admin.id);
      // A well-known password (the old seed default and its cousins) gets a
      // prompt to change it straight after sign-in.
      const passwordIsWeak = WEAK_ADMIN_PASSWORDS.includes(password.toLowerCase());

      // Two-step login: the password alone doesn't sign in when it's on (or
      // required). The browser gets a 10-minute half sign-in token for the
      // code step; it is signed with another key, so nothing else accepts it.
      const { MfaService, isRequiredFor } = await import("./services/mfa.service");
      if ((admin as any).mfaEnabledAt) {
        return res.json({
          success: true, mfaRequired: true, mfaToken: MfaService.halfToken(admin.id, 'verify', passwordIsWeak),
          message: "Enter the 6-digit code from your authenticator app.",
        });
      }
      if (await isRequiredFor(admin.id)) {
        return res.json({
          success: true, mfaSetupRequired: true, mfaToken: MfaService.halfToken(admin.id, 'setup', passwordIsWeak),
          message: "Two-step login is now required for your account. Set it up to continue — it takes 2 minutes.",
        });
      }

      // kind: 'admin' marks a token minted from an admin_users row.
      // authenticateAdmin requires it: app tokens are signed with the same
      // secret and carry a users.id, which can equal an admin's id.
      const { finishWebSignIn } = await import("./routes/admin-mfa.routes");
      res.json(await finishWebSignIn(req, admin, { mfa: false, weak: passwordIsWeak }));
    } catch (error) {
      next(error);
    }
  });

  /**
   * POST /api/admin/me/password — change your own password. Needs the
   * current one; refuses well-known passwords.
   */
  app.post("/api/admin/me/password", async (req, res, next) => {
    try {
      const me = (req as any).admin as { userId: number; username: string } | undefined;
      if (!me) return res.status(401).json({ success: false, message: "Admin authentication required" });
      const current = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      const next_ = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      if (next_.length < 10 || next_.length > 128) return res.status(400).json({ success: false, message: "Use at least 10 characters." });
      if (WEAK_ADMIN_PASSWORDS.includes(next_.toLowerCase())) return res.status(400).json({ success: false, message: "That password is too well known. Choose another." });
      const record = await storage.getAdminById(me.userId);
      if (!record || !(await bcrypt.compare(current, record.password))) return res.status(400).json({ success: false, message: "Your current password is not right." });
      if (current === next_) return res.status(400).json({ success: false, message: "Choose a password different from the current one." });
      await storage.updateAdminUser(me.userId, { password: await bcrypt.hash(next_, 10) } as any);
      logger.warn(`[ACCESS] ${me.username} changed their own password`);
      res.json({ success: true, message: "Password changed." });
    } catch (error) {
      next(error);
    }
  });

  // Admin Registration — PROTECTED: requires super_admin JWT
  /**
   * GET /api/admin/me
   * The signed-in admin, with the role read from the database rather than the
   * token. The dashboard uses this to decide which menu items and destructive
   * actions to show — it must not trust the `adminUser` blob in localStorage,
   * which the user can edit freely.
   *
   * Deliberately NOT under /api/admin/auth/: that prefix is exempted from
   * authenticateAdmin (so login and register can be reached unauthenticated),
   * which would leave req.admin undefined here.
   */
  app.get("/api/admin/me", async (req, res, next) => {
    try {
      const admin = (req as any).admin as {
        userId: number; role: string; roleName?: string; username: string;
        capabilities?: Set<string>;
      } | undefined;
      if (!admin) {
        return res.status(401).json({ success: false, message: "Admin authentication required" });
      }

      const record = await storage.getAdminById(admin.userId);
      res.json({
        success: true,
        data: {
          id: admin.userId,
          username: admin.username,
          email: record?.email ?? null,
          role: admin.role,
          roleName: admin.roleName ?? admin.role,
          isSuperAdmin: admin.role === 'super_admin',
          // The dashboard hides menus and buttons from this list. It is a UX
          // affordance only — every one is enforced independently by the
          // capability guard on /api/admin.
          capabilities: Array.from(admin.capabilities ?? []),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // Website sign-out (staff, Partner Hub, operators): ends this sign-in's
  // session so the token stops working now, not in 8 hours. Not behind
  // authenticateAdmin, which refuses Partner Hub and operator tokens. Always
  // 200: signing out must never fail from the person's side.
  app.post("/api/admin/auth/logout", async (req, res) => {
    try {
      // The website's sign-in cookie goes in any case; its session ends below.
      const jarToken = readCookies(req)[SESSION_COOKIE];
      clearWebSession(res);
      const h = req.headers.authorization || (jarToken ? `Bearer ${jarToken}` : undefined);
      if (h?.startsWith("Bearer ")) {
        const d: any = jwt.verify(h.slice(7), JWT_SECRET);
        if (d?.kind === "admin" && Number.isInteger(d.sid)) {
          const { db } = await import("./db");
          const { authSessions } = await import("@shared/schema");
          const { and, eq } = await import("drizzle-orm");
          const [own] = await db.select({ id: authSessions.id }).from(authSessions)
            .where(and(eq(authSessions.id, d.sid), eq(authSessions.adminUserId, d.userId))).limit(1);
          if (own) await SessionService.end([own.id], "signed_out");
        }
      }
    } catch { /* expired or invalid token: nothing to end */ }
    res.json({ success: true, message: "Signed out" });
  });

  // 401 if no/invalid token, 403 if role !== 'super_admin'
  app.post("/api/admin/auth/register", authenticateAdmin, async (req, res, next) => {
    try {
      // Only super_admin may create new admin accounts
      const requestingAdmin = (req as any).admin as { userId: number; role: string; username: string } | undefined;
      if (!requestingAdmin) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }
      if (requestingAdmin.role !== "super_admin") {
        return res.status(403).json({
          success: false,
          message: "Forbidden: only super_admin accounts may create new administrators",
        });
      }

      const adminData = insertAdminUserSchema.parse(req.body);

      // Legacy endpoint, kept so anything still calling it keeps working. New
      // accounts go through POST /api/admin/admins, which handles roles of any
      // scope and creates an operator's company profile in the same transaction.
      //
      // Operator-scope roles are refused here because this endpoint cannot
      // create the ftth_operators row — the result would be a login that
      // authenticates and then reaches nothing.
      const [requestedRole] = await db.select().from(adminRoles)
        .where(eq(adminRoles.slug, adminData.role ?? 'admin')).limit(1);

      if (requestedRole?.scope === 'operator' || adminData.role === "operator") {
        return res.status(400).json({
          success: false,
          message: "Operator logins are created under Roles & Access, which also sets up their company profile.",
        });
      }

      const existingAdmin =
        (await storage.getAdminByEmail(adminData.email)) ||
        (await storage.getAdminByUsername(adminData.username));

      if (existingAdmin) {
        return res.status(400).json({ success: false, message: "Admin already exists" });
      }

      const hashedPassword = await bcrypt.hash(adminData.password, 10);

      const admin = await storage.createAdminUser({
        ...adminData,
        // roleId is the authority; `role` only mirrors its slug.
        roleId: requestedRole?.id ?? null,
        password: hashedPassword,
      } as any);

      logger.info(`[ADMIN_REG] New admin '${admin.username}' created by super_admin '${requestingAdmin.username}'`);

      res.status(201).json({
        success: true,
        message: "Admin created successfully",
        admin: { ...admin, password: undefined },
      });
    } catch (error) {
      next(error);
    }
  });


  // ==================== ADMIN DASHBOARD ROUTES ====================

  // Dashboard Statistics (Optimized SQL aggregations)
  app.get("/api/admin/stats", async (req, res, next) => {
    try {
      const stats = await storage.getAdminStats();
      res.json({ success: true, data: stats });
    } catch (error) {
      next(error);
    }
  });

  // Business overview: money by stream (UniteFix / partners / experts / GST),
  // live operations, and what is waiting on staff. ?range=7d|30d|90d|12m
  app.get("/api/admin/reports/overview", async (req, res, next) => {
    try {
      const { BusinessOverviewService } = await import("./services/business-overview.service");
      const range = (["7d", "30d", "90d", "12m"] as const).includes(req.query.range as any) ? (req.query.range as "7d" | "30d" | "90d" | "12m") : "30d";
      const [money, operations, attention] = await Promise.all([
        BusinessOverviewService.money(range), BusinessOverviewService.operations(range), BusinessOverviewService.attention(),
      ]);
      res.json({ success: true, data: { ...money, operations, attention } });
    } catch (error) {
      next(error);
    }
  });

  // Revenue chart data
  app.get("/api/admin/revenue/chart", async (req, res, next) => {
    try {
      const days = parseInt(req.query.days as string) || 30;
      const revenueData = await storage.getRevenueByPeriod(days);
      res.json({ success: true, data: revenueData });
    } catch (error) {
      next(error);
    }
  });

  // Get all CUSTOMER users (role='user' only — servicemen are in Partners section)
  // Standard admin list contract: ?page&limit&sort&order&q&from&to&status
  const USER_SORTABLE = {
    id: users.id,
    username: users.username,
    phone: users.phone,
    email: users.email,
    createdAt: users.createdAt,
    isActive: users.isActive,
  };

  app.get("/api/admin/users", async (req, res, next) => {
    try {
      const listOptions = { defaultSort: 'createdAt', sortable: USER_SORTABLE };
      const params = parseListParams(req.query, listOptions);

      const conditions: any[] = [
        // Servicemen are managed in /api/admin/servicemen; this list is customers.
        eq(users.role, 'user' as any),
      ];

      if (req.query.status === 'active') conditions.push(eq(users.isActive, true));
      if (req.query.status === 'deactivated') conditions.push(eq(users.isActive, false));
      // Finds the accounts that predate server-side enforcement, so they can be
      // chased rather than only discovered when someone tries to book.
      if (req.query.status === 'incomplete') {
        conditions.push(sql`(
          ${users.homeAddress} IS NULL OR btrim(${users.homeAddress}) = ''
          OR ${users.pinCode} IS NULL OR btrim(${users.pinCode}) = ''
        )`);
      }

      if (params.q) {
        const term = `%${params.q}%`;
        conditions.push(or(
          ilike(users.username, term),
          ilike(users.email, term),
          ilike(users.phone, term),
          ilike(users.pinCode, term),
        ));
      }

      conditions.push(...dateRangeConditions(params, users.createdAt));

      const where = combine(conditions);

      const [{ total }] = await db.select({ total: count() }).from(users).where(where as any);

      const rows = await db
        .select()
        .from(users)
        .where(where as any)
        .orderBy(buildOrderBy(params, listOptions))
        .limit(params.limit)
        .offset(params.offset);

      res.json({
        success: true,
        data: rows.map(u => ({ ...u, password: undefined })),
        pagination: paginationMeta(params, Number(total)),
      });
    } catch (error) {
      next(error);
    }
  });

  /**
   * POST /api/admin/users/bulk-status
   * Body: { ids: number[], isActive: boolean }
   * One request and one audit entry for N rows, rather than N of each.
   */
  app.post("/api/admin/users/bulk-status", async (req, res, next) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
      const isActive = req.body?.isActive;

      if (ids.length === 0) {
        return res.status(400).json({ success: false, message: "ids must be a non-empty array" });
      }
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ success: false, message: "isActive must be a boolean" });
      }

      const updated = await db
        .update(users)
        .set({ isActive, updatedAt: new Date() })
        // Scoped to customers so this can never deactivate an admin or a
        // serviceman, whose accounts are managed by their own screens.
        .where(and(inArray(users.id, ids), eq(users.role, 'user' as any)))
        .returning({ id: users.id });

      const adminId = (req as any).admin?.userId;
      await storage.logAuditEvent({
        entityType: 'user',
        entityId: 0,
        action: isActive ? 'users_bulk_activated' : 'users_bulk_deactivated',
        changedBy: adminId,
        metadata: { requestedIds: ids, affected: updated.length },
      }).catch(() => { /* never fail the action over its audit row */ });

      res.json({
        success: true,
        message: `${updated.length} customer(s) ${isActive ? 'activated' : 'deactivated'}.`,
        data: { affected: updated.length },
      });
    } catch (error) {
      next(error);
    }
  });

  // Update user status (activate/deactivate)
  app.patch("/api/admin/users/:id/status", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const { isActive } = req.body ?? {};
      // A real boolean — this took whatever arrived (the string "false" is truthy) —
      // and only a CUSTOMER account: experts and partner owners have their own
      // screens, which also clear their sessions and tell them why.
      if (!Number.isInteger(id) || typeof isActive !== 'boolean') {
        return res.status(400).json({ success: false, message: "isActive must be true or false." });
      }
      const [updatedUser] = await db.update(users)
        .set({ isActive, updatedAt: new Date() })
        .where(and(eq(users.id, id), eq(users.role, 'user' as any)))
        .returning();
      if (!updatedUser) {
        return res.status(404).json({ success: false, message: "Customer not found" });
      }
      await storage.logAuditEvent({
        entityType: 'user', entityId: id,
        action: isActive ? 'user_activated' : 'user_deactivated',
        changedBy: (req as any).admin?.userId,
        metadata: {},
      }).catch(() => { /* never fail the action over its audit row */ });
      res.json({ success: true, data: { ...updatedUser, password: undefined } });
    } catch (error) {
      next(error);
    }
  });

  // ==================== SERVICE PROVIDER MANAGEMENT ====================

  // Get all service providers — standard admin list contract.
  // ?page&limit&sort&order&q&from&to&status (status = verification status)
  const EMPLOYEE_SORTABLE = {
    id: employees.id,
    fullName: employees.fullName,
    partnerId: employees.partnerId,
    createdAt: employees.createdAt,
    totalServicesCompleted: employees.totalServicesCompleted,
    averageRating: employees.averageRating,
    isActive: employees.isActive,
    documentVerificationStatus: employees.documentVerificationStatus,
  };

  app.get("/api/admin/servicemen/list", async (req, res, next) => {
    try {
      const listOptions = { defaultSort: 'createdAt', sortable: EMPLOYEE_SORTABLE };
      const params = parseListParams(req.query, listOptions);

      const conditions: any[] = [];
      const status = req.query.status as string | undefined;
      if (status && status !== 'all') {
        conditions.push(eq(employees.documentVerificationStatus, status as any));
      }

      if (params.q) {
        const term = `%${params.q}%`;
        conditions.push(or(
          ilike(employees.fullName, term),
          ilike(employees.partnerId, term),
          ilike(employees.businessName, term),
          ilike(users.phone, term),
          ilike(users.email, term),
          ilike(users.pinCode, term),
          ilike(users.homeAddress, term),
        ));
      }

      conditions.push(...dateRangeConditions(params, employees.createdAt));
      const where = combine(conditions);

      // Joined rather than a getUser() per row: the old version issued one query
      // per employee on every page load.
      const [{ total }] = await db
        .select({ total: count() })
        .from(employees)
        .leftJoin(users, eq(users.id, employees.userId))
        .where(where as any);

      const rows = await db
        .select({
          employee: employees,
          userEmail: users.email,
          userPhone: users.phone,
          username: users.username,
          // Address and pin code live on `users` — the employees table has no
          // such columns. They were never selected here and `location` was
          // hardcoded to '', so everything an expert entered during signup was
          // invisible in the directory and the Edit dialog opened blank.
          homeAddress: users.homeAddress,
          pinCode: users.pinCode,
          // The wallet earnings, holds and payouts actually use. The list
          // showed employees.wallet_balance, an older column that earnings no
          // longer touch — so it read ₹0 for experts with money to withdraw.
          walletAvailable: partnerWallets.balanceAvailable,
          walletOnHold: partnerWallets.balanceHold,
        })
        .from(employees)
        .leftJoin(users, eq(users.id, employees.userId))
        .leftJoin(partnerWallets, eq(partnerWallets.partnerId, employees.id))
        .where(where as any)
        .orderBy(buildOrderBy(params, listOptions))
        .limit(params.limit)
        .offset(params.offset);

      // Field aliases kept for admin dashboard backward compat.
      const data = rows.map(({ employee: p, userEmail, userPhone, username, homeAddress, pinCode, walletAvailable, walletOnHold }) => ({
        // Identity and bank numbers masked; document links only for roles that check them.
        ...redactEmployee(p, capsOf(req)),
        walletBalance: walletAvailable ?? '0.00',
        walletOnHold: walletOnHold ?? '0.00',
        legacyWalletBalance: p.walletBalance,
        partnerName: p.fullName || username || 'Unknown',
        verificationStatus: p.documentVerificationStatus || 'pending',
        email: userEmail || '',
        phone: userPhone || '',
        // `location` is the dashboard's historical name for the pin code — the
        // create form labels that same field "Pin Code". Both names are sent so
        // neither the form nor the table has to care which it reads.
        location: pinCode || '',
        pinCode: pinCode || '',
        address: homeAddress || '',
        homeAddress: homeAddress || '',
        services: p.services || [],
        // Payout readiness, surfaced because there is otherwise NO way to see it.
        //
        // A partner with a payout destination but no RazorpayX fund account can
        // still request a payout (that gate was removed — asking to be paid does
        // not need the integration), but it can only be settled by hand through
        // /approve-manual. When this is false across the board, RazorpayX is
        // unconfigured or not activated rather than anything being wrong with the
        // individual partner.
        hasPayoutDestination: !!(p.upiId || (piiOf(p, 'bankAccountNumber') && p.bankIfsc)),
        payoutAutomationReady: !!p.cashfreeBeneId,
      }));

      res.json({ success: true, data, pagination: paginationMeta(params, Number(total)) });
    } catch (error) {
      next(error);
    }
  });

  /**
   * POST /api/admin/servicemen/bulk-status
   * Body: { ids: number[], isActive: boolean }   (ids are employees.id)
   *
   * Deactivating also forces isOnline false — an employee left "online" while
   * inactive still looks assignable on the queue screen.
   */
  app.post("/api/admin/servicemen/bulk-status", async (req, res, next) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
      const isActive = req.body?.isActive;

      if (ids.length === 0) {
        return res.status(400).json({ success: false, message: "ids must be a non-empty array" });
      }
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ success: false, message: "isActive must be a boolean" });
      }

      const updated = await db
        .update(employees)
        .set({ isActive, ...(isActive ? {} : { isOnline: false }), updatedAt: new Date() })
        .where(inArray(employees.id, ids))
        .returning({ id: employees.id });

      const adminId = (req as any).admin?.userId;
      await storage.logAuditEvent({
        entityType: 'employee',
        entityId: 0,
        action: isActive ? 'employees_bulk_activated' : 'employees_bulk_deactivated',
        changedBy: adminId,
        metadata: { requestedIds: ids, affected: updated.length },
      }).catch(() => { /* never fail the action over its audit row */ });

      res.json({
        success: true,
        message: `${updated.length} employee(s) ${isActive ? 'activated' : 'deactivated'}.`,
        data: { affected: updated.length },
      });
    } catch (error) {
      next(error);
    }
  });

  // Get partners sorted by distance from a location
  app.get("/api/admin/servicemen/nearby", async (req, res, next) => {
    try {
      const { lat, long, status } = req.query;

      if (!lat || !long) {
        return res.status(400).json({ success: false, message: "Latitude and longitude required" });
      }

      const providers = await storage.getProvidersSortedByDistance(
        parseFloat(lat as string),
        parseFloat(long as string),
        status as string
      );

      res.json({
        success: true,
        data: providers.map(p => ({
          ...redactEmployee(p, capsOf(req)),
          distanceKm: (p.distance / 1000).toFixed(2)
        }))
      });
    } catch (error) {
      next(error);
    }
  });

  // Create new service provider
  app.post("/api/admin/servicemen/create", async (req, res, next) => {
    try {
      const { partnerName, email, phone, password, partnerType, services, location, address } = req.body;
      // Verified only when staff say they checked the documents (and that is
      // recorded with their name); otherwise the expert starts pending, like
      // every other way of joining, and is verified later with Verify.
      const documentsChecked = req.body?.documentsChecked === true;
      const adminId = (req as any).admin?.userId ?? null;

      // `location` is the pin code — same field the edit route accepts under
      // either name. Validated here so create and edit cannot disagree.
      if (location && !/^\d{6}$/.test(String(location).trim())) {
        return res.status(400).json({ success: false, message: "Pin code must be exactly 6 digits" });
      }

      // 1. Create the user account first
      //
      // No password. An expert signs in to the app by proving their phone
      // number (Truecaller or an SMS code); there is no password sign-in. This
      // used to store 'Temp123!' whenever staff left the field empty, on an
      // account created already verified and active — a password anyone could
      // guess, on every expert added that way.
      const user = await storage.createUser({
        username: partnerName,
        email,
        phone,
        password: null as any,
        role: 'serviceman',
        isVerified: documentsChecked,
        isActive: true,   // they can sign in either way, e.g. to upload documents
        pinCode: location ? String(location).trim() : null,
        homeAddress: address ? String(address).trim() : null
      });

      // 2. Create the provider profile
      const provider = await storage.createServiceProvider({
        userId: user.id,
        fullName: partnerName,
        partnerType: partnerType || 'Individual',
        services: services || [],
        documentVerificationStatus: documentsChecked ? 'verified' : 'pending',
        isActive: documentsChecked,
        ...(documentsChecked ? { documentVerifiedAt: new Date(), documentVerifiedBy: adminId } : {}),
        walletBalance: '0.00'
      } as any);
      const { recordEmployeeCreated } = await import("./services/employee-profile.service");
      await recordEmployeeCreated(provider.id, 'admin', { changedBy: adminId, method: documentsChecked ? 'Add expert (documents checked)' : 'Add expert (pending verification)' });
      if (documentsChecked) {
        await recordAudit({
          entityType: 'employee', entityId: provider.id, action: 'employee_verified', changedBy: adminId,
          fromState: null, toState: 'verified', metadata: { fullName: provider.fullName, via: 'Add expert: documents checked' },
        });
      }

      res.status(201).json({ success: true, data: provider });
    } catch (error) {
      next(error);
    }
  });

  // Update service provider details
  /**
   * An employee's record is split across two tables: trade details live on
   * `employees`, identity and address live on `users`. This route used to hand
   * the whole request body to storage.updateServiceProvider, which writes only
   * to `employees` — so email, phone, address and pin code were silently
   * dropped by Drizzle as unknown columns and the edit appeared to do nothing.
   */
  app.patch("/api/admin/servicemen/:id", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const b = req.body ?? {};

      const [existing] = await db.select().from(employees).where(eq(employees.id, id)).limit(1);
      if (!existing) {
        return res.status(404).json({ success: false, message: "Provider not found" });
      }

      // --- fields that belong to `users` -------------------------------------
      const userUpdates: any = {};
      // The dashboard calls the pin code "location"; accept either name.
      const pin = b.pinCode ?? b.location;
      const addr = b.homeAddress ?? b.address;
      if (b.partnerName !== undefined) userUpdates.username = b.partnerName;
      if (b.email !== undefined) userUpdates.email = String(b.email).trim() || null;
      if (b.phone !== undefined) userUpdates.phone = String(b.phone).trim() || null;
      if (pin !== undefined) userUpdates.pinCode = String(pin).trim() || null;
      if (addr !== undefined) userUpdates.homeAddress = String(addr).trim() || null;

      if (userUpdates.pinCode && !/^\d{6}$/.test(userUpdates.pinCode)) {
        return res.status(400).json({ success: false, message: "Pin code must be exactly 6 digits" });
      }

      // Phone and email are unique on `users`; a clash would otherwise surface
      // as a raw 23505 with no indication of which field caused it.
      for (const [field, column] of [['email', users.email], ['phone', users.phone]] as const) {
        const value = userUpdates[field];
        if (!value) continue;
        const [clash] = await db.select({ id: users.id }).from(users)
          .where(eq(column as any, value)).limit(1);
        if (clash && clash.id !== existing.userId) {
          return res.status(400).json({
            success: false,
            message: `That ${field} is already registered to another account`,
          });
        }
      }

      if (Object.keys(userUpdates).length > 0) {
        await db.update(users)
          .set({ ...userUpdates, updatedAt: new Date() })
          .where(eq(users.id, existing.userId));
      }

      // --- fields that belong to `employees` ---------------------------------
      const employeeUpdates: any = {};
      if (b.partnerName !== undefined) employeeUpdates.fullName = b.partnerName;
      if (b.partnerType !== undefined) employeeUpdates.partnerType = b.partnerType;
      if (b.businessName !== undefined) employeeUpdates.businessName = b.businessName;
      if (b.services !== undefined) employeeUpdates.services = b.services;
      if (b.skills !== undefined) employeeUpdates.skills = b.skills;
      if (b.experienceYears !== undefined) employeeUpdates.experienceYears = b.experienceYears;
      if (b.qualifications !== undefined) employeeUpdates.qualifications = b.qualifications;
      if (b.emergencyContact !== undefined) employeeUpdates.emergencyContact = b.emergencyContact;

      const provider = Object.keys(employeeUpdates).length > 0
        ? await storage.updateServiceProvider(id, employeeUpdates)
        : existing;

      // Keep the technician-type ids in step whenever an admin edits the trade
      // list, so assignment matching does not go stale behind the display copy.
      if (b.services !== undefined) {
        try {
          await syncEmployeeTechnicianTypes(id, Array.isArray(b.services) ? b.services : []);
        } catch (syncError: any) {
          logger.warn("[ADMIN] Could not sync technician type ids", { employeeId: id, error: syncError.message });
        }
      }

      const [user] = await db.select().from(users).where(eq(users.id, existing.userId)).limit(1);

      res.json({
        success: true,
        message: "Provider updated",
        data: {
          ...redactEmployee(provider as any, capsOf(req)),
          partnerName: provider?.fullName || user?.username || 'Unknown',
          email: user?.email || '',
          phone: user?.phone || '',
          location: user?.pinCode || '',
          pinCode: user?.pinCode || '',
          address: user?.homeAddress || '',
          homeAddress: user?.homeAddress || '',
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // Approve/Verify service provider
  // This is the route the Employees page "Verify" button calls — NOT
  // PATCH /api/admin/employees/:id/verify. Both must notify the expert and keep
  // the user row in step, or which button an admin happens to press changes the
  // outcome.
  app.post("/api/admin/servicemen/:id/approve", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const adminId = (req as any).admin?.userId ?? null;
      const before = await storage.getServiceProvider(id);
      // Who verified and when: this button left neither (only the
      // verification page did), so a verified expert could not be traced.
      const provider = await storage.updateServiceProvider(id, {
        documentVerificationStatus: 'verified',
        isActive: true,
        documentVerifiedAt: new Date(),
        documentVerifiedBy: adminId,
      } as any);

      if (!provider) {
        return res.status(404).json({ success: false, message: "Provider not found" });
      }
      await recordAudit({
        entityType: 'employee', entityId: id, action: 'employee_verified', changedBy: adminId,
        fromState: before?.documentVerificationStatus ?? null, toState: 'verified',
        metadata: { fullName: provider.fullName, via: 'Employees page: Verify' },
      });

      // Experts are created with users.is_active = false pending approval, and
      // this route previously never cleared it — leaving approved experts marked
      // inactive on the user row forever.
      await storage.updateUser(provider.userId, { isActive: true });

      // Approval is the moment an expert can finally receive work. Without this
      // they had to keep reopening the app to find out.
      void BookingNotifications.verificationDecision(id, 'verified');

      res.json({ success: true, message: "Provider approved", data: redactEmployee(provider, capsOf(req)) });
    } catch (error) {
      next(error);
    }
  });

  // Suspend service provider
  app.post("/api/admin/servicemen/:id/suspend", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const { reason } = req.body;
      const before = await storage.getServiceProvider(id);

      const provider = await storage.updateServiceProvider(id, {
        documentVerificationStatus: 'suspended',
        isActive: false
      });

      if (!provider) {
        return res.status(404).json({ success: false, message: "Provider not found" });
      }
      await recordAudit({
        entityType: 'employee', entityId: id, action: 'employee_suspended', changedBy: (req as any).admin?.userId ?? null,
        fromState: before?.documentVerificationStatus ?? null, toState: 'suspended',
        metadata: { fullName: provider.fullName, remarks: reason ? String(reason).slice(0, 500) : null, via: 'Employees page: Suspend' },
      });

      await storage.updateUser(provider.userId, { isActive: false });

      // Being suspended silently is the worst version of this: the expert keeps
      // opening the app wondering why no jobs arrive.
      void BookingNotifications.verificationDecision(id, "suspended", reason);

      res.json({ success: true, message: "Provider suspended", data: redactEmployee(provider, capsOf(req)) });
    } catch (error) {
      next(error);
    }
  });

  // Activate (Unsuspend) service provider
  app.post("/api/admin/servicemen/:id/activate", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const before = await storage.getServiceProvider(id);
      if (!before) {
        return res.status(404).json({ success: false, message: "Provider not found" });
      }

      // Activate restores; it does not verify. It used to set "verified" on
      // anyone, so a pending or rejected expert whose documents nobody had
      // looked at could be put on jobs with one click and no record. Now:
      //   - pending / rejected: refused, use Verify after checking documents;
      //   - suspended: only if a check of their documents is on record;
      //   - verified (e.g. switched off in bulk): switched back on.
      const status = before.documentVerificationStatus ?? 'pending';
      if (status === 'pending' || status === 'rejected') {
        return res.status(409).json({
          success: false, code: 'NEEDS_VERIFY',
          message: `${before.fullName ?? 'This expert'} is ${status}, not suspended. Check their documents and use Verify instead.`,
        });
      }
      if (status === 'suspended') {
        const { verificationOnRecord } = await import("./services/employee-profile.service");
        if (!(await verificationOnRecord(before as any))) {
          return res.status(409).json({
            success: false, code: 'NEEDS_VERIFY',
            message: `No record shows ${before.fullName ?? 'this expert'}'s documents were ever checked. Check them and use Verify, so it is recorded who verified them.`,
          });
        }
      }

      const provider = await storage.updateServiceProvider(id, {
        documentVerificationStatus: 'verified', // Restore to verified
        isActive: true
      });

      if (!provider) {
        return res.status(404).json({ success: false, message: "Provider not found" });
      }
      await recordAudit({
        entityType: 'employee', entityId: id, action: 'employee_activated', changedBy: (req as any).admin?.userId ?? null,
        fromState: before?.documentVerificationStatus ?? null, toState: 'verified',
        metadata: { fullName: provider.fullName, via: 'Employees page: Activate' },
      });

      await storage.updateUser(provider.userId, { isActive: true });

      if (status !== 'verified') void BookingNotifications.verificationDecision(id, "verified");

      res.json({ success: true, message: "Provider activated", data: redactEmployee(provider, capsOf(req)) });
    } catch (error) {
      next(error);
    }
  });

  // Delete service provider
  app.delete("/api/admin/servicemen/:id", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      if (Number.isNaN(id)) {
        return res.status(400).json({ success: false, message: "Invalid employee id" });
      }

      const deleted = await storage.deleteServiceProvider(id);
      if (!deleted) {
        return res.status(404).json({ success: false, message: "Employee not found" });
      }

      res.json({ success: true, message: "Employee deleted successfully" });
    } catch (error) {
      next(error);
    }
  });

  // ==================== HARD ACCOUNT PURGE ====================
  // Distinct from DELETE /api/admin/servicemen/:id above, which only
  // deactivates. These remove the account and every connected record.
  //
  // `kind` is 'user' (customers, by users.id) or 'employee' (by employees.id).
  // Both resolve to the same account — an expert has a row in each table.

  /**
   * GET /api/admin/accounts/:kind/:id/deletion-impact
   * What a purge would remove. Runs the real deletes and rolls back, so the
   * numbers cannot drift from what the purge actually does.
   */
  app.get("/api/admin/accounts/:kind/:id/deletion-impact", requireSuperAdmin, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const kind = req.params.kind;
      if (Number.isNaN(id) || (kind !== 'user' && kind !== 'employee')) {
        return res.status(400).json({ success: false, message: "Invalid account kind or id" });
      }

      const result = await storage.purgeAccountCascade({
        ...(kind === 'user' ? { userId: id } : { employeeId: id }),
        dryRun: true,
      });

      if (!result) return res.status(404).json({ success: false, message: "Account not found" });

      const total = Object.values(result.counts).reduce((a, b) => a + b, 0);
      res.json({ success: true, data: { ...result, totalRows: total } });
    } catch (error: any) {
      if (/Refusing to purge/.test(error.message)) {
        return res.status(403).json({ success: false, message: error.message });
      }
      next(error);
    }
  });

  /**
   * DELETE /api/admin/accounts/:kind/:id
   * Irreversible. Requires ?confirm=true so it cannot fire from a stray click.
   */
  /**
   * POST /api/admin/accounts/:kind/bulk-deletion-impact
   * Body: { ids: number[] }
   * Combined preview across a selection. Each id is measured with the same
   * dry-run purge the single-account dialog uses, so the total an admin is shown
   * is the sum of what will actually be deleted.
   */
  app.post("/api/admin/accounts/:kind/bulk-deletion-impact", requireSuperAdmin, async (req, res, next) => {
    try {
      const kind = req.params.kind;
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
      if (kind !== 'user' && kind !== 'employee') {
        return res.status(400).json({ success: false, message: "Invalid account kind" });
      }
      if (ids.length === 0) {
        return res.status(400).json({ success: false, message: "ids must be a non-empty array" });
      }

      const counts: Record<string, number> = {};
      const accounts: Array<{ id: number; username: string | null; totalRows: number }> = [];
      let skipped = 0;

      for (const id of ids) {
        try {
          const result = await storage.purgeAccountCascade({
            ...(kind === 'user' ? { userId: id } : { employeeId: id }),
            dryRun: true,
          });
          if (!result) { skipped++; continue; }
          let rowTotal = 0;
          for (const [table, n] of Object.entries(result.counts)) {
            counts[table] = (counts[table] ?? 0) + n;
            rowTotal += n;
          }
          accounts.push({ id, username: result.username, totalRows: rowTotal });
        } catch {
          // Admin accounts are refused by purgeAccountCascade — report them as
          // skipped rather than failing the whole preview.
          skipped++;
        }
      }

      const totalRows = Object.values(counts).reduce((a, b) => a + b, 0);
      res.json({ success: true, data: { accounts, counts, totalRows, skipped } });
    } catch (error) {
      next(error);
    }
  });

  /**
   * DELETE /api/admin/accounts/:kind/bulk?confirm=true
   * Body: { ids: number[] }
   */
  app.delete("/api/admin/accounts/:kind/bulk", requireSuperAdmin, async (req, res, next) => {
    try {
      const kind = req.params.kind;
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];

      if (kind !== 'user' && kind !== 'employee') {
        return res.status(400).json({ success: false, message: "Invalid account kind" });
      }
      if (ids.length === 0) {
        return res.status(400).json({ success: false, message: "ids must be a non-empty array" });
      }
      if (req.query.confirm !== 'true') {
        return res.status(428).json({
          success: false,
          requiresConfirmation: true,
          message: "This permanently deletes the selected accounts and all connected services. Re-send with ?confirm=true.",
        });
      }

      const adminId = (req as any).admin?.userId;
      const deleted: Array<{ id: number; username: string | null; totalRows: number }> = [];
      const failed: Array<{ id: number; reason: string }> = [];

      // Sequential rather than parallel: each purge is its own transaction, and
      // two overlapping cascades can contend on the same child rows.
      for (const id of ids) {
        try {
          const result = await storage.purgeAccountCascade({
            ...(kind === 'user' ? { userId: id } : { employeeId: id }),
          });
          if (!result) { failed.push({ id, reason: 'not found' }); continue; }
          const rowTotal = Object.values(result.counts).reduce((a, b) => a + b, 0);
          deleted.push({ id: result.userId, username: result.username, totalRows: rowTotal });
        } catch (err: any) {
          failed.push({ id, reason: err.message });
        }
      }

      const totalRows = deleted.reduce((sum, d) => sum + d.totalRows, 0);
      logger.warn(`[ADMIN_PURGE] Bulk purge by admin ${adminId}: ${deleted.length} account(s), ${totalRows} rows, ${failed.length} failed`);

      await storage.logAuditEvent({
        entityType: 'user',
        entityId: 0,
        action: 'accounts_bulk_purged',
        changedBy: adminId,
        metadata: { kind, deleted, failed, totalRows },
      }).catch(() => { /* never fail the purge over its audit row */ });

      res.json({
        success: true,
        message: `Deleted ${deleted.length} account(s) and ${totalRows} connected row(s).`
          + (failed.length ? ` ${failed.length} could not be deleted.` : ''),
        data: { deleted, failed, totalRows },
      });
    } catch (error) {
      next(error);
    }
  });

  // NOTE: registered AFTER /accounts/:kind/bulk below — Express matches in
  // registration order, and this pattern would otherwise swallow "bulk" as an
  // :id, parse it to NaN, and reject the bulk delete with "Invalid id".
  app.delete("/api/admin/accounts/:kind/:id", requireSuperAdmin, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const kind = req.params.kind;
      if (Number.isNaN(id) || (kind !== 'user' && kind !== 'employee')) {
        return res.status(400).json({ success: false, message: "Invalid account kind or id" });
      }
      if (req.query.confirm !== 'true') {
        return res.status(428).json({
          success: false,
          requiresConfirmation: true,
          message: "This permanently deletes the account and all connected services. Re-send with ?confirm=true.",
        });
      }

      const result = await storage.purgeAccountCascade({
        ...(kind === 'user' ? { userId: id } : { employeeId: id }),
      });

      if (!result) return res.status(404).json({ success: false, message: "Account not found" });

      const total = Object.values(result.counts).reduce((a, b) => a + b, 0);
      const adminId = (req as any).admin?.userId ?? (req as any).user?.userId;

      logger.warn(`[ADMIN_PURGE] ${result.username ?? 'account'} (users.id=${result.userId}) purged by admin ${adminId} — ${total} rows`);

      // Written after the purge, deliberately: audit_logs survives the account so
      // there is a permanent record of who removed what.
      await storage.logAuditEvent({
        entityType: 'user',
        entityId: result.userId,
        action: 'account_purged',
        changedBy: adminId,
        metadata: {
          username: result.username,
          employeeId: result.employeeId,
          totalRows: total,
          counts: result.counts,
        },
      }).catch(() => { /* never fail the purge over its own audit row */ });

      res.json({
        success: true,
        message: `Deleted ${result.username ?? 'account'} and ${total} connected row(s).`,
        data: { ...result, totalRows: total },
      });
    } catch (error: any) {
      if (/Refusing to purge/.test(error.message)) {
        return res.status(403).json({ success: false, message: error.message });
      }
      next(error);
    }
  });


  /**
   * Staff adjustments to an expert's wallet.
   *
   * A top-up is withdrawable money created by a click. Both routes sit under
   * /servicemen, so the access map asked only for "manage experts": a role that
   * edits profiles could also credit a wallet. They took whatever arrived as
   * `amount` (a string concatenated onto the balance; a fraction of a paisa),
   * and left no audit entry saying who did it.
   *
   * Now: the Payments capability as well, a real rupee amount with at most two
   * decimals and an upper bound, and an audit entry with the admin, the amount
   * and the reason.
   */
  const MAX_WALLET_ADJUSTMENT_RUPEES = 100000;
  const walletAdjustmentAmount = (raw: unknown): number | null => {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(n) || n <= 0 || n > MAX_WALLET_ADJUSTMENT_RUPEES) return null;
    const paise = Math.round(n * 100);
    if (paise < 1 || Math.abs(paise - n * 100) > 1e-6) return null;   // finer than a paisa
    return paise / 100;
  };
  const INVALID_ADJUSTMENT = `Enter an amount in rupees between ₹0.01 and ₹${MAX_WALLET_ADJUSTMENT_RUPEES.toLocaleString('en-IN')}, with at most two decimals.`;

  // Top up provider wallet
  app.post("/api/admin/servicemen/:id/topup", requireCapability('payments:manage'), async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);

      const provider = await storage.getServiceProvider(id);
      if (!provider) {
        return res.status(404).json({ success: false, message: "Provider not found" });
      }

      if (provider.documentVerificationStatus === 'suspended') {
        return res.status(403).json({ success: false, message: "Cannot top up suspended provider wallet" });
      }

      const amount = walletAdjustmentAmount(req.body?.amount);
      const description = String(req.body?.description ?? '').trim().slice(0, 300) || 'Admin top-up';
      if (amount === null) {
        return res.status(400).json({ success: false, message: INVALID_ADJUSTMENT });
      }

      const transaction = await storage.topUpProviderWallet(id, amount, description);
      await recordAudit({
        entityType: 'employee', entityId: id, action: 'wallet_topped_up',
        changedBy: (req as any).admin?.userId ?? null,
        metadata: { amount, description, expert: provider.fullName, balanceAfter: (transaction as any)?.balanceAfter ?? null },
      });
      res.json({ success: true, message: "Wallet topped up", data: transaction });
    } catch (error) {
      next(error);
    }
  });

  // Deduct from provider wallet
  app.post("/api/admin/servicemen/:id/deduct", requireCapability('payments:manage'), async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);

      const provider = await storage.getServiceProvider(id);
      if (!provider) {
        return res.status(404).json({ success: false, message: "Provider not found" });
      }

      const amount = walletAdjustmentAmount(req.body?.amount);
      const description = String(req.body?.description ?? '').trim().slice(0, 300);
      if (amount === null) {
        return res.status(400).json({ success: false, message: INVALID_ADJUSTMENT });
      }

      if (!description) {
        return res.status(400).json({ success: false, message: "Reason is required for deduction" });
      }

      try {
        const transaction = await storage.deductProviderWallet(id, amount, description);
        await recordAudit({
          entityType: 'employee', entityId: id, action: 'wallet_deducted',
          changedBy: (req as any).admin?.userId ?? null,
          metadata: { amount, description, expert: provider.fullName, balanceAfter: (transaction as any)?.balanceAfter ?? null },
        });
        res.json({ success: true, message: "Wallet deducted", data: transaction });
      } catch (err: any) {
        // Handle insufficient balance or other errors
        return res.status(400).json({ success: false, message: err.message });
      }
    } catch (error) {
      next(error);
    }
  });

  /**
   * PUT /api/admin/servicemen/:id/bank — staff add or change an expert's bank
   * account, so a payout can go by IMPS / NEFT (until now only the expert
   * could, from the app, and a UPI-only expert could not be paid by bank).
   *
   * Super admin only: this decides where an expert's money goes. When bank
   * verification is configured the account is checked first — refused if the
   * bank says it is not valid, and the name at the bank is returned so staff
   * can compare it. The Cashfree beneficiary is cleared (the next payout
   * registers the new account), the change is audited with the old and new
   * last four digits, and the expert is told.
   */
  app.put("/api/admin/servicemen/:id/bank", requireSuperAdmin, async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ success: false, message: "Invalid ID" });
      const account = String(req.body?.bankAccountNumber ?? '').replace(/\s+/g, '');
      const ifsc = String(req.body?.bankIfsc ?? '').trim().toUpperCase();
      const bankName = String(req.body?.bankName ?? '').trim().slice(0, 80) || null;
      if (!/^\d{9,18}$/.test(account)) return res.status(400).json({ success: false, message: "Account number must be 9 to 18 digits." });
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return res.status(400).json({ success: false, message: "IFSC must be 4 letters, a zero, then 6 letters or digits (e.g. HDFC0001234)." });

      const [emp] = await db.select({ id: employees.id, userId: employees.userId, fullName: employees.fullName, bankAccountNumber: employees.bankAccountNumber, bankAccountNumberEnc: employees.bankAccountNumberEnc, bankIfsc: employees.bankIfsc })
        .from(employees).where(eq(employees.id, id)).limit(1);
      if (!emp) return res.status(404).json({ success: false, message: "Expert not found" });

      const { verifyBankAccount } = await import("./services/kyc.service");
      const check = await verifyBankAccount({ accountNumber: account, ifsc, name: emp.fullName });
      if (check.status === 'failed') {
        return res.status(422).json({ success: false, message: `The bank did not confirm this account: ${check.reason ?? 'not valid'}. Check the number and IFSC with the expert.` });
      }

      await db.update(employees).set({
        ...piiSet('bankAccountNumber', account), bankIfsc: ifsc, bankName,
        // The next Cashfree payout registers this account afresh.
        cashfreeBeneId: null,
        updatedAt: new Date(),
      } as any).where(eq(employees.id, id));

      const admin = (req as any).admin as { userId: number; username?: string } | undefined;
      await recordAudit({
        entityType: 'employee', entityId: id, action: 'employee_bank_changed', changedBy: admin?.userId ?? null,
        metadata: {
          from: piiOf(emp, 'bankAccountNumber') ? `…${piiLast4(emp, 'bankAccountNumber')} ${emp.bankIfsc ?? ''}`.trim() : null,
          to: `…${account.slice(-4)} ${ifsc}`,
          verification: check.status, nameAtBank: (check as any).nameAtBank ?? null,
        },
      });
      // A change of account (not the first): alert (push + email) and hold payouts 24 h.
      const { PayoutGuard } = await import("./services/payout-guard.service");
      const hold = await PayoutGuard.technicianChanged(id, {
        kind: 'bank', by: 'staff', byAdminId: admin?.userId ?? null,
        from: piiOf(emp, 'bankAccountNumber') ? `${piiOf(emp, 'bankAccountNumber')}|${emp.bankIfsc ?? ''}` : null, to: `${account}|${ifsc}`,
      });
      if (emp.userId && !hold) {
        void NotificationService.sendToUser(emp.userId, 'Payout bank account updated',
          `UniteFix set your payout bank account to the one ending ${account.slice(-4)} (${ifsc}). If you did not ask for this, contact support.`,
          'payout_account_changed', { employeeId: id }).catch(() => {});
      }
      res.json({
        success: true,
        message: check.status === 'verified'
          ? `Bank account saved and confirmed by the bank${(check as any).nameAtBank ? ` — the name there is ${(check as any).nameAtBank}` : ''}.`
          : 'Bank account saved. It was not checked with the bank, so confirm the name when you add the payee.',
        data: { bankAccountNumber: account, bankIfsc: ifsc, bankName, verification: check.status, nameAtBank: (check as any).nameAtBank ?? null },
      });
    } catch (error) {
      next(error);
    }
  });

  // Get provider wallet transactions
  app.get("/api/admin/servicemen/:id/transactions", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      // The wallet payouts read. The old table holds only manual top-ups and
      // deductions (and history from before this wallet existed), so earnings,
      // holds and withdrawals never showed here. It is used only when the
      // expert has nothing in the current one.
      const v2 = await db.select().from(walletTransactionsV2)
        .where(eq(walletTransactionsV2.partnerId, id))
        .orderBy(desc(walletTransactionsV2.id))
        .limit(300);
      if (!v2.length) {
        const transactions = await storage.getProviderWalletTransactions(id);
        return res.json({ success: true, data: transactions });
      }
      const LABEL: Record<string, string> = {
        hold_credit: 'earned (on hold)', release: 'released', refund: 'refund', adjustment: 'deduction',
        commission_deduction: 'platform dues', withdraw_bank: 'withdrawal (bank)', withdraw_upi: 'withdrawal (UPI)',
      };
      const n = (v: unknown) => parseFloat(String(v ?? '0')) || 0;
      res.json({
        success: true,
        data: v2.map(t => {
          const availDelta = n(t.balanceAvailableAfter) - n(t.balanceAvailableBefore);
          const holdDelta = n(t.balanceHoldAfter) - n(t.balanceHoldBefore);
          const delta = Math.abs(availDelta) > 0.0001 ? availDelta : holdDelta;
          const isTopUp = t.transactionType === 'release' && String(t.transactionId).startsWith('WTOP-');
          return {
            id: t.id,
            createdAt: t.createdAt,
            type: isTopUp ? 'topup' : (LABEL[t.transactionType as string] ?? String(t.transactionType)),
            description: t.description,
            amount: (Math.abs(delta) > 0.0001 ? delta : n(t.amount)).toFixed(2),
            balanceAfter: n(t.balanceAvailableAfter).toFixed(2),
            onHoldAfter: n(t.balanceHoldAfter).toFixed(2),
          };
        }),
      });
    } catch (error) {
      next(error);
    }
  });

  /**
   * GET /api/admin/servicemen/:id/detail
   *
   * Everything about one employee in a single call: profile, jobs, wallet,
   * withdrawals and ratings. Previously this was spread across the Employees
   * list, a transactions modal, and the Withdrawals screen, with no way to see
   * one person's whole record.
   *
   * Money is gated SEPARATELY. Reaching this route needs employees:view (the
   * capability map covers /servicemen), but wallet history and payout requests
   * additionally need payments:view / withdrawals:view — so a role that manages
   * staff cannot necessarily read what they earn. The page is told which
   * sections were withheld rather than being left to guess from empty arrays.
   */
  /**
   * POST /api/admin/servicemen/:id/upi/verify
   *
   * Check an expert's saved UPI ID now (Cashfree, then Razorpay if switched
   * on) — for ids saved while verification was off. Records the registered
   * name when it exists; clears the verified mark when the id is not found;
   * changes nothing when the provider cannot be reached.
   */
  app.post("/api/admin/servicemen/:id/upi/verify", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      if (Number.isNaN(id)) return res.status(400).json({ success: false, message: "Invalid employee id" });
      const [emp] = await db.select({ id: employees.id, upiId: employees.upiId }).from(employees).where(eq(employees.id, id)).limit(1);
      if (!emp) return res.status(404).json({ success: false, message: "Expert not found" });
      if (!emp.upiId) return res.status(400).json({ success: false, message: "This expert has not saved a UPI ID." });
      const { UpiValidationService } = await import("./services/upi-validation.service");
      const v = await UpiValidationService.verify(emp.upiId);
      if (v.status === "unverified") {
        return res.status(502).json({ success: false, message: `Could not check right now: ${v.reason ?? "the payment provider did not answer"}. Nothing was changed.` });
      }
      await db.update(employees).set({
        upiVerifiedAt: v.status === "valid" ? new Date() : null,
        upiVerifiedName: v.status === "valid" ? (v.customerName ?? null) : null,
        updatedAt: new Date(),
      }).where(eq(employees.id, id));
      await recordAudit({ entityType: "employee", entityId: id, action: v.status === "valid" ? "upi_verified" : "upi_not_found", changedBy: (req as any).admin?.userId ?? null, metadata: { registeredName: v.customerName ?? null } });
      res.json({
        success: true,
        message: v.status === "valid"
          ? `Verified${v.customerName ? ` — registered to ${v.customerName}` : ""}.`
          : "No such UPI ID. Ask the expert to copy it again from their payment app.",
        data: { status: v.status, upiVerifiedName: v.customerName ?? null },
      });
    } catch (e) { next(e); }
  });

  app.get("/api/admin/servicemen/:id/detail", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      if (Number.isNaN(id)) {
        return res.status(400).json({ success: false, message: "Invalid employee id" });
      }

      const caps = (req as any).admin?.capabilities as Set<string> | undefined;
      const canSeeWallet = caps?.has('payments:view') ?? false;
      const canSeeWithdrawals = caps?.has('withdrawals:view') ?? false;

      const [employee] = await db
        .select({
          employee: employees,
          username: users.username,
          phone: users.phone,
          email: users.email,
          homeAddress: users.homeAddress,
          pinCode: users.pinCode,
          loginId: users.id,
          loginCreatedAt: users.createdAt,
          loginDeletedAt: users.deletedAt,
          loginActive: users.isActive,
          phoneVerified: users.phoneVerified,
          truecallerId: users.truecallerId,
        })
        .from(employees)
        .leftJoin(users, eq(users.id, employees.userId))
        .where(eq(employees.id, id))
        .limit(1);

      if (!employee) {
        return res.status(404).json({ success: false, message: "Employee not found" });
      }

      // Who they are and how they got here, plus one timeline (read-only).
      const { employeeProfile } = await import("./services/employee-profile.service");
      const redacted = redactEmployee(employee.employee, caps);
      const { profile, activity } = await employeeProfile(redacted, employee.loginId ? {
        id: employee.loginId, createdAt: employee.loginCreatedAt, deletedAt: employee.loginDeletedAt,
        isActive: employee.loginActive, phoneVerified: employee.phoneVerified, truecallerId: employee.truecallerId,
      } : null, caps);

      const [wallet] = await db.select().from(partnerWallets)
        .where(eq(partnerWallets.partnerId, id)).limit(1);

      // Jobs, newest first. Amounts come straight off the booking so the page
      // shows what was actually billed rather than a recomputed guess.
      const jobs = await db
        .select({
          id: serviceRequests.id,
          serviceId: serviceRequests.serviceId,
          serviceType: serviceRequests.serviceType,
          status: serviceRequests.status,
          totalAmount: serviceRequests.totalAmount,
          bookingFee: serviceRequests.bookingFee,
          createdAt: serviceRequests.createdAt,
          customerName: users.username,
          customerPhone: users.phone,
          rating: ratings.rating,
        })
        .from(serviceRequests)
        .leftJoin(users, eq(users.id, serviceRequests.userId))
        .leftJoin(ratings, eq(ratings.serviceRequestId, serviceRequests.id))
        .where(eq(serviceRequests.providerId, id))
        .orderBy(desc(serviceRequests.createdAt))
        .limit(200);

      const reviews = await db
        .select({
          id: ratings.id,
          rating: ratings.rating,
          review: ratings.review,
          createdAt: ratings.createdAt,
          serviceId: serviceRequests.serviceId,
          serviceType: serviceRequests.serviceType,
          customerName: users.username,
        })
        .from(ratings)
        .leftJoin(serviceRequests, eq(serviceRequests.id, ratings.serviceRequestId))
        .leftJoin(users, eq(users.id, ratings.fromUserId))
        .where(and(eq(ratings.toProviderId, id), eq(ratings.isVisible, true)))
        .orderBy(desc(ratings.createdAt))
        .limit(200);

      const walletHistory = canSeeWallet
        ? await db.select().from(walletTransactionsV2)
            .where(eq(walletTransactionsV2.partnerId, id))
            .orderBy(desc(walletTransactionsV2.id))
            .limit(200)
        : null;

      const payouts = canSeeWithdrawals
        ? await db.select().from(withdrawalRequests)
            .where(eq(withdrawalRequests.partnerId, id))
            .orderBy(desc(withdrawalRequests.id))
            .limit(100)
        : null;

      // The soonest held money becomes withdrawable — the same thing the expert
      // app now shows them, so support and the expert are looking at one answer.
      const [nextRelease] = await db
        .select({ amount: walletTransactionsV2.amount, releaseDate: walletTransactionsV2.releaseDate })
        .from(walletTransactionsV2)
        .where(and(
          eq(walletTransactionsV2.partnerId, id),
          eq(walletTransactionsV2.transactionType, 'hold_credit'),
          eq(walletTransactionsV2.isReleased, false),
        ))
        .orderBy(walletTransactionsV2.releaseDate)
        .limit(1);

      const completed = jobs.filter(j => j.status === 'completed');
      const rated = reviews.length;

      res.json({
        success: true,
        data: {
          employee: {
            ...redacted,
            username: employee.username,
            phone: employee.phone,
            email: employee.email,
            address: employee.homeAddress,
            pinCode: employee.pinCode,
            hasPayoutDestination: !!(employee.employee.upiId
              || (piiOf(employee.employee, 'bankAccountNumber') && employee.employee.bankIfsc)),
            payoutAutomationReady: !!employee.employee.cashfreeBeneId,
          },
          stats: {
            jobsTotal: jobs.length,
            jobsCompleted: completed.length,
            ratingCount: rated,
            averageRating: rated
              ? Number((reviews.reduce((s, r) => s + r.rating, 0) / rated).toFixed(2))
              : null,
            balanceAvailable: wallet?.balanceAvailable ?? '0.00',
            balanceHold: wallet?.balanceHold ?? '0.00',
            totalEarned: wallet?.totalEarned ?? '0.00',
            nextReleaseDate: nextRelease?.releaseDate ?? null,
            nextReleaseAmount: nextRelease?.amount ?? null,
          },
          profile,
          activity,
          jobs,
          ratings: reviews,
          wallet: walletHistory,
          withdrawals: payouts,
          // Null above means "your role may not see this", not "there is none".
          // Saying which keeps an empty section from reading as a data problem.
          visibility: { wallet: canSeeWallet, withdrawals: canSeeWithdrawals },
        },
      });
    } catch (error) {
      next(error);
    }
  });

  /**
   * GET /api/business/partners — the expert directory behind the dashboard's
   * pickers (assigning a booking, granting parts access, naming a technician
   * on a stock movement).
   *
   * It sits outside /api/admin, so the capability map never saw it: any staff
   * login could read it, and it returned whole expert rows. It now needs one of
   * the capabilities whose screens use it, and returns only what a picker shows.
   *
   * REMOVED with it: POST, PUT, DELETE, /pending, /:id, /:id/verify,
   * /:id/suspend and /:id/deactivate under the same prefix. Nothing called
   * them. PUT wrote the request body straight into the expert's record, so any
   * staff role could change an expert's bank account, UPI ID, verification
   * state or wallet column — past the capability map, and past the
   * super-admin-only bank route. The checked equivalents are under
   * /api/admin/servicemen.
   */
  const DIRECTORY_CAPABILITIES = ['employees:view', 'bookings:view', 'inventory:view'];
  app.get("/api/business/partners", authenticateAdmin, async (req, res, next) => {
    try {
      const caps = capsOf(req);
      if (!DIRECTORY_CAPABILITIES.some(c => caps?.has(c))) {
        return res.status(403).json({
          success: false,
          code: 'CAPABILITY_REQUIRED',
          message: 'Your role does not allow you to view the expert directory.',
        });
      }

      // A directory, not a page: the pickers need everyone.
      const providers = await storage.getAllServiceProviders(1000);
      const accounts = providers.length
        ? await db.select({ id: users.id, username: users.username, phone: users.phone })
            .from(users).where(inArray(users.id, providers.map(p => p.userId)))
        : [];
      const accountById = new Map(accounts.map(u => [u.id, u]));

      // PHASE 1: employees columns → legacy partner field names. Named fields
      // only: no identity numbers, documents, bank or UPI details.
      res.json(providers.map((p) => {
        const account = accountById.get(p.userId);
        return {
          id: p.id,
          userId: p.userId,
          partnerId: p.partnerId,
          partnerName: p.fullName || account?.username || 'Unknown',
          fullName: p.fullName,
          businessName: p.businessName,
          partnerType: p.partnerType,
          verificationStatus: p.documentVerificationStatus || 'pending',
          isActive: p.isActive,
          isOnline: p.isOnline,
          services: p.services || [],
          phone: account?.phone || '',
          partsAccess: p.partsAccess,
          walletBalance: p.walletBalance,
          averageRating: p.averageRating,
          totalServicesCompleted: p.totalServicesCompleted,
        };
      }));
    } catch (error) {
      next(error);
    }
  });

  // ==================== SERVICE REQUEST MANAGEMENT ====================



  // Get recent services
  app.get("/api/admin/services/recent", async (req, res, next) => {
    try {
      const limit = parseInt(req.query.limit as string) || 5;
      const services = await storage.getRecentServices(limit);
      res.json(services);
    } catch (error) {
      next(error);
    }
  });

  // Get pending assignments
  app.get("/api/admin/services/pending", async (req, res, next) => {
    try {
      const services = await storage.getPendingAssignments();
      res.json(services);
    } catch (error) {
      next(error);
    }
  });

  // ==================== UTILS ====================

  app.post("/api/utils/validate-pincode", async (req, res, next) => {
    try {
      const { pinCode } = req.body;
      if (!pinCode) {
        return res.status(400).json({ success: false, message: "Pin code required" });
      }

      const isServiceable = await storage.isPincodeServiceable(pinCode);
      const pincodeDetails = await storage.getServiceablePincode(pinCode);

      if (isServiceable && pincodeDetails) {
        res.json({
          success: true,
          valid: true,
          message: `Service available in ${pincodeDetails.area}, ${pincodeDetails.district}`,
          data: pincodeDetails
        });
      } else {
        res.json({
          success: true,
          valid: false,
          message: "Service not available in this area yet"
        });
      }
    } catch (error) {
      next(error);
    }
  });

  // ==================== SERVICEMAN APP ROUTES ====================

  // Update serviceman location (lightweight)
  app.post("/api/serviceman/location/update", authenticateServiceman, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { lat, long } = req.body;

      if (!lat || !long) {
        return res.status(400).json({ success: false, message: "Latitude and longitude required" });
      }

      const provider = await storage.getServiceProviderByUserId(req.user!.userId);
      if (!provider) {
        return res.status(404).json({ success: false, message: "Provider profile not found" });
      }

      await storage.updateProviderLocation(provider.id, lat, long);
      res.json({ success: true, message: "Location updated" });
    } catch (error) {
      next(error);
    }
  });

  // Get serviceman assignments (with optional pagination + status filter)
  app.get("/api/serviceman/assignments", authenticateServiceman, async (req: AuthenticatedRequest, res, next) => {
    try {
      const provider = await storage.getServiceProviderByUserId(req.user!.userId);
      if (!provider) {
        return res.status(404).json({ success: false, message: "Provider profile not found" });
      }

      const statusFilter = req.query.status as 'active' | 'past' | undefined;
      const page = parseInt(req.query.page as string) || 1;
      const limit = Math.min(parseInt(req.query.limit as string) || 15, 50);

      // If pagination params are provided, use paginated method
      if (statusFilter || req.query.page || req.query.limit) {
        const result = await storage.getProviderServiceRequestsPaginated(
          provider.id,
          statusFilter || 'all',
          page,
          limit,
        );
        const totalPages = Math.ceil(result.total / limit);
        return res.json({
          success: true,
          data: await withRefundStatus(result.data),
          pagination: {
            page,
            limit,
            total: result.total,
            pages: totalPages,
            hasMore: page < totalPages,
          },
        });
      }

      // Backwards compat: no query params → return all
      const assignments = await storage.getProviderServiceRequests(provider.id);
      res.json({ success: true, data: assignments });
    } catch (error) {
      next(error);
    }
  });

  /**
   * RETIRED: /api/service/verify-handshake, /api/service/start, /api/service/complete.
   *
   * The first version of the job flow. None of the three checked that the
   * booking was assigned to the caller or what state it was in, and they sat
   * behind authenticateServiceman, which admits experts still awaiting
   * approval — so any signed-in expert account could guess a customer start
   * code without limit, start any booking, or mark any booking completed and
   * paid online with a total of its own choosing and no payment behind it.
   *
   * The app has used the checked flow for some time: arrive and start with the
   * customer code (geofence.routes.ts), then the bill and payment
   * (billing.routes.ts, payment.routes.ts). A build old enough to still call
   * these is told to update rather than given a 404.
   */
  const retiredJobRoute = (_req: Request, res: Response) => {
    res.status(410).json({
      success: false,
      code: "UPDATE_REQUIRED",
      message: "This step has moved. Please update the UniteFix app to continue with this job.",
    });
  };
  app.post("/api/service/verify-handshake", authenticateServiceman, retiredJobRoute);
  app.post("/api/service/start", authenticateServiceman, retiredJobRoute);
  app.post("/api/service/complete", authenticateServiceman, retiredJobRoute);

  // ==================== USER APP ROUTES ====================

  // Create service request with booking charge (₹99 default, dynamic from config)
  /**
   * Who the customer can choose for this booking: partner businesses serving
   * the address that take the service (with their customers' rating), and
   * verified UniteFix experts near it. UniteFix's price applies either way.
   */
  app.get("/api/services/provider-options", authenticateToken, async (req: AuthenticatedRequest, res, next) => {
    try {
      const num = (v: unknown) => (v == null || v === '' ? null : Number(v));
      const catalogServiceId = num(req.query.catalogServiceId);
      const pincode = /^\d{6}$/.test(String(req.query.pincode ?? '')) ? String(req.query.pincode) : null;
      const lat = num(req.query.lat), lng = num(req.query.lng);
      const { ProviderChoiceService } = await import("./services/provider-choice.service");
      const data = await ProviderChoiceService.options({
        catalogServiceId: Number.isInteger(catalogServiceId) ? catalogServiceId : null, pincode,
        partnerCode: typeof req.query.partnerCode === 'string' && req.query.partnerCode.trim() ? req.query.partnerCode.trim().slice(0, 24) : null,
        lat: Number.isFinite(lat as number) ? lat : null, lng: Number.isFinite(lng as number) ? lng : null,
      });
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  });

  /**
   * A partner's public card, behind their customer link (/p/:code): name,
   * customers' rating, services, and whether they take bookings now. No
   * login: the link is shared on WhatsApp and visiting cards.
   */
  app.get("/api/public/partners/:code", async (req, res, next) => {
    try {
      const { PartnerLinkService } = await import("./services/partner-link.service");
      const card = await PartnerLinkService.publicCard(req.params.code);
      if (!card) return res.status(404).json({ success: false, message: "No UniteFix partner has this code." });
      res.json({ success: true, data: card });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/create", authenticateToken, requireCompleteProfile, async (req: AuthenticatedRequest, res, next) => {
    try {
      // Catalog service id (distinct from the booking's own serviceId string).
      // Read before the schema parse so it survives, and so it can't be spoofed
      // into serviceRequests columns.
      const catalogServiceId = req.body?.catalogServiceId ? Number(req.body.catalogServiceId) : null;

      // Only the fields a customer sets. The insert schema covers every column
      // (status, providerId, dispatchPartnerId, bookingFeeStatus, ...), and
      // spreading req.body into it let a booking arrive already assigned to an
      // expert, or with any status, before anything was paid.
      const b = req.body ?? {};

      // How this service books (booking-band.service.ts). Recharge and
      // referral services are not booked: they have their own flows, and an
      // older app that tries is told where to go.
      const { BookingBandService } = await import("./services/booking-band.service");
      const band = await BookingBandService.forCatalogService(catalogServiceId);
      if (band.band === 'referral') {
        return res.status(409).json({ success: false, code: 'USE_ENQUIRY', message: 'This service takes a free enquiry, not a booking. Update the UniteFix app to send one.' });
      }
      if (band.band === 'digital_recharge') {
        return res.status(409).json({ success: false, code: 'USE_RECHARGE', message: 'This is recharged in the app, not booked. Open Broadband on the home screen.' });
      }
      // Consultation: a call at a slot the customer picks — the slot is required, an address is not.
      let consultSlot: { date: string; slot: string } | null = null;
      if (band.band === 'consultation') {
        const date = String(b.preferredDate ?? '').trim();
        const slot = String(b.preferredTimeSlot ?? '').trim().slice(0, 40);
        const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
        const last = new Date(Date.now() + 330 * 60_000 + 30 * 86_400_000).toISOString().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || date > last || !slot) {
          return res.status(400).json({ success: false, code: 'NEED_SLOT', message: 'Choose a day (within the next 30 days) and a time for the consultation call.' });
        }
        consultSlot = { date, slot };
      }

      const serviceData = insertServiceRequestSchema.parse({
        serviceType: b.serviceType, brand: b.brand, model: b.model, description: b.description,
        photos: b.photos, customerLocation: b.customerLocation,
        address: consultSlot && !String(b.address ?? '').trim() ? 'Phone consultation' : b.address,
        preferredDate: consultSlot?.date ?? b.preferredDate, preferredTimeSlot: consultSlot?.slot ?? b.preferredTimeSlot, urgency: b.urgency,
        userId: req.user!.userId,
      });

      // Who the customer chose (Book via UniteFix → a partner, or a nearby
      // expert). Checked against what they could have been shown; applied once paid.
      const { ProviderChoiceService, ProviderChoiceError } = await import("./services/provider-choice.service");
      const choice = ProviderChoiceService.parse(b.provider);
      try {
        await ProviderChoiceService.validate(choice, { catalogServiceId, pincode: pinFrom(b), location: typeof b.customerLocation === 'string' ? b.customerLocation : null });
      } catch (e: any) {
        if (e instanceof ProviderChoiceError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
        throw e;
      }

      // FIXED-PRICE CATALOG (v2): if the client picked a catalog service with a
      // set price, freeze the whole bill now. Otherwise fall back to the v1
      // (technician-billed) snapshot so older app builds keep working.
      // How many units this booking covers. Clamped here rather than trusted:
      // the stepper is a client control, and the snapshot written below is
      // immutable once frozen onto the row.
      const quantity = Math.max(1, Math.min(50, Math.floor(Number(req.body?.quantity)) || 1));

      // The booking fee belongs to the service's category (or the platform
      // default when the category sets none). Resolved once, frozen below.
      // Inspect & quote: the inspection fee takes the booking fee's place (it
      // counts towards the bill the same way); the category's booking fee
      // when no inspection fee is set.
      const bookingFee = band.band === 'inspect_quote' && band.inspectionFee != null
        ? Math.max(0, band.inspectionFee)
        : await BillingEngine.resolveBookingFee(await BillingEngine.categoryOfService(catalogServiceId));
      let pricingSnapshot = await BillingEngine.createBookingSnapshot({ bookingFee });
      let catalogTotal: number | null = null;
      let catalogCommission: number | null = null;

      // Partner territory: the pincode decides whose queue the job lands in
      // (and, when the app showed it, the partner's own price).
      const pincode = pinFrom(req.body);
      const routing = await PartnerFieldService.route({ catalogServiceId, pincode, urgency: req.body?.urgency, quotedUnitPrice: req.body?.quotedUnitPrice });

      if (catalogServiceId) {
        const [svc] = await db.select({ basePrice: servicesCatalog.basePrice })
          .from(servicesCatalog).where(eq(servicesCatalog.id, catalogServiceId)).limit(1);
        if (svc && svc.basePrice > 0) {
          pricingSnapshot = await BillingEngine.createCatalogSnapshotForQuantity(routing.unitPrice ?? svc.basePrice, quantity, {
            bookingFee, ...(routing.platformFeePercent != null ? { platformFeePercent: routing.platformFeePercent } : {}),
          });
          if (routing.dispatchPartnerId) {
            pricingSnapshot = { ...pricingSnapshot, payeeType: 'partner', payeePartnerId: routing.dispatchPartnerId, servicedBy: routing.partnerName ?? undefined, nationalUnitPrice: svc.basePrice };
          }
          catalogTotal = pricingSnapshot.grossTotal ?? svc.basePrice;
          catalogCommission = Math.round(pricingSnapshot.platformFee ?? 0);
        }
      }
      // Booking fee 0 on a priced service: the customer pays it all now.
      pricingSnapshot = BillingEngine.applyPrepay(pricingSnapshot);
      const dueNow = BillingEngine.amountDueAtBooking(pricingSnapshot);

      const service = await storage.createServiceRequest({
        ...serviceData,
        catalogServiceId: catalogServiceId ?? undefined,
        bookingFee: pricingSnapshot.bookingFee,
        bookingFeeStatus: dueNow === 0 ? 'paid' : 'pending',
      });

      // Write the frozen snapshot to the service_requests row. For a catalog
      // booking, the total and commission are known now.
      await db.update(serviceRequests)
        .set({
          pricingSnapshot: pricingSnapshot as any,
          quantity,
          pincode,
          chosenProviderType: choice.type,
          chosenPartnerId: choice.type === 'partner' ? choice.id : null,
          chosenExpertId: choice.type === 'expert' ? choice.id : null,
          chosenVia: choice.type === 'partner' ? (choice.code ? 'code' : 'list') : null,
          bookingBand: band.band,
          ...(routing.dispatchPartnerId ? { dispatchPartnerId: routing.dispatchPartnerId, dispatchMode: routing.dispatchMode, slaAssignBy: routing.slaAssignBy } : {}),
          ...(catalogTotal !== null ? { totalAmount: catalogTotal } : {}),
          ...(catalogCommission !== null ? { commissionAmount: catalogCommission } : {}),
        })
        .where(eq(serviceRequests.id, service.id));

      // Attempt to create Razorpay booking charge order using frozen fee
      let paymentInfo = null;
      if (dueNow > 0) {
        try {
          const keyId = process.env.RAZORPAY_KEY_ID;
          const keySecret = process.env.RAZORPAY_KEY_SECRET;
          const { AppPay } = await import('./services/app-pay.service');

          if (AppPay.useCashfree(req, 'app_bookings')) {
            // App 1.0.42+ with Cashfree on: the same order, at Cashfree (recorded by AppPay).
            const cashfree = await AppPay.createOrder({
              kind: 'booking', amountPaise: Math.round(dueNow * 100), customer: { id: req.user!.userId }, link: { serviceRequestId: service.id },
              notes: { service_request_id: service.id.toString(), customer_id: req.user!.userId.toString(), payment_type: 'booking_charge',
                ...(pricingSnapshot.prepaid ? { prepaid: 'full_amount' } : {}) },
            });
            paymentInfo = { provider: 'cashfree', cashfree, amount: dueNow, prepaid: !!pricingSnapshot.prepaid, currency: 'INR' } as any;
            logger.info(`[BOOKING] Cashfree order ${cashfree.orderId} created for service ${service.id}, amount: ₹${dueNow}`);
          } else if (keyId && keySecret) {
            const Razorpay = (await import('razorpay')).default;
            const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });

            const amountInPaise = Math.round(dueNow * 100);

            const order = await razorpay.orders.create({
              amount: amountInPaise,
              currency: 'INR',
              receipt: `booking_${service.id}_${Date.now()}`,
              notes: {
                service_request_id: service.id.toString(),
                customer_id: req.user!.userId.toString(),
                payment_type: 'booking_charge',
                ...(pricingSnapshot.prepaid ? { prepaid: 'full_amount' } : {}),
              },
            });

            paymentInfo = {
              razorpayOrderId: order.id,
              razorpayKeyId: keyId,
              amount: dueNow,
              prepaid: !!pricingSnapshot.prepaid,
              currency: 'INR',
            };

            // Record booking payment in payment_transactions via Drizzle ORM
            await PaymentTrackingService.recordPaymentEvent({
              serviceRequestId: service.id,
              razorpayOrderId: order.id,
              amount: amountInPaise, // stored as paise
              currency: 'INR',
              eventType: 'order_created',
              status: 'pending',
              metadata: { paymentType: 'booking_charge', customerId: req.user!.userId },
            });

            logger.info(`[BOOKING] Razorpay order ${order.id} created for service ${service.id}, amount: ₹${dueNow}${pricingSnapshot.prepaid ? ' (full price, prepaid)' : ''}`);
          } else if (!IS_PRODUCTION) {
            logger.warn(`[BOOKING] Razorpay keys missing. Marking paid (development only).`);
            await db.update(serviceRequests)
              .set({ bookingFeeStatus: 'paid' as any })
              .where(eq(serviceRequests.id, service.id));
            await ProviderChoiceService.applyAfterPayment(service.id).catch(() => {});
            // Treated as paid, so announced as a paid booking would be.
            void BookingNotifications.bookingCreated(service.id);
          } else {
            // Keys missing in production is a configuration fault, not a reason
            // to hand out free bookings.
            await db.delete(serviceRequests).where(eq(serviceRequests.id, service.id));
            logger.error('[BOOKING] Razorpay keys missing in production — booking rejected');
            return res.status(503).json({
              success: false,
              message: 'Payments are temporarily unavailable. Please try again shortly.',
            });
          }
        } catch (payError: any) {
          if (!IS_PRODUCTION) {
            logger.warn(`[BOOKING] Razorpay order failed, marking paid (development only): ${payError.message}`);
            await db.update(serviceRequests)
              .set({ bookingFeeStatus: 'paid' as any })
              .where(eq(serviceRequests.id, service.id));
          } else {
            /**
             * This used to mark the booking PAID and carry on, commented
             * "don't block booking — proceed without payment for dev/testing".
             * In production that turns any Razorpay outage, or a bad key, into
             * free bookings that go straight to dispatch with no money taken —
             * silently, because the customer never sees a payment screen.
             *
             * The draft is removed and the customer is asked to retry, so a
             * failed payment leaves nothing behind.
             */
            await db.delete(serviceRequests).where(eq(serviceRequests.id, service.id));
            logger.error('[BOOKING] Razorpay order creation failed — booking rejected', {
              serviceRequestId: service.id, error: payError.message,
            });
            return res.status(503).json({
              success: false,
              message: 'Could not start the payment. Please try again.',
            });
          }
        }
      } else {
        logger.info(`[BOOKING] Free booking created for service ${service.id}.`);
      }

      /**
       * Only a genuinely FREE booking is announced here.
       *
       * This used to fire unconditionally at creation, which is why the
       * notification arrived the moment the Razorpay sheet opened — before the
       * customer had paid anything, and even if they then abandoned it. For a
       * paid booking the announcement now happens in the payment-verification
       * path, once the fee is confirmed.
       */
      if (dueNow === 0) {
        void BookingNotifications.bookingCreated(service.id);
        // Nothing to pay: the customer's choice applies straight away.
        await ProviderChoiceService.applyAfterPayment(service.id).catch((e: any) => logger.warn(`[CHOICE] apply failed: ${e?.message}`));
      }

      res.status(201).json({
        success: true,
        data: service,
        payment: paymentInfo,
      });
    } catch (error) {
      next(error);
    }
  });

  // Get user's service requests (with optional pagination + status filter)
  /**
   * Each cancelled booking (and any booking money was refunded on) carries
   * `refund`: where the customer's money stands, so the app says the truth
   * instead of "your booking fee has been refunded" on every cancellation.
   * A failure here never breaks the list.
   */
  async function withRefundStatus<T extends { id: number; status: any }>(rows: T[]): Promise<Array<T & { refund?: unknown }>> {
    try {
      const { RefundStatusService } = await import("./services/refund-status.service");
      const map = await RefundStatusService.forBookings(rows as any);
      return rows.map((r) => (map.has(r.id) ? { ...r, refund: map.get(r.id) } : r));
    } catch (err: any) {
      logger.warn(`[REFUND] status lookup failed: ${err.message}`);
      return rows;
    }
  }

  app.get("/api/services/my-requests", authenticateToken, async (req: AuthenticatedRequest, res, next) => {
    try {
      const statusFilter = req.query.status as 'active' | 'past' | undefined;
      const page = parseInt(req.query.page as string) || 1;
      const limit = Math.min(parseInt(req.query.limit as string) || 15, 50); // Cap at 50

      // If pagination params are provided, use the paginated method
      if (statusFilter || req.query.page || req.query.limit) {
        const result = await storage.getUserServiceRequestsPaginated(
          req.user!.userId,
          statusFilter || 'all',
          page,
          limit,
        );
        const totalPages = Math.ceil(result.total / limit);
        return res.json({
          success: true,
          data: result.data,
          pagination: {
            page,
            limit,
            total: result.total,
            pages: totalPages,
            hasMore: page < totalPages,
          },
        });
      }

      // Backwards compat: no query params → return all (legacy behavior)
      const services = await storage.getUserServiceRequests(req.user!.userId);
      res.json({ success: true, data: await withRefundStatus(services) });
    } catch (error) {
      next(error);
    }
  });

  // Cancel service (before partner assignment only)
  app.post("/api/services/:id/cancel", authenticateToken, async (req: AuthenticatedRequest, res, next) => {
    try {
      const service = await storage.getServiceRequest(parseInt(req.params.id));

      const isAdmin = req.user!.role === 'admin';

      if (!service || (service.userId !== req.user!.userId && !isAdmin)) {
        return res.status(404).json({ success: false, message: "Service not found" });
      }

      // Allow cancellation only from 'created' state for users. Admins can cancel anytime before completion.
      const cancellableStates = ['created'];
      if (!isAdmin && !cancellableStates.includes(service.status)) {
        return res.status(400).json({
          success: false,
          message: "Cannot cancel after a service expert has been assigned. Please contact support.",
          data: {
            whatsappLink: supportWhatsAppLink(`Booking #${service.id}: I need to cancel`),
          },
        });
      }

      if (isAdmin && service.status === 'completed') {
        return res.status(400).json({ success: false, message: "Cannot cancel a completed service." });
      }

      /**
       * Unpaid bookings are CANCELLED, not deleted.
       *
       * This used to hard-delete the row, and nine tables carry a NO ACTION
       * foreign key to service_requests — payment_transactions among them. The
       * Razorpay order-creation step writes an 'order_created' row against the
       * booking, so by the time a customer backs out of the payment sheet there
       * is already a child row referencing it. The delete then failed with a
       * foreign key violation, the endpoint returned 500, and the app rolled its
       * optimistic update back: the booking reappeared and cancelling looked
       * like it had done nothing at all.
       *
       * Marking it cancelled is terminal, so it leaves the active list, keeps
       * the payment trail intact, and cannot lose a race with any of those nine
       * tables.
       */
      /**
       * The cancel is a CLAIM, made in the database: the row changes only if it is
       * still in the state this request was judged against. The status was read
       * at the top of the handler and written at the bottom; in between, staff
       * could assign an expert (or the customer cancel twice), and the write —
       * keyed on the id alone — then cancelled a booking an expert was already
       * on the way to, or refunded the same fee again.
       */
      const claimWhere = isAdmin
          ? and(eq(serviceRequests.id, service.id), sql`${serviceRequests.status} NOT IN ('completed', 'cancelled')`)
          : and(eq(serviceRequests.id, service.id), eq(serviceRequests.status, 'created'));
      const claimedElsewhere = () => res.status(409).json({
          success: false,
          message: "This booking has just changed — an expert may have been assigned. Refresh and try again, or contact support.",
      });

      if (service.status === 'created' && service.bookingFeeStatus === 'pending') {
          const [cancelled] = await db.update(serviceRequests)
              .set({ status: 'cancelled', updatedAt: new Date() })
              .where(claimWhere)
              .returning();
          if (!cancelled) return claimedElsewhere();
          return res.json({
              success: true,
              message: "Booking cancelled successfully",
              data: cancelled,
          });
      }

      // Claim it first: no refund is started for a booking someone else has just changed.
      const [claimed] = await db.update(serviceRequests)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(claimWhere)
          .returning({ id: serviceRequests.id });
      if (!claimed) return claimedElsewhere();

      // Refund the booking fee whenever it was actually collected — for CUSTOMER
      // cancellations too, not just admin ones. Per AI_CONTEXT §3.D a customer
      // cancelling from CREATED is entitled to a full booking-fee refund, but this
      // route previously attempted a refund only when `isAdmin`, so every customer
      // cancellation silently kept the money.
      let refundInitiated = false;
      let refundedAmount = 0;
      let refundFailed = false;

      /**
       * "Paid" does not prove money moved. Until the Razorpay bypass was closed,
       * a failed payment marked the booking paid anyway — so a booking can be
       * flagged paid with no captured transaction behind it. Attempting a refund
       * on one of those fails, and the customer is then told their "refund needs
       * manual processing", which is alarming and untrue.
       */
      const [{ captured }] = await db
        .select({ captured: count() })
        .from(paymentTransactions)
        .where(and(
          eq(paymentTransactions.serviceRequestId, service.id),
          eq(paymentTransactions.status, 'captured' as any),
        ));

      if (service.bookingFeeStatus === 'paid' && captured === 0) {
          logger.warn(
              `[CANCEL] Booking ${service.id} is marked paid but has no captured payment — cancelling without a refund`,
          );
      }

      if (service.bookingFeeStatus === 'paid' && captured > 0) {
          try {
              const refund = await PaymentService.refundBookingCharge(service.id);
              refundInitiated = true;
              refundedAmount = refund.amountRupees;
              if (!refund.alreadyRefunded) void BookingNotifications.refundStarted(service.id, refundedAmount);
              logger.info(
                  `[CANCEL] Booking ${service.id} cancelled by ${isAdmin ? 'admin' : 'customer'} + ₹${refundedAmount} refunded`,
              );
          } catch (refundErr: any) {
              // Leave bookingFeeStatus as 'paid' so the outstanding refund stays
              // visible for manual reconciliation rather than being marked done.
              refundFailed = true;
              logger.error(
                  `[CANCEL] REFUND FAILED for booking ${service.id} — manual refund required: ${refundErr.message}`,
              );
          }
      }

      // 'refunded' is written only when Razorpay actually accepted the refund.
      const [updated] = await db.update(serviceRequests).set({
          status: 'cancelled',
          bookingFeeStatus: refundInitiated ? 'refunded' : service.bookingFeeStatus,
          updatedAt: new Date()
      }).where(eq(serviceRequests.id, service.id)).returning();

      const message = refundInitiated
          ? `Service cancelled. ₹${refundedAmount} will be credited within 5-7 business days.`
          : refundFailed
              ? "Service cancelled. Your refund needs manual processing — our team will contact you shortly."
              : "Service cancelled successfully.";

      // Only matters when an expert was already assigned — otherwise this is a
      // no-op, since bookingCancelled targets the expert.
      void BookingNotifications.bookingCancelled(service.id, req.body?.reason);

      res.json({
          success: true,
          message,
          data: { ...updated, refundInitiated, refundedAmount },
      });
    } catch (error) {
      next(error);
    }
  });

  // ==================== PRODUCTS & ORDERS ====================

  // Get products with pagination
  app.get("/api/products/list", async (req, res, next) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const category = req.query.category as string;

      let products;
      if (category) {
        products = await storage.getProductsByCategory(category);
      } else {
        products = await storage.getAllProducts();
      }

      const result = paginate(products, page, limit);
      res.json({ success: true, data: result.data, pagination: result.pagination });
    } catch (error) {
      next(error);
    }
  });

  // Get all orders (admin)
  // Registered here AND in admin.routes.ts; this one wins because routes.ts runs
  // first. Both now use the same list contract via AdminOrderManager, so which
  // one Express picks no longer changes the response shape.
  // Also drops a full-table read: it previously fetched every order and sliced
  // the array in memory.
  app.get("/api/admin/orders", async (req, res, next) => {
    try {
      const listOptions = { defaultSort: 'createdAt', sortable: AdminOrderManager.SORTABLE };
      const params = parseListParams(req.query, listOptions);
      const status = req.query.status as string | undefined;

      const result = await AdminOrderManager.getOrders(
        status && status !== 'all' ? status : undefined,
        params.page,
        params.limit,
        {
          q: params.q || undefined,
          from: params.from,
          to: params.to,
          orderBy: buildOrderBy(params, listOptions),
        },
      );

      res.json({
        success: true,
        data: result.orders,
        pagination: paginationMeta(params, result.total),
      });
    } catch (error) {
      next(error);
    }
  });

  // Get recent orders
  app.get("/api/admin/orders/recent", async (req, res, next) => {
    try {
      const limit = parseInt(req.query.limit as string) || 5;
      const orders = await storage.getRecentOrders(limit);
      res.json(orders);
    } catch (error) {
      next(error);
    }
  });

  // Update order status
  app.patch("/api/admin/orders/:id/status", async (req, res, next) => {
    try {
      const { status } = req.body;
      const order = await storage.updateProductOrderStatus(parseInt(req.params.id), status);

      if (!order) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }

      res.json({ success: true, data: order });
    } catch (error) {
      next(error);
    }
  });

  /**
   * Product ordering is PAUSED (the app's Shop tab shows "Coming soon"), and
   * until now only the app knew: these routes still took orders from anyone
   * who called them — with no payment at all, for any quantity including a
   * negative one — and /api/shop/create-order (payment.routes.ts) charged
   * whatever amount the caller named.
   *
   * They answer 503 until SHOP_ORDERING_ENABLED=1 is set. Before that switch
   * is turned on, the order must be tied to a verified payment for the total
   * the SERVER works out — the amount below is computed here, but nothing
   * checks that it was paid. Reading the cart and the catalogue stays open.
   */
  const shopPaused = (_req: Request, res: Response, next: NextFunction) => {
    if (process.env.SHOP_ORDERING_ENABLED === '1') return next();
    res.status(503).json({
      success: false,
      code: 'SHOP_PAUSED',
      message: 'Product ordering is not open yet. It will be back soon.',
    });
  };

  // Place order
  app.post("/api/orders/place", authenticateToken, shopPaused, requireCompleteProfile, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { products, address, deliveryLat, deliveryLong } = req.body;
      // Whole, positive quantities of real products only. A negative quantity
      // used to subtract from the total.
      const validItems = Array.isArray(products) && products.length > 0 && products.length <= 50
        && products.every((p: any) => Number.isInteger(Number(p?.productId)) && Number(p.productId) > 0
          && Number.isInteger(p?.quantity) && p.quantity >= 1 && p.quantity <= 99);
      if (!validItems) {
        return res.status(400).json({ success: false, message: 'Send between 1 and 50 products, each with a quantity from 1 to 99.' });
      }
      // Partner listings go through the store checkout, which splits, invoices and settles them.
      const { MarketplaceService } = await import("./services/marketplace.service");
      if (Array.isArray(products) && await MarketplaceService.hasPartnerItems(products.map((p: any) => Number(p.productId)).filter(Boolean))) {
        return res.status(409).json({ success: false, code: 'USE_STORE_CHECKOUT', message: 'Items from partner sellers check out through the store checkout. Please update the app.' });
      }

      // Calculate total
      let totalAmount = 0;
      for (const item of products) {
        const product = await storage.getProduct(item.productId);
        if (product) {
          totalAmount += product.price * item.quantity;
        }
      }

      const order = await storage.createProductOrder({
        userId: req.user!.userId,
        products,
        totalAmount,
        address,
        deliveryLat,
        deliveryLong
      });

      // Clear cart
      await storage.clearCart(req.user!.userId);

      res.status(201).json({ success: true, data: order });
    } catch (error) {
      next(error);
    }
  });

  // Cart endpoints
  app.get("/api/cart", authenticateToken, async (req: AuthenticatedRequest, res, next) => {
    try {
      const items = await storage.getCartItems(req.user!.userId);
      res.json({ success: true, data: items });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/cart/add", authenticateToken, shopPaused, async (req: AuthenticatedRequest, res, next) => {
    try {
      const productId = Number(req.body?.productId);
      const quantity = req.body?.quantity === undefined ? 1 : Number(req.body.quantity);
      if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        return res.status(400).json({ success: false, message: 'Choose a product and a quantity from 1 to 99.' });
      }
      const item = await storage.addToCart({
        userId: req.user!.userId,
        productId,
        quantity,
      });
      res.status(201).json({ success: true, data: item });
    } catch (error) {
      next(error);
    }
  });

  // Not paused: taking something OUT of a cart is always allowed. Scoped to the
  // caller — this used to delete whichever cart row had the id in the URL,
  // whoever it belonged to.
  app.delete("/api/cart/:id", authenticateToken, async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = parseInt(req.params.id);
      if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Invalid cart item.' });
      await storage.removeFromCart(id, req.user!.userId);
      res.json({ success: true, message: "Item removed" });
    } catch (error) {
      next(error);
    }
  });

  // ==================== INVOICES ====================

  app.get("/api/admin/invoices/all", async (req, res, next) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      const invoices = await storage.getAllInvoices();
      const serviceRequestIds = invoices
        .map(i => i.serviceRequestId)
        .filter((id): id is number => id !== null);

      let payments: any[] = [];
      if (serviceRequestIds.length > 0) {
        payments = await db.select({
          serviceRequestId: paymentTransactions.serviceRequestId,
          status: paymentTransactions.status,
          razorpayPaymentId: paymentTransactions.razorpayPaymentId,
        })
        .from(paymentTransactions)
        .where(inArray(paymentTransactions.serviceRequestId, serviceRequestIds))
        .orderBy(desc(paymentTransactions.createdAt));
      }

      const enrichedInvoices = invoices.map(inv => {
        const tx = payments.find(p => p.serviceRequestId === inv.serviceRequestId);
        return {
          ...inv,
          paymentStatus: tx?.status || 'pending',
          razorpayPaymentId: tx?.razorpayPaymentId || null,
        };
      });

      const result = paginate(enrichedInvoices, page, limit);
      res.json({ success: true, data: result.data, pagination: result.pagination });
    } catch (error) {
      next(error);
    }
  });

  const INVOICE_SORTABLE = {
    createdAt: invoicesTable.createdAt,
    invoiceId: invoicesTable.invoiceId,
    totalAmount: invoicesTable.totalAmount,
    baseAmount: invoicesTable.baseAmount,
  };

  app.get("/api/admin/invoices", async (req, res, next) => {
    try {
      const listOptions = { defaultSort: 'createdAt', sortable: INVOICE_SORTABLE };
      const params = parseListParams(req.query, listOptions);

      const conditions: any[] = [];

      if (params.q) {
        const term = `%${params.q}%`;
        conditions.push(or(
          ilike(invoicesTable.invoiceId, term),
          ilike(users.username, term),
          ilike(users.phone, term),
        ));
      }
      conditions.push(...dateRangeConditions(params, invoicesTable.createdAt));

      // 'manual' / 'service' / 'product' — which billing path produced it.
      const source = req.query.source as string | undefined;
      if (source === 'manual') {
        conditions.push(and(isNull(invoicesTable.serviceRequestId), isNull(invoicesTable.productOrderId)));
      } else if (source === 'service') {
        conditions.push(isNotNull(invoicesTable.serviceRequestId));
      } else if (source === 'product') {
        conditions.push(isNotNull(invoicesTable.productOrderId));
      }

      const where = combine(conditions);

      const [{ total }] = await db
        .select({ total: count() })
        .from(invoicesTable)
        .leftJoin(users, eq(users.id, invoicesTable.userId))
        .where(where as any);

      const rows = await db
        .select({ invoice: invoicesTable, customerName: users.username, customerPhone: users.phone })
        .from(invoicesTable)
        .leftJoin(users, eq(users.id, invoicesTable.userId))
        .where(where as any)
        .orderBy(buildOrderBy(params, listOptions))
        .limit(params.limit)
        .offset(params.offset);

      // Payment status only for the page being shown — the old version fetched
      // every invoice and every transaction on every load.
      const serviceRequestIds = rows
        .map(r => r.invoice.serviceRequestId)
        .filter((id): id is number => id !== null);

      let payments: any[] = [];
      if (serviceRequestIds.length > 0) {
        payments = await db.select({
          serviceRequestId: paymentTransactions.serviceRequestId,
          status: paymentTransactions.status,
          razorpayPaymentId: paymentTransactions.razorpayPaymentId,
        })
        .from(paymentTransactions)
        .where(inArray(paymentTransactions.serviceRequestId, serviceRequestIds))
        .orderBy(desc(paymentTransactions.createdAt));
      }

      const data = rows.map(({ invoice, customerName, customerPhone }) => {
        const tx = payments.find(p => p.serviceRequestId === invoice.serviceRequestId);
        const isManual = !invoice.serviceRequestId && !invoice.productOrderId;
        return {
          ...invoice,
          customerName,
          customerPhone,
          source: isManual ? 'manual' : invoice.serviceRequestId ? 'service' : 'product',
          // A manual bill is settled at the counter, so it has no Razorpay
          // transaction and must not be shown as perpetually 'pending'.
          paymentStatus: isManual ? 'paid' : (tx?.status || 'pending'),
          razorpayPaymentId: tx?.razorpayPaymentId || null,
        };
      });

      res.json({ success: true, data, pagination: paginationMeta(params, Number(total)) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/admin/invoices/:id/refund", authenticateAdmin, async (req, res, next) => {
    try {
      const invoiceId = parseInt(req.params.id);
      const invoice = await storage.getInvoice(invoiceId);
      
      if (!invoice) {
        return res.status(404).json({ success: false, message: "Invoice not found" });
      }

      if (!invoice.serviceRequestId) {
        return res.status(400).json({ success: false, message: "Refunds for product orders are not supported yet via this endpoint." });
      }

      const { refunds, totalRefunded } = await PaymentService.refundBookingPayments(
        invoice.serviceRequestId,
        undefined, // Refund full amount captured
        'Admin requested refund via Dashboard'
      );
      void BookingNotifications.refundStarted(invoice.serviceRequestId, totalRefunded);

      res.json({ success: true, refunds, totalRefunded, message: `Successfully refunded ₹${totalRefunded}` });
    } catch (error: any) {
      logger.error(`[ADMIN_REFUND] Error refunding invoice ${req.params.id}: ${error.message}`);
      res.status(500).json({ success: false, message: error.message });
    }
  });

  app.get("/api/admin/invoices/:id", async (req, res, next) => {
    try {
      const invoice = await storage.getInvoice(parseInt(req.params.id));
      if (!invoice) {
        return res.status(404).json({ message: "Invoice not found" });
      }
      res.json(invoice);
    } catch (error) {
      next(error);
    }
  });

  /**
   * GET /api/admin/services/:id/invoice
   * Download the tax invoice PDF for a completed service request.
   *
   * The admin Services page used to open /api/invoices/generate/:id, which never
   * existed — hence the "API endpoint not found" page. This serves the SAME PDF
   * the customer gets (pdfkit, built from the frozen billing snapshot), and
   * generates the invoice on the fly if completion happened before invoicing was
   * wired up. generateInvoice is idempotent, so repeat downloads reuse one row.
   */
  app.get("/api/admin/services/:id/invoice", authenticateAdmin, async (req, res, next) => {
    try {
      const serviceRequestId = parseInt(req.params.id);
      if (isNaN(serviceRequestId)) {
        return res.status(400).json({ success: false, message: "Invalid service id" });
      }

      const [sr] = await db.select().from(serviceRequests)
        .where(eq(serviceRequests.id, serviceRequestId)).limit(1);
      if (!sr) {
        return res.status(404).json({ success: false, message: "Service request not found" });
      }
      if (!sr.totalAmount) {
        return res.status(400).json({
          success: false,
          message: "No invoice yet — this booking's billing has not been completed.",
        });
      }

      // Reuse the existing invoice if present; otherwise create it now (idempotent).
      const { invoiceId } = await PaymentService.generateInvoice(
        serviceRequestId,
        sr.userId,
        sr.providerId as number,
      );

      const invoice = await storage.getInvoiceByInvoiceId(invoiceId);
      if (!invoice) {
        return res.status(500).json({ success: false, message: "Invoice could not be located after generation." });
      }

      const pdfBuffer = await InvoiceGenerator.generatePDF(invoice.id);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename=${invoiceId}.pdf`);
      res.send(pdfBuffer);
    } catch (error) {
      next(error);
    }
  });

  // ==================== PINCODES MANAGEMENT ====================

  app.get("/api/admin/pincodes", async (req, res, next) => {
    try {
      const pincodes = await storage.getAllServiceablePincodes();
      res.json({ success: true, data: pincodes });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/admin/pincodes", async (req, res, next) => {
    try {
      const pincodeData = insertServiceablePincodeSchema.parse(req.body);
      const pincode = await storage.createServiceablePincode(pincodeData);
      res.status(201).json({ success: true, data: pincode });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/admin/pincodes/toggle", async (req, res, next) => {
    try {
      const { pincode } = req.body;
      const result = await storage.togglePincodeStatus(pincode);

      if (!result) {
        return res.status(404).json({ success: false, message: "Pincode not found" });
      }

      res.json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  });

  // Get serviceability status (for PincodeChecker component)
  app.get("/api/customer/check-serviceability", async (req, res, next) => {
    try {
      const pincode = req.query.pincode as string;
      if (!pincode) {
        return res.status(400).json({ success: false, message: "Pincode is required" });
      }
      
      const isServiceable = await storage.isPincodeServiceable(pincode);
      
      logger.debug(`[check-serviceability] pincode ${pincode}: ${isServiceable}`);

      res.json({
        success: true,
        available: isServiceable,
        serviceable: isServiceable, // For compatibility
        pincode,
        message: isServiceable ? "Service available" : "Service not available in your area"
      });
    } catch (error) {
      next(error);
    }
  });

  // Validate pincode (POST version for other flows)
  app.post("/api/validate-pincode", async (req, res, next) => {
    try {
      const { pinCode } = req.body;
      const isServiceable = await storage.isPincodeServiceable(pinCode);

      res.json({
        success: true,
        serviceable: isServiceable, // Match mobile app expectation
        valid: isServiceable,       // Keep for backward compatibility
        message: isServiceable ? "Valid pin code" : "Service not available in your area"
      });
    } catch (error) {
      next(error);
    }
  });

  // ============ CATEGORY -> TECHNICIAN TYPE MAPPING ============
  //
  // Decides which trades are suitable for a booking in a given category, which
  // is what the assignment queue ranks experts on. Mapped per CATEGORY, not per
  // service: services inside a category are worked by the same trades, so
  // per-service rows would be admin busywork with no extra signal.
  //
  // A category with NO rows means "no trade restriction known" and leaves every
  // expert eligible — that is the correct reading for Professional & Property,
  // Transport, Events and Specialized, where no technician type applies.

  /** All categories with their mapped trades, for the admin editor. */
  app.get("/api/admin/category-technician-types", authenticateAdmin, async (req, res, next) => {
    try {
      const rows = await db
        .select({
          categoryId: serviceCategories.id,
          categoryName: serviceCategories.name,
          technicianTypeId: serviceCategoryTechnicianTypes.technicianTypeId,
          technicianTypeName: technicianTypes.name,
        })
        .from(serviceCategories)
        .leftJoin(
          serviceCategoryTechnicianTypes,
          eq(serviceCategoryTechnicianTypes.categoryId, serviceCategories.id),
        )
        .leftJoin(
          technicianTypes,
          eq(technicianTypes.id, serviceCategoryTechnicianTypes.technicianTypeId),
        )
        .orderBy(serviceCategories.sortOrder, serviceCategories.name);

      const byCategory = new Map<number, any>();
      for (const r of rows) {
        if (!byCategory.has(r.categoryId)) {
          byCategory.set(r.categoryId, {
            categoryId: r.categoryId,
            categoryName: r.categoryName,
            technicianTypes: [] as { id: number; name: string }[],
          });
        }
        if (r.technicianTypeId != null) {
          byCategory.get(r.categoryId).technicianTypes.push({
            id: r.technicianTypeId,
            name: r.technicianTypeName,
          });
        }
      }

      res.json({ success: true, data: Array.from(byCategory.values()) });
    } catch (error) {
      next(error);
    }
  });

  /** Trades mapped to one category. */
  app.get("/api/admin/categories/:id/technician-types", authenticateAdmin, async (req, res, next) => {
    try {
      const categoryId = parseInt(req.params.id);
      if (!Number.isInteger(categoryId)) {
        return res.status(400).json({ success: false, message: "Invalid category id" });
      }
      const data = await getCategoryTechnicianTypes(categoryId);
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  });

  /**
   * Replace a category's trade mapping.
   * Sending an empty array is meaningful — it makes the category unrestricted.
   */
  app.put("/api/admin/categories/:id/technician-types", authenticateAdmin, async (req, res, next) => {
    try {
      const categoryId = parseInt(req.params.id);
      if (!Number.isInteger(categoryId)) {
        return res.status(400).json({ success: false, message: "Invalid category id" });
      }

      const [category] = await db
        .select({ id: serviceCategories.id, name: serviceCategories.name })
        .from(serviceCategories)
        .where(eq(serviceCategories.id, categoryId))
        .limit(1);
      if (!category) {
        return res.status(404).json({ success: false, message: "Category not found" });
      }

      const raw = req.body?.technicianTypeIds;
      if (!Array.isArray(raw)) {
        return res.status(400).json({ success: false, message: "technicianTypeIds must be an array" });
      }

      const saved = await setCategoryTechnicianTypes(categoryId, raw.map(Number));

      // recordAudit never throws by design, so no catch is needed here.
      await recordAudit({
        entityType: "service_category",
        entityId: categoryId,
        action: "category_trades_updated",
        changedBy: (req as any).admin?.userId ?? null,
        metadata: { categoryName: category.name, technicianTypeIds: saved },
      });

      const data = await getCategoryTechnicianTypes(categoryId);
      res.json({
        success: true,
        message: saved.length === 0
          ? `${category.name} is now unrestricted — every expert stays eligible`
          : `${category.name} mapped to ${saved.length} trade(s)`,
        data,
      });
    } catch (error) {
      next(error);
    }
  });

  // ==================== DISTRICT ROUTES ====================

  app.get("/api/admin/districts", async (req, res, next) => {
    try {
      const districts = await storage.getAllDistricts();
      res.json(districts);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/admin/districts", async (req, res, next) => {
    try {
      const data = insertDistrictSchema.parse(req.body);
      const district = await storage.createDistrict(data);
      res.status(201).json(district);
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/admin/districts/:id/toggle", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      const { isActive } = req.body;
      const result = await storage.toggleDistrictStatus(id, isActive);
      if (!result) {
        return res.status(404).json({ message: "District not found" });
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/admin/districts/:id", async (req, res, next) => {
    try {
      const id = parseInt(req.params.id);
      await storage.deleteDistrict(id);
      res.sendStatus(204);
    } catch (error: any) {
      if (error.message.includes("Cannot delete")) {
        return res.status(403).json({ message: error.message });
      }
      next(error);
    }
  });

  // Backward compatibility for locations
  app.get("/api/admin/locations", async (req, res, next) => {
    try {
      const pincodes = await storage.getAllServiceablePincodes();
      res.json(pincodes);
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/admin/locations/:pinCode/toggle", async (req, res, next) => {
    try {
      const { isActive } = req.body;
      // togglePincodeStatus now accepts optional explicit status
      const result = await storage.togglePincodeStatus(req.params.pinCode, isActive);
      if (!result) {
        return res.status(404).json({ message: "Pincode not found" });
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/admin/locations/:pinCode", async (req, res, next) => {
    try {
      const data = insertServiceablePincodeSchema.partial().parse(req.body);
      const result = await storage.updateServiceablePincode(req.params.pinCode, data);
      if (!result) {
        return res.status(404).json({ message: "Pincode not found" });
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Create new location (serviceable pincode)
  app.post("/api/admin/locations", async (req, res, next) => {
    try {
      const data = insertServiceablePincodeSchema.parse(req.body);

      // Check if already exists
      const existing = await storage.getServiceablePincode(data.pincode);
      if (existing) {
        return res.status(409).json({ message: "Pincode already exists" });
      }

      const location = await storage.createServiceablePincode(data);
      res.status(201).json(location);
    } catch (error) {
      next(error);
    }
  });

  // Get location statistics
  app.get("/api/admin/location-stats", async (req, res, next) => {
    try {
      const pincodes = await storage.getAllServiceablePincodes();

      const totalLocations = pincodes.length;
      const activeLocations = pincodes.filter(p => p.isActive).length;
      const inactiveLocations = totalLocations - activeLocations;

      // Count unique districts
      const districts = new Set(pincodes.map(p => p.district));
      const districtsCovered = districts.size;

      res.json({
        totalLocations,
        activeLocations,
        inactiveLocations,
        districtsCovered
      });
    } catch (error) {
      next(error);
    }
  });

  // ==================== OTP ROUTES ====================

  /**
   * REMOVED: POST /api/otp/send and POST /api/otp/verify.
   *
   * /send needed no login, stored a code for ANY phone or email under ANY
   * purpose the caller named, and returned that code in its response ("for
   * simulator/testing purposes"). Asking for purpose "password_reset" or
   * "fallback_login" for someone else and reading the code back was a
   * complete account takeover. /verify let the same caller test codes.
   *
   * Nothing calls them: the app signs in through /api/auth/truecaller/* and
   * /api/auth/fallback/*, which create and check their own codes and only ever
   * deliver them out of band.
   */

  // REMOVED: POST /api/utils/generate-code. Public, unused by any client, and it only
  // made a random four-digit number — nothing a server should hand out on request.

  // ==================== DEVICE TOKEN ALIASES ====================
  // Legacy paths, kept for app builds already in the field. The canonical routes
  // are /api/notifications/register-token and /unregister-token in
  // notification.routes.ts — new clients should use those.

  // authenticateAny, not authenticateToken — the latter is customer-only and
  // 403'd every service expert trying to register their device.
  app.post("/api/notifications/register", authenticateAny, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { token, platform } = req.body;
      if (!token) {
        return res.status(400).json({ success: false, message: "Device token is required" });
      }

      // Expo push tokens are routed by Expo's service, not FCM — storing one
      // guarantees every later send to that device fails. Reject it loudly.
      if (/^Expo(nent)?PushToken\[/i.test(token)) {
        return res.status(400).json({
          success: false,
          message: "Expo push tokens are not supported. Send the native FCM token instead.",
        });
      }

      await storage.addDeviceToken(req.user!.userId, token, platform || 'unknown');
      res.json({ success: true, message: "Device registered for notifications" });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/notifications/unregister", authenticateAny, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { token } = req.body;
      if (!token) {
        return res.status(400).json({ success: false, message: "Token required" });
      }

      await storage.removeDeviceToken(req.user!.userId, token);
      res.json({ success: true, message: "Device unregistered" });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/serviceman/requests/:id/accept", authenticateServiceman, async (req: AuthenticatedRequest, res, next) => {
    try {
      const serviceId = parseInt(req.params.id);
      const userId = req.user?.userId;
      if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });

      // Verify the provider is assigned to this service
      const provider = await storage.getServiceProviderByUserId(userId);
      if (!provider) return res.status(404).json({ success: false, message: "Provider not found" });

      const service = await storage.getServiceRequest(serviceId);
      if (!service) return res.status(404).json({ success: false, message: "Service not found" });
      if (service.providerId !== provider.id) {
        return res.status(403).json({ success: false, message: "This service is not assigned to you" });
      }

      // Use state machine: ASSIGNED → ACCEPTED
      const { BookingState } = await import("./business/booking-state-machine");
      const updated = await storage.transitionBookingState(
        serviceId,
        BookingState.ACCEPTED,
        userId,
        { action: 'partner_accepted' }
      );

      // Customer has been waiting to hear the expert is coming.
      void BookingNotifications.expertAccepted(serviceId);

      res.json({ success: true, message: "Service accepted successfully", service: updated });
    } catch (error) {
      next(error);
    }
  });

  // Partner denies an assigned service request (back to pool)
  app.post("/api/serviceman/requests/:id/deny", authenticateServiceman, async (req: AuthenticatedRequest, res, next) => {
    try {
      const serviceId = parseInt(req.params.id);
      const userId = req.user?.userId;
      const { reason } = req.body;
      if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });

      const provider = await storage.getServiceProviderByUserId(userId);
      if (!provider) return res.status(404).json({ success: false, message: "Provider not found" });

      const service = await storage.getServiceRequest(serviceId);
      if (!service) return res.status(404).json({ success: false, message: "Service not found" });
      if (service.providerId !== provider.id) {
        return res.status(403).json({ success: false, message: "This service is not assigned to you" });
      }

      // Reset to CREATED and unassign provider (back to pool)
      const updated = await storage.updateServiceRequest(serviceId, {
        status: 'created',
        providerId: null as any,
        assignedAt: null as any,
      });

      // Log the denial in audit
      await storage.logAuditEvent({
        entityType: 'service_request',
        entityId: serviceId,
        action: 'partner_denied',
        fromState: 'assigned',
        toState: 'created',
        changedBy: userId,
        metadata: { reason, providerId: provider.id, partnerName: provider.fullName || provider.businessName || 'Unknown' },
      });

      // Reassure the customer, and put it back on the admin's radar.
      void BookingNotifications.expertDenied(serviceId, provider.id, reason);

      res.json({ success: true, message: "Service denied. It will be reassigned.", service: updated });
    } catch (error) {
      next(error);
    }
  });

  // ==================== APP VERSION CHECK ====================
  app.get("/api/client/app-version", async (req, res, next) => {
    try {
      const platform = String(req.query.platform ?? 'android') === 'ios' ? 'ios' : 'android';
      // The app compares its own version code with these (see server/lib/app-version.ts).
      res.json({ success: true, data: await appVersionInfo(platform) });
    } catch (error) {
      next(error);
    }
  });

  // ==================== REGISTER MODULAR ROUTES ====================
  // These were previously dead code — now properly connected

  // ==================== ROUTE REGISTRATION ====================
  // Apply Admin Authentication Middleware (skipping login/register)
  // This must be registered BEFORE any admin routes
  
  registerAdminRoutes(app);
  registerAdminManagementRoutes(app); // Administrator roles + enable/disable (super_admin only)
  registerManualBillRoutes(app); // Counter-sale billing for in-house visits
  registerTechnicianTypeRoutes(app); // Expert trade list + admin CRUD
  registerAdminVerificationRoutes(app); // PHASE 6: Employee verification + dispute resolution
  registerAdminWithdrawalRoutes(app);
  registerAdminDbConsoleRoutes(app);
  registerCatalogRoutes(app);
  // PHASE 0: Product ordering halted — Coming Soon (AI_CONTEXT §3.K)
  // registerProductRoutes(app);
  // PHASE 0: Auth OTP removed — Truecaller handles phone auth (AI_CONTEXT §1.3)
  // registerOtpRoutes(app);
  registerClientFeatureRoutes(app);
  // registerSocialAuthRoutes(app); // REMOVED: Social auth deprecated
  registerNotificationRoutes(app);
  registerReturnRoutes(app);
  // registerTruecallerAuthRoutes is already called earlier (see above); calling it
  // twice mounted the same router at /api/auth a second time, so every auth
  // request walked a duplicate set of handlers that could never match.
  registerGeofenceRoutes(app); // PHASE 4: Geofenced booking transitions
  registerBillingRoutes(app); // PHASE 5: Billing submission + cancellation
  registerPartRequestRoutes(app); // Spare parts the customer approves before they are billed
  registerJobProgressRoutes(app); // Continue another day; could not fix (follow-up)
  registerEnquiryRoutes(app); // Referral band: free enquiries to partners, then staff
  registerHomeCardRoutes(app); // Home screen cards: staff schedule the Home Services row by season
  registerTravelRoutes(app); // Travel planner: trips for a quotation, places staff manage
  registerSafetyRoutes(app); // Safety desk: SOS, reports and help on trips and service visits
  registerCallBookingRoutes(app); // Book by call: staff book for a customer on the phone
  registerIntegrationRoutes(app); // Admin → WhatsApp: connect the WhatsApp Cloud API
  registerHubEventsShowcaseRoutes(app); // Events partners: public showcase (photos, Instagram, venues, themes, add-ons) and booking from it
  registerCelebrationsRoutes(app); // Halls, the client booking page, reviews, and staff review of public listings
  registerPortfolioRoutes(app); // Photographers: portfolio (albums, photos, clips, films), dates and shoot requests
  registerAccountDeletionRoutes(app); // Customers and experts ask to delete their account; staff approve or deny
  registerNewsRoutes(app); // Newspapers: media partners publish editions; readers follow, read and share them
  registerAdminSecurityRoutes(app); // Staff security tools: rate-limit report, login locks, sessions
  registerAdminMfaRoutes(app); // Two-step login (TOTP) for website logins
  registerWarrantyRoutes(app); // Spare-part provenance + warranty claims
  registerBusinessPartnerRoutes(app); // Business partners (ISPs, shops, installers) — party model + /api/b2b
  registerPartnerHubRoutes(app); // Partner Hub: apply, onboarding, team, documents (/api/hub, /api/admin/hub)
  registerHubMoneyRoutes(app); // Partner Hub: purchases, money, GST documents, settlements
  registerHubSalesRoutes(app); // Partner Hub: customers, quotations, invoices, GST desk
  registerHubFieldRoutes(app); // Partner Hub: territories, technicians, rates, partner job queue
  registerHubConsultingRoutes(app); // Partner Hub: consulting services, availability, appointments, retainers; public booking
  registerHubEventsRoutes(app); // Partner Hub: events — enquiries, quotations, bookings, advances, vendors; public + app channel
  registerHubTravelRoutes(app); // Travel partners in the Hub: fleet, price requests, assignments; staff link and check fleets
  registerPartnerPlatformRoutes(app); // Partners: identity checks (Cashfree + by hand), payout settings, requests, pay now
  registerPartnerEarningsRoutes(app); // Partner earnings: what UniteFix takes from each kind of partner, for all and per partner
  registerStoreRoutes(app); // Store: catalogue, cart, stock holds, checkout, my orders; staff fulfil UniteFix's own orders
  registerHubStoreRoutes(app); // Partner Hub: selling products — listings, split orders, settlement, reviews (/api/store for customers)
  registerHubAlertsRoutes(app); // Partner Hub: alert feed (bell) and alert preferences
  registerHubPayLinkRoutes(app); // Partner Hub: online payment links for partners' customers (/api/public/pay for the payer)
  registerHubConsignmentRoutes(app); // Partner Hub: consignment stock; admin go-live checklist
  registerSparePartsRoutes(app); // Spare parts catalogue, proposals, stock; technician search + kit
  registerPartsAccessRoutes(app); // Technician deposit + parts access (Razorpay in, Cashfree out)
  registerB2bOrderRoutes(app); // B2B ordering: partner catalogue/orders/tracking + admin fulfilment
  registerUploadRoutes(app); // Image uploads (Cloudinary)
  registerPaymentRoutes(app); // Register Razorpay and webhook routes
  registerFtthRoutes(app); // FTTH Phase 0: operator apply / approve + operator portal auth

  // Apply error handler (must be LAST)
  app.use(errorHandler);

  const httpServer = createServer(app);
  return httpServer;
}
