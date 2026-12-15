import "dotenv/config";
import express, { type Request, Response, NextFunction } from "express";
import helmet from "helmet";
import cors from "cors";
import { registerRoutes } from "./routes";
import { canonicalHost, assetLinks, ownOrigins } from "./lib/public-url";
import { setupVite, serveStatic, log } from "./vite";
import { pool, runStartupMigrations } from "./db";
import logger from "./lib/logger";
import { clientErrorFor } from "./lib/client-errors";
import { webSessionFromCookie } from "./lib/web-session";
import { startBackgroundJobs, stopBackgroundJobs } from "./services/task_queues";
import { requestIdMiddleware } from "./middleware/request-id";

const app = express();

const isProduction = process.env.NODE_ENV === 'production';

// Render (and any reverse proxy) terminates TLS and forwards the real client IP
// in X-Forwarded-For. Without this, req.ip is the PROXY's address — identical for
// every user — so express-rate-limit buckets the entire user base together and
// /api/client effectively caps at 60 requests per minute in total. That produced
// intermittent 429s that surfaced as "failed to save address" and blank profile
// forms.
//
// Trust exactly one hop (the platform proxy), not `true`: a permissive setting
// would let a client spoof X-Forwarded-For and evade rate limiting entirely.
app.set('trust proxy', 1);

// Security headers — CSP enabled in production, disabled in dev (Vite needs inline scripts)
app.use(helmet({
  // CSP_FORCE=1 applies the production policy on a local test server too (the
  // Cashfree checkout test), minus upgrade-insecure-requests, which would break http://127.0.0.1.
  contentSecurityPolicy: isProduction || process.env.CSP_FORCE === '1'
    ? {
      useDefaults: true,
      directives: {
        // Helmet's default img-src is ["'self'", "data:"], which blocked every
        // remotely-hosted image in the admin dashboard: Cloudinary avatars and
        // KYC documents, and external product catalog images. They render as
        // broken images in production without this.
        'img-src': ["'self'", 'data:', 'blob:', 'https:'],
        // Partner Hub pays for parts orders with Razorpay web checkout: its
        // script, its payment frame, and the calls the frame makes back.
        // Readers without the app (iPhone, computer) sign in on the news pages
        // with Firebase phone sign-in: its modules, reCAPTCHA and their calls.
        // Cashfree web checkout (partner pay links): sdk.cashfree.com, and its payment frames and calls.
        'script-src': ["'self'", 'https://checkout.razorpay.com', 'https://sdk.cashfree.com', 'https://www.gstatic.com', 'https://www.google.com', 'https://apis.google.com'],
        // Events partners show Instagram posts of their work on their public page.
        // Halls and photographers show video tours and films from YouTube and Vimeo.
        'frame-src': ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com', 'https://*.cashfree.com', 'https://www.instagram.com', 'https://www.youtube-nocookie.com', 'https://www.youtube.com', 'https://player.vimeo.com', 'https://www.google.com', 'https://recaptcha.google.com', 'https://*.firebaseapp.com'],
        // Short clips photographers upload play from Cloudinary.
        'media-src': ["'self'", 'https://res.cloudinary.com', 'data:', 'blob:'],
        // Cashfree's checkout hands the page over to Cashfree by submitting a form there:
        // helmet's default form-action 'self' silently blocked it, so Pay did nothing.
        'form-action': ["'self'", 'https://*.cashfree.com'],
        ...(isProduction ? {} : { 'upgrade-insecure-requests': null }),
        'connect-src': ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com', 'https://*.cashfree.com', 'https://identitytoolkit.googleapis.com', 'https://securetoken.googleapis.com', 'https://www.googleapis.com', 'https://www.google.com'],
      },
    }
    : false,
}));

// CORS — allow admin dashboard + React Native app + public website
const ALLOWED_ORIGINS = [
  "http://localhost:3000",
  "http://localhost:5000",
  "http://localhost:5001",
  "http://localhost:8081", // React Native Metro
  "https://unitefix.com", // static website (register.html calls /api/auth/fallback/*)
  "https://www.unitefix.com",
  "https://admin.unitefix.com", // admin dashboard on its own subdomain
  "https://app.unitefix.com", // Partner Hub, shared links and the API
  ...ownOrigins(),
  "https://unitefix-backend.onrender.com", // the Render URL stays live for the mobile app
  process.env.CLIENT_URL,
].filter(Boolean) as string[];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, Postman, server-to-server)
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("CORS not allowed"));
    }
  },
  credentials: true,
}));

// P2: Request correlation ID — attaches X-Request-Id to every request
app.use(requestIdMiddleware);

// Pages opened on the onrender.com address move to app.unitefix.com /
// admin.unitefix.com once PUBLIC_APP_URL is set; the API stays on both.
app.use(canonicalHost());
app.get("/.well-known/assetlinks.json", assetLinks);

// P0: Body size limit to prevent DoS via large payloads
//
// `verify` stashes the untouched request bytes on the request object. Razorpay
// signs the exact payload it sends, so webhook signature checks MUST hash those
// bytes. Re-serialising with JSON.stringify(req.body) produces different output
// (key order, spacing, unicode escaping, number formatting) and the HMAC can
// never match — which made every webhook fail signature verification with 401.
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buf) => {
    if (buf && buf.length) {
      (req as express.Request).rawBody = Buffer.from(buf);
    }
  },
}));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
// The website's sign-in cookie → Authorization, for calls that prove they come
// from our page (X-CSRF-Token). Before the routes and their rate limits.
app.use(webSessionFromCookie());

// P1: Health check endpoint (before auth/logging middleware)
app.get("/api/health", async (_req: Request, res: Response) => {
  try {
    // Quick DB ping
    const client = await pool.connect();
    await client.query("SELECT 1");
    client.release();
    res.json({
      status: "healthy",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      version: process.env.npm_package_version || "1.0.0",
    });
  } catch (error: any) {
    res.status(503).json({
      status: "unhealthy",
      timestamp: new Date().toISOString(),
      error: error.message,
    });
  }
});

// P1: Google Play Account Deletion Requirement
app.get("/delete-account", (_req: Request, res: Response) => {
  res.send(`
    <html>
      <head>
        <title>Delete Account - UniteFix</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          body { font-family: system-ui, sans-serif; padding: 40px 20px; max-width: 600px; margin: 0 auto; line-height: 1.6; color: #333; }
          h1 { color: #153980; }
          .container { background: #f9f9f9; padding: 30px; border-radius: 12px; border: 1px solid #eee; }
        </style>
      </head>
      <body>
        <div class="container">
          <h1>Request Account Deletion</h1>
          <p>If you would like to permanently delete your UniteFix account and all associated data, please contact our support team.</p>
          <p><strong>Email:</strong> <a href="mailto:support@unitefix.com">support@unitefix.com</a></p>
          <p>Please include your registered phone number in the email. Our team will process your deletion request within 48 hours.</p>
        </div>
      </body>
    </html>
  `);
});

// Request logging middleware
app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api") && path !== "/api/health") {
      const meta: Record<string, any> = {
        requestId: req.requestId,
        method: req.method,
        path,
        status: res.statusCode,
        duration: `${duration}ms`,
      };

      if (res.statusCode >= 400 && capturedJsonResponse) {
        meta.response = capturedJsonResponse;
      }

      if (res.statusCode >= 500) {
        logger.error(`${req.method} ${path} ${res.statusCode}`, meta);
      } else if (res.statusCode >= 400) {
        logger.warn(`${req.method} ${path} ${res.statusCode}`, meta);
      } else {
        logger.info(`${req.method} ${path} ${res.statusCode}`, meta);
      }
    }
  });

  next();
});

(async () => {
  // Ensure DB schema is in sync with latest DDLs on both local and cloud platforms (e.g. Render)
  await runStartupMigrations();

  const server = await registerRoutes(app);

  // Global JSON Error Handler — ALWAYS returns JSON, never HTML
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    // Expected failures that reached here through a bare next(error) are
    // still the caller's problem, not the server's: a body that failed
    // validation, a duplicate key, a row something else still points at.
    // Reporting them as "500 Internal Server Error" in production hid the
    // reason from the person who could fix it (an admin editing a pincode
    // saw "500" for a validation message).
    if (err?.name === 'ZodError' && Array.isArray(err.issues)) {
      const detail = err.issues.map((i: any) => `${i.path?.join('.') || 'body'}: ${i.message}`).join('; ');
      return res.status(400).json({ success: false, message: `Invalid input — ${detail}`, issues: err.issues });
    }
    if (err?.code === '23505') {
      return res.status(409).json({ success: false, message: 'That value already exists.' + (err.detail ? ` ${String(err.detail).replace(/^Key /, '')}` : '') });
    }
    if (err?.code === '23503') {
      return res.status(409).json({ success: false, message: 'Other records still refer to this one; change or remove those first.' + (err.detail ? ` ${err.detail}` : '') });
    }
    // The caller's to fix (a refused upload, malformed JSON, a body too large,
    // a value Postgres can't take such as letters for an id): 4xx, say why.
    const clientErr = clientErrorFor(err);
    if (clientErr) return res.status(clientErr.status).json({ success: false, code: clientErr.code, message: clientErr.message });
    if (typeof err?.message === 'string' && /^Validation Error:/i.test(err.message)) {
      return res.status(400).json({ success: false, message: err.message.replace(/^Validation Error:\s*/i, '') });
    }

    logger.error('Unhandled error', {
      message: err.message,
      stack: isProduction ? undefined : err.stack,
    });

    const status = err.status || err.statusCode || 500;
    const message = isProduction && status === 500
      ? "Internal Server Error"
      : err.message || "Internal Server Error";

    res.status(status).json({
      success: false,
      message: message
    });
  });

  // Catch-all for undefined API routes to return 404 JSON instead of HTML
  app.use("/api/*", (req: Request, res: Response) => {
    res.status(404).json({ success: false, message: "API endpoint not found" });
  });

  // Setup Vite in development, static serving in production
  if (app.get("env") === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const port = process.env.PORT ? parseInt(process.env.PORT) : 3000;
  server.listen(port, "0.0.0.0", () => {
    logger.info(`Server started`, { port, env: process.env.NODE_ENV || 'development' });
    // Start background jobs after server is listening
    startBackgroundJobs();
  });

  // P1: Graceful shutdown — drain connections, close DB pool
  const shutdown = async (signal: string) => {
    logger.info(`${signal} received. Starting graceful shutdown...`);

    // Stop accepting new connections
    server.close(async () => {
      logger.info('HTTP server closed');

      // Stop background jobs
      stopBackgroundJobs();

      try {
        await pool.end();
        logger.info('Database pool closed');
      } catch (err: any) {
        logger.error('Error closing DB pool', { error: err.message });
      }

      process.exit(0);
    });

    // Force shutdown after 30 seconds
    setTimeout(() => {
      logger.error('Graceful shutdown timeout. Forcing exit.');
      process.exit(1);
    }, 30000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
})();
