import { pgTable, text, serial, integer, boolean, timestamp, json, jsonb, doublePrecision, decimal, index, uniqueIndex, pgEnum, varchar, primaryKey } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// Enums for better data integrity
export const userRoleEnum = pgEnum('user_role', ['user', 'admin', 'serviceman', 'business_partner']);
export const verificationStatusEnum = pgEnum('verification_status', ['pending', 'verified', 'rejected', 'suspended']);
export const partsAccessEnum = pgEnum('parts_access', ['none', 'requested', 'active', 'suspended']);
export const withdrawalStatusEnum = pgEnum("withdrawal_status", ["pending", "processing", "completed", "failed", "rejected"]);
// PHASE 2: Updated booking state machine - normalized states
export const serviceStatusEnum = pgEnum('service_status', [
  'created',          // User creates service request, pays ₹99
  'assigned',         // Admin assigns employee
  'accepted',         // Employee accepts, backend generates 6-digit handshakeOtp
  'reached',          // Employee marked arrived, PostGIS validates < 200m
  'in_progress',      // Employee verified handshakeOtp from customer
  'pending_payment',  // Employee submitted bill, waiting on customer to pay
  'completed',        // Final Razorpay transaction successful
  'cancelled',        // Customer cancelled (only from CREATED)
  'disputed'          // Dispute raised (from IN_PROGRESS, PENDING_PAYMENT, or COMPLETED)
]);
export const serviceItemStatusEnum = pgEnum('service_item_status', [
  'ACTIVE',
  'COMING_SOON',
  'DISABLED',
  'MAINTENANCE'
]);
export const orderStatusEnum = pgEnum('order_status', [
  'placed',              // Customer placed order
  'confirmed',           // Admin/system confirmed
  'shipped',             // Handed to Delhivery
  'in_transit',          // In transit
  'out_for_delivery',    // Out for delivery
  'delivered',           // Delivered to customer
  'return_requested',    // Customer requested return (within 1 day)
  'return_approved',     // Admin approved return
  'return_rejected',     // Admin rejected return
  'return_shipped',      // Customer shipped return
  'return_received',     // Warehouse received return
  'exchange_requested',  // Customer requested exchange (within 1 day)
  'exchange_approved',   // Admin approved exchange
  'exchange_shipped',    // Replacement shipped
  'refund_initiated',    // Razorpay refund initiated
  'refunded',            // Refund completed
  'completed',           // Final state (no action needed)
  'cancelled',           // Cancelled before delivery
]);
// PHASE 10: Return/Exchange enums
export const returnReasonEnum = pgEnum('return_reason', [
  'defective', 'wrong_item', 'not_as_described', 'size_issue', 'changed_mind', 'other'
]);
export const returnTypeEnum = pgEnum('return_type', ['return', 'exchange']);
export const returnStatusEnum = pgEnum('return_status', [
  'requested', 'approved', 'rejected', 'shipped', 'received', 'refund_initiated', 'refunded', 'exchanged', 'closed'
]);
// PHASE 10: Payment tracking enums
export const paymentEventTypeEnum = pgEnum('payment_event_type', [
  'order_created', 'payment_captured', 'payment_failed', 'refund_initiated', 'refund_processed', 'refund_failed'
]);
export const paymentStatusEnum = pgEnum('payment_status', ['pending', 'captured', 'failed', 'refunded']);
export const refundStatusEnum = pgEnum('refund_status', ['initiated', 'processed', 'failed']);
// PHASE 3: Wallet transaction types (ledger-based events)
export const walletTransactionTypeEnum = pgEnum('wallet_transaction_type', [
  'hold_credit',          // Earnings credited to HOLD on service completion
  'release',              // HOLD → AVAILABLE after dispute window
  'withdraw_bank',        // AVAILABLE → WITHDRAWN (bank transfer)
  'withdraw_upi',         // AVAILABLE → WITHDRAWN (UPI)
  'refund',               // Reverse hold_credit
  'adjustment',           // Manual admin adjustment
  'commission_deduction', // Platform commission
  'dispute_hold',         // Released earning put back on hold when a dispute is opened (dispute-outcome.service.ts)
  'dispute_release',      // Held earning released when a dispute is settled
  'dispute_takeback',     // Held earning taken back for a refund to the customer
]);
// PHASE 3: Inventory transaction types
export const inventoryTransactionTypeEnum = pgEnum('inventory_transaction_type', [
  'consumption',  // Used during service
  'restock',      // New stock added
  'adjustment',   // Manual stock adjustment
  'return',       // Returned from service (refund scenario)
]);
export const transactionTypeEnum = pgEnum('transaction_type', ['credit', 'debit', 'commission', 'refund', 'topup']);
export const bookingFeeStatusEnum = pgEnum('booking_fee_status', ['pending', 'paid', 'refunded']);
// PHASE 7: Support ticket enums
export const ticketStatusEnum = pgEnum('ticket_status', ['open', 'in_progress', 'escalated', 'resolved', 'closed']);
export const ticketPriorityEnum = pgEnum('ticket_priority', ['low', 'medium', 'high', 'urgent']);
export const ticketCategoryEnum = pgEnum('ticket_category', ['service', 'product', 'payment', 'general']);
// PHASE 5: Shipment status enum
export const shipmentStatusEnum = pgEnum('shipment_status', ['created', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'returned']);
// PHASE 8: Payment method + service value tier
export const paymentMethodEnum = pgEnum('payment_method', ['online', 'cash', 'pending']);
export const serviceValueTierEnum = pgEnum('service_value_tier', ['standard', 'high_value']);

// Users table - handles all user types
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  phone: text("phone").unique(),
  email: text("email"),
  password: text("password"),              // Nullable: Truecaller users authenticate via phone
  username: text("username"),
  profilePicture: text("profile_picture"), // CDN URL for avatar
  role: userRoleEnum("role").notNull().default('user'),
  referralCode: text("referral_code").unique(),
  referredById: integer("referred_by_id"),
  homeAddress: text("home_address"),
  pinCode: text("pin_code"),
  // People to alert when this user presses SOS: [{ name, phone }], at most 2.
  emergencyContacts: jsonb("emergency_contacts").default([]),
  // Auth verification fields
  truecallerId: text("truecaller_id").unique(),  // Truecaller OAuth identity
  phoneVerified: boolean("phone_verified").default(false),
  emailVerified: boolean("email_verified").default(false),
  isVerified: boolean("is_verified").default(false),
  isActive: boolean("is_active").default(true),
  deletedAt: timestamp("deleted_at"), // Soft delete
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  phoneIdx: index("users_phone_idx").on(table.phone),
  emailIdx: uniqueIndex("users_email_idx").on(table.email),
  roleIdx: index("users_role_idx").on(table.role),
  referralCodeIdx: uniqueIndex("users_referral_code_idx").on(table.referralCode),
  truecallerIdx: uniqueIndex("users_truecaller_id_idx").on(table.truecallerId),
}));

// Customers table — role-specific profile for users (role = 'user')
export const customers = pgTable("customers", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().unique().references(() => users.id),
  fullName: text("full_name"),
  dateOfBirth: text("date_of_birth"),
  gender: text("gender"),              // 'male', 'female', 'other'
  alternatePhone: text("alternate_phone"),
  preferredLanguage: text("preferred_language").default('en'),
  loyaltyPoints: integer("loyalty_points").default(0),
  totalBookings: integer("total_bookings").default(0),
  totalSpent: decimal("total_spent", { precision: 12, scale: 2 }).default('0.00'),
  savedAddresses: jsonb("saved_addresses"), // [{ label, address, lat, long, pinCode }]
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  userIdx: uniqueIndex("customers_user_id_idx").on(table.userId),
}));

// Employees table — UNIFIED partner profile (role = 'serviceman')
// PHASE 1: Consolidated from employees + serviceProviders (AI_CONTEXT §1.1)
export const employees = pgTable("employees", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().unique().references(() => users.id),
  fullName: text("full_name"),
  dateOfBirth: text("date_of_birth"),
  gender: text("gender"),
  // KYC Documents
  aadhaarNumber: text("aadhaar_number"),
  // Encrypted copies + lookup fingerprints (security 3.1; server/lib/pii-box.ts). Filled by PiiSeal.
  aadhaarNumberEnc: text("aadhaar_number_enc"),
  aadhaarNumberHash: text("aadhaar_number_hash"),
  // Aadhaar is kept as its last four digits only (security 3.1); the full number goes in stage 3.
  aadhaarLast4: text("aadhaar_last4"),
  panNumber: text("pan_number"),
  panNumberEnc: text("pan_number_enc"),
  panNumberHash: text("pan_number_hash"),
  aadhaarDocUrl: text("aadhaar_doc_url"),
  panDocUrl: text("pan_doc_url"),
  profilePhotoUrl: text("profile_photo_url"),
  // Professional Info
  experienceYears: integer("experience_years").default(0),
  qualifications: text("qualifications"),
  emergencyContact: text("emergency_contact"),
  // Banking
  bankAccountNumber: text("bank_account_number"),
  bankAccountNumberEnc: text("bank_account_number_enc"),
  bankAccountNumberHash: text("bank_account_number_hash"),
  bankIfsc: text("bank_ifsc"),
  bankName: text("bank_name"),
  upiId: text("upi_id"),
  // Was this UPI id actually checked against the PSP, and whose name came back?
  //
  // Without these, "verified" and "nobody ever checked" look identical, and an
  // admin making a manual payout has no way to tell whether they are sending
  // money to a string somebody validated or one somebody typed. Null means
  // unchecked — never assume it means invalid.
  upiVerifiedAt: timestamp("upi_verified_at"),
  upiVerifiedName: text("upi_verified_name"),
  /** Last change of UPI or bank details (not the first time they were set): payouts wait 24 h after it (PayoutGuard). */
  payoutDetailsChangedAt: timestamp("payout_details_changed_at"),
  // Verification
  documentVerificationStatus: verificationStatusEnum("document_verification_status").notNull().default('pending'),
  documentVerifiedAt: timestamp("document_verified_at"),
  documentVerifiedBy: integer("document_verified_by"),
  adminRemarks: text("admin_remarks"),
  // RazorpayX payouts — retired September 2026 (RazorpayX does not open current
  // accounts in this region). Columns kept so existing rows are untouched; new
  // payouts go through Cashfree below.
  razorpayContactId: text("razorpay_contact_id"),
  razorpayFundAccountId: text("razorpay_fund_account_id"),
  // Cashfree Payouts. The beneficiary registered for this partner — null means
  // automated payout has never been set up, which is what the admin dialog
  // reads to decide between an automatic transfer and a manual one.
  cashfreeBeneId: text("cashfree_bene_id"),
  // Spare parts from UniteFix stock. Not a boolean: 'requested' is the state
  // between paying the deposit and being approved, and 'suspended' is what a
  // drawn-down deposit produces without deleting anything.
  partsAccess: partsAccessEnum("parts_access").notNull().default('none'),
  partsAccessGrantedAt: timestamp("parts_access_granted_at"),
  partsAccessGrantedBy: integer("parts_access_granted_by"),
  /**
   * In-house staff: access granted by an admin with NO deposit. There is
   * nothing to draw against — a warranty verdict or a stock shortage on an
   * in-house job is UniteFix's own cost, not a claim on a deposit.
   */
  partsDepositWaived: boolean("parts_deposit_waived").notNull().default(false),
  partsDepositWaivedReason: text("parts_deposit_waived_reason"),
  /**
   * Partner Hub phase 4: a technician employed by a business partner. Their
   * job earnings go to the partner's ledger, not a UniteFix wallet — the
   * partner is the employer and pays them.
   */
  managedByPartnerId: integer("managed_by_partner_id"),
  // The partner's cut of this technician's jobs; null = the partner's default.
  partnerCommissionType: text("partner_commission_type"),      // percent | fixed
  partnerCommissionValue: decimal("partner_commission_value", { precision: 10, scale: 2 }),
  // The partner's owner working jobs himself: paid in full, no commission.
  isPartnerOwner: boolean("is_partner_owner").notNull().default(false),
  // Performance
  totalServicesCompleted: integer("total_services_completed").default(0),
  averageRating: decimal("average_rating", { precision: 3, scale: 2 }).default('0.00'),
  // === MERGED FROM serviceProviders (Phase 1) ===
  partnerId: text("partner_id").unique(),
  partnerType: text("partner_type").default('Individual'),
  businessName: text("business_name"),
  walletBalance: decimal("wallet_balance", { precision: 10, scale: 2 }).default('0'),
  negativeBalanceFlag: boolean("negative_balance_flag").default(false),
  skills: json("skills").$type<string[]>(),
  services: text("services").array(),
  // Location — stored as text for Drizzle compat; raw SQL uses geometry(Point, 4326)
  currentLocation: text("current_location"), // PostGIS geometry stored as WKT
  lastLocationUpdate: timestamp("last_location_update"),
  // Availability
  isActive: boolean("is_active").default(false),    // Admin-controlled
  isOnline: boolean("is_online").default(false),     // Employee self-toggle
  // Timestamps
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  userIdx: uniqueIndex("employees_user_id_idx").on(table.userId),
  verificationIdx: index("employees_doc_verification_idx").on(table.documentVerificationStatus),
  partnerIdx: uniqueIndex("employees_partner_id_idx").on(table.partnerId),
  activeOnlineIdx: index("employees_active_online_idx").on(table.isActive, table.isOnline),
}));

// ========================================================================
// serviceProviders TABLE DELETED — AI_CONTEXT §1.1: "serviceProviders is dead"
// All partner data now lives in the `employees` table above.
// ========================================================================

// Service Requests table — PHASE 1 updated
export const serviceRequests = pgTable("service_requests", {
  id: serial("id").primaryKey(),
  serviceId: text("service_id").notNull().unique(),
  userId: integer("user_id").notNull().references(() => users.id),
  providerId: integer("provider_id").references(() => employees.id), // PHASE 1: FK → employees (was serviceProviders)
  serviceType: text("service_type").notNull(),
  // The catalog service the customer selected — lets admin show its category and
  // exact service name (serviceType is only a free-text copy of the name).
  catalogServiceId: integer("catalog_service_id"),
  /**
   * How many units of the catalog service this booking covers — 2 ACs, 4 CCTV
   * cameras, 3 fan points. Priced as unitPrice x quantity.
   *
   * NOT NULL DEFAULT 1 so every booking made before this column existed reads
   * as one unit, which is what they were. Nullable would leave every invoice,
   * job card and admin row deciding for itself what null meant.
   *
   * One quantity against one catalogServiceId expresses "2 ACs". It cannot
   * express "2 ACs AND 1 fan" — that needs line items, and when mixed bookings
   * arrive this column moves into that table rather than growing sideways.
   */
  quantity: integer("quantity").notNull().default(1),
  brand: text("brand"),
  model: text("model"),
  description: text("description").notNull(),
  photos: text("photos").array(),
  status: serviceStatusEnum("status").notNull().default('created'),
  handshakeOtp: text("handshake_otp"),          // 6-digit, generated on ACCEPTED
  // Wrong guesses at that code on this booking, and — after too many — until
  // when further tries are refused (geofence.routes.ts).
  handshakeAttempts: integer("handshake_attempts").notNull().default(0),
  handshakeLockedUntil: timestamp("handshake_locked_until"),
  bookingFee: integer("booking_fee").default(99), // PHASE 1: ₹99 (was ₹250)
  bookingFeeStatus: bookingFeeStatusEnum("booking_fee_status").default('pending'),
  totalAmount: integer("total_amount"),
  commissionAmount: integer("commission_amount"),
  // Location — stored as text for Drizzle compat; raw SQL uses geometry(Point, 4326)
  customerLocation: text("customer_location"), // PostGIS geometry as WKT
  address: text("address").notNull(),
  // Scheduling (AI_CONTEXT §3.I)
  preferredDate: text("preferred_date"),          // ISO date string
  preferredTimeSlot: text("preferred_time_slot"), // 'morning' | 'afternoon' | 'evening'
  // State timestamps
  assignedAt: timestamp("assigned_at"),
  reachedAt: timestamp("reached_at"),             // PHASE 1: When employee marked arrived
  reachedLat: doublePrecision("reached_lat"),     // GPS proof of arrival
  reachedLong: doublePrecision("reached_long"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  // PHASE 6: Admin audit trail
  adminNotes: text("admin_notes"),  // Override/dispute resolution log
  // BILLING: Frozen pricing snapshot — immutable once written
  // Phase 1 (booking creation): freezes bookingFee, platformFeePercent, gstPercent
  // Phase 2 (bill submission): freezes full billing breakdown
  pricingSnapshot: jsonb("pricing_snapshot"),
  // PHASE 8: Cash payment support
  paymentMethod: paymentMethodEnum("payment_method").default('pending'),
  serviceValueTier: serviceValueTierEnum("service_value_tier").default('standard'),
  cashCollectedBy: integer("cash_collected_by").references(() => employees.id),
  cashCollectedAt: timestamp("cash_collected_at"),
  // Urgency — set by customer when creating request
  urgency: text("urgency").default('normal'),  // 'normal' | 'urgent'
  // Partner Hub phase 4 — routing to a partner territory, frozen at booking
  pincode: text("pincode"),
  dispatchPartnerId: integer("dispatch_partner_id"),
  dispatchMode: text("dispatch_mode"),          // staff (sent by UniteFix staff); exclusive | shared on older bookings
  slaAssignBy: timestamp("sla_assign_by"),
  escalatedAt: timestamp("escalated_at"),
  escalationReason: text("escalation_reason"),
  // A job over several days: where it stands between visits (job-progress.service.ts).
  pausedUntil: text("paused_until"),                 // YYYY-MM-DD the expert comes back
  pauseNote: text("pause_note"),
  visitLog: jsonb("visit_log").notNull().default([]),  // [{ at, kind: 'paused'|'resumed', by, note?, until? }]
  // Someone could not fix it and another expert follows up.
  followUpCount: integer("follow_up_count").notNull().default(0),
  lastAttemptReason: text("last_attempt_reason"),
  attempts: jsonb("attempts").notNull().default([]),   // [{ employeeId, at, reason, visitPayRupees }]
  priorVisitPayPaise: integer("prior_visit_pay_paise").notNull().default(0),
  // Who the CUSTOMER chose at booking (provider-choice.service.ts): 'unitefix'
  // (staff assign, as always), 'partner' (chosenPartnerId) or 'expert'
  // (chosenExpertId). Applied once the booking is paid; choiceAppliedAt marks it done.
  chosenProviderType: text("chosen_provider_type"),
  chosenPartnerId: integer("chosen_partner_id"),
  chosenExpertId: integer("chosen_expert_id"),
  // How the partner was chosen: 'list' (picked on the booking screen) or
  // 'code' (the partner's link or code) — what partners bring in themselves.
  chosenVia: text("chosen_via"),
  // Booked by UniteFix staff on the customer's call (admin → Book by call):
  // 'call'. Null = the customer booked in the app. Who booked it, and their note.
  bookedVia: text("booked_via"),
  bookedByAdminId: integer("booked_by_admin_id"),
  bookingNote: text("booking_note"),
  // The payment link sent for a call booking's fee (Razorpay payment link):
  // status created | paid | cancelled | expired, and where it was sent
  // ([{ channel: sms|email|whatsapp, at, ok, detail? }]).
  paymentLinkId: text("payment_link_id"),
  paymentLinkUrl: text("payment_link_url"),
  paymentLinkStatus: text("payment_link_status"),
  paymentLinkExpiresAt: timestamp("payment_link_expires_at"),
  paymentLinkSends: jsonb("payment_link_sends"),
  // The booking band frozen at booking (field_service, inspect_quote, consultation).
  bookingBand: text("booking_band"),
  choiceAppliedAt: timestamp("choice_applied_at"),
  // Staff cancelled or closed it from the admin (see booking-admin.service.ts).
  cancelReason: text("cancel_reason"),
  cancelledAt: timestamp("cancelled_at"),
  cancelledByAdminId: integer("cancelled_by_admin_id"),
  refundPaise: integer("refund_paise"),
  visitPayPaise: integer("visit_pay_paise"),
  closedByAdminId: integer("closed_by_admin_id"),
  closeMethod: text("close_method"),          // expert_cash | office_cash | upi | bank | other
  closeReference: text("close_reference"),
  closeNote: text("close_note"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  userIdIdx: index("service_requests_user_id_idx").on(table.userId),
  providerIdIdx: index("service_requests_provider_id_idx").on(table.providerId),
  statusIdx: index("service_requests_status_idx").on(table.status),
}));

// Wallet Transactions table - for audit trails
export const walletTransactions = pgTable("wallet_transactions", {
  id: serial("id").primaryKey(),
  providerId: integer("provider_id").notNull().references(() => employees.id), // PHASE 1: FK → employees
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  type: transactionTypeEnum("type").notNull(),
  description: text("description"),
  balanceBefore: decimal("balance_before", { precision: 10, scale: 2 }),
  balanceAfter: decimal("balance_after", { precision: 10, scale: 2 }),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  providerIdIdx: index("wallet_transactions_provider_id_idx").on(table.providerId),
  typeIdx: index("wallet_transactions_type_idx").on(table.type),
}));

// Districts management
export const districts = pgTable("districts", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(), // e.g., "Uttara Kannada"
  state: text("state").notNull().default('Karnataka'),
  pincodePrefix: text("pincode_prefix").notNull().default('581'), // Added prefix for validation
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertDistrictSchema = createInsertSchema(districts).pick({
  name: true,
  state: true,
  pincodePrefix: true, // Included in insert schema
  isActive: true,
});

// Serviceable Pincodes table
export const serviceablePincodes = pgTable("serviceable_pincodes", {
  pincode: text("pincode").primaryKey(),
  area: text("area"),
  district: text("district"), // Keeping text for backward compat, ideally redundant with districtId
  districtId: integer("district_id").references(() => districts.id), // New FK
  state: text("state").default('Karnataka'),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

// PHASE 12: Service Catalog
export const serviceCategories = pgTable("service_categories", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  icon: text("icon"),
  sortOrder: integer("sort_order").default(0),
  isActive: boolean("is_active").default(true),
  /**
   * Booking fee for every service in this category, in whole rupees — what
   * the customer pays upfront to book. NULL = use the platform-wide
   * BUSINESS_CONFIG.BASE_SERVICE_FEE. 0 = free booking. Frozen into each
   * booking's snapshot at creation; changing it never touches a booking
   * already made.
   */
  bookingFee: integer("booking_fee"),
  /**
   * How a booking in this category works (booking-band.service.ts):
   * field_service (a visit, as always), inspect_quote (pay an inspection fee,
   * the expert quotes, the customer approves), consultation (a call at a
   * booked slot), digital_recharge (the recharge flow), referral (a free
   * enquiry for partners). A service can override it.
   */
  bookingBand: text("booking_band").notNull().default('field_service'),
  /** Inspect & quote: the fee to book the inspection, in rupees (NULL = the booking fee). Counts towards the bill. */
  inspectionFee: integer("inspection_fee"),
  /** The band's accent in the app (a theme colour, e.g. #4F46E5). NULL = the band's default. */
  bandColor: text("band_color"),
  /**
   * The app's Home showcase (category-showcase.service.ts): a one-line
   * tagline under the tile, and a yearly highlight — a banner on Home every
   * year between featureFrom and featureTo (MM-DD, may run Dec → Jan).
   */
  tagline: text("tagline"),
  featureOn: boolean("feature_on").notNull().default(false),
  featureFrom: text("feature_from"),
  featureTo: text("feature_to"),
  featureTitle: text("feature_title"),
  featureSubtitle: text("feature_subtitle"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const services = pgTable("services", {
  id: serial("id").primaryKey(),
  categoryId: integer("category_id").references(() => serviceCategories.id),
  name: text("name").notNull(),
  subtitle: text("subtitle"),
  icon: text("icon"),
  bannerImage: text("banner_image"),
  // Fixed catalog price — the customer's all-in, GST-inclusive total (in ₹).
  // GST, platform fee and the booking charge are carved OUT of this; the
  // technician earns basePrice − gst − fee − bookingCharge. 0 = not yet priced.
  // See PRICING_ARCHITECTURE_PLAN.md.
  basePrice: integer("base_price").notNull().default(0),
  // Optional grouping within a category, shown as horizontal tabs in the app
  // (e.g. category "Computer" → sub-categories "Desktop" / "Laptop"). Null means
  // the service shows under the category's "All" tab only.
  subCategory: text("sub_category"),
  // How long the job usually takes, as the app shows it ("30–45 mins"). Null = not shown.
  durationLabel: text("duration_label"),
  status: serviceItemStatusEnum("status").default('ACTIVE'),
  isHomeVisible: boolean("is_home_visible").default(true),
  sortOrder: integer("sort_order").default(0),
  isActive: boolean("is_active").default(true),
  /** This service's own booking band, when it differs from its category's (NULL = the category's). */
  bookingBand: text("booking_band"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  categoryIdx: index("services_category_idx").on(table.categoryId),
  homeVisibleIdx: index("services_home_visible_idx").on(table.isHomeVisible),
}));

// PHASE 11: Product Catalog — Category → Brand → Product → Variant hierarchy
export const productCategories = pgTable("product_categories", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  slug: text("slug").notNull().unique(), // URL-safe: "laptops", "cc-cameras"
  description: text("description"),
  iconUrl: text("icon_url"), // Category thumbnail
  sortOrder: integer("sort_order").default(0),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  slugIdx: uniqueIndex("product_categories_slug_idx").on(table.slug),
}));

export const productBrands = pgTable("product_brands", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logoUrl: text("logo_url"),
  categoryId: integer("category_id").references(() => productCategories.id),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  categoryIdx: index("product_brands_category_idx").on(table.categoryId),
  slugIdx: uniqueIndex("product_brands_slug_idx").on(table.slug),
}));

// Products table (enhanced with category/brand/variant support)
export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  price: integer("price").notNull(), // Base price (min variant price)
  category: text("category").notNull(), // Legacy text category (kept for backward compat)
  categoryId: integer("category_id").references(() => productCategories.id),
  brandId: integer("brand_id").references(() => productBrands.id),
  stock: integer("stock").default(0), // Computed sum of variant stocks
  images: text("images").array(), // Legacy image array (kept for backward compat)
  thumbnailUrl: text("thumbnail_url"), // Primary display image URL
  specifications: jsonb("specifications"), // { display: "15.6 FHD", processor: "AMD Ryzen 5" }
  isActive: boolean("is_active").default(true),
  /**
   * Partner Hub phase 7 — a partner's listing (null seller = UniteFix's own).
   * A partner listing is is_active only while listing_status is 'live', so
   * every existing customer query keeps hiding drafts, reviews and rejects.
   */
  // Bundle: the seller's installation, offered as an add-on at checkout (a separate service line, 18% GST)
  installationPricePaise: integer("installation_price_paise"),
  installationSac: text("installation_sac"),
  installationNote: text("installation_note"),
  sellerPartnerId: integer("seller_partner_id"),
  listingStatus: text("listing_status").notNull().default('live'),  // draft | pending_review | live | rejected | paused
  mrp: integer("mrp"),                                               // rupees; sale price ≤ MRP (Legal Metrology)
  hsnCode: text("hsn_code"),
  gstPercent: decimal("gst_percent", { precision: 5, scale: 2 }),
  countryOfOrigin: text("country_of_origin"),
  manufacturer: text("manufacturer"),
  netQuantity: text("net_quantity"),
  returnWindowDays: integer("return_window_days").notNull().default(7),
  /** Packed weight and size, for postage and courier booking (India Post needs both). */
  weightGrams: integer("weight_grams"),
  packageLengthCm: integer("package_length_cm"),
  packageWidthCm: integer("package_width_cm"),
  packageHeightCm: integer("package_height_cm"),
  warrantyMonths: integer("warranty_months"),
  warrantyBy: text("warranty_by"),                                   // seller | manufacturer | none
  bisNumber: text("bis_number"),
  wpcEta: text("wpc_eta"),
  sellerSku: text("seller_sku"),
  rejectionReason: text("rejection_reason"),
  submittedAt: timestamp("submitted_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  categoryIdx: index("products_category_idx").on(table.category),
  categoryIdIdx: index("products_category_id_idx").on(table.categoryId),
  brandIdIdx: index("products_brand_id_idx").on(table.brandId),
}));

// Product Variants — SKU-level pricing and stock
export const productVariants = pgTable("product_variants", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").notNull().references(() => products.id),
  sku: text("sku").notNull().unique(), // e.g. "DELL-INS15-8G-256SSD"
  variantLabel: text("variant_label").notNull(), // e.g. "8GB RAM / 256GB SSD"
  attributes: jsonb("attributes"), // { ram: "8GB", ssd: "256GB", color: "Silver" }
  price: integer("price").notNull(), // Variant-specific price in paise
  mrp: integer("mrp"), // Maximum retail price (for showing discounts)
  stock: integer("stock").notNull().default(0),
  lowStockThreshold: integer("low_stock_threshold").default(3),
  /** Packed weight of this option (a 1 kg pack weighs more than a 250 g one); falls back to the product's. */
  weightGrams: integer("weight_grams"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  productIdx: index("product_variants_product_idx").on(table.productId),
  skuIdx: uniqueIndex("product_variants_sku_idx").on(table.sku),
  stockIdx: index("product_variants_stock_idx").on(table.stock),
}));

// Product Images — supports both external URLs and uploaded images
export const productImages = pgTable("product_images", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").notNull().references(() => products.id),
  variantId: integer("variant_id").references(() => productVariants.id), // null = shared across all variants
  imageUrl: text("image_url").notNull(), // External URL or Cloudinary URL
  source: text("source").notNull().default('external'), // 'external' | 'cloudinary' | 'upload'
  sortOrder: integer("sort_order").default(0),
  isPrimary: boolean("is_primary").default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  productIdx: index("product_images_product_idx").on(table.productId),
  variantIdx: index("product_images_variant_idx").on(table.variantId),
}));

// Product Orders table
export const productOrders = pgTable("product_orders", {
  id: serial("id").primaryKey(),
  orderId: text("order_id").notNull().unique(),
  userId: integer("user_id").notNull().references(() => users.id),
  products: json("products"),
  status: orderStatusEnum("status").notNull().default('placed'),
  totalAmount: integer("total_amount").notNull(),
  address: text("address").notNull(),
  deliveryLat: doublePrecision("delivery_lat"),
  deliveryLong: doublePrecision("delivery_long"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  userIdIdx: index("product_orders_user_id_idx").on(table.userId),
  statusIdx: index("product_orders_status_idx").on(table.status),
}));

// Cart items table
export const cartItems = pgTable("cart_items", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  productId: integer("product_id").notNull().references(() => products.id),
  quantity: integer("quantity").notNull().default(1),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  userIdIdx: index("cart_items_user_id_idx").on(table.userId),
}));

// Invoices table
export const invoices = pgTable("invoices", {
  id: serial("id").primaryKey(),
  invoiceId: text("invoice_id").notNull().unique(),
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  productOrderId: integer("product_order_id").references(() => productOrders.id),
  userId: integer("user_id").notNull().references(() => users.id),
  providerId: integer("provider_id").references(() => employees.id), // PHASE 1: FK → employees
  // Money is decimal(10,2), not integer: v2 fixed-price bookings carve GST out
  // of the catalog price and land on paise (e.g. taxable 655.18, cgst 71.91).
  // As integers those were silently rounded, so the stored invoice disagreed
  // with the frozen snapshot and with what the customer actually paid.
  baseAmount: decimal("base_amount", { precision: 10, scale: 2 }).notNull(),
  cgst: decimal("cgst", { precision: 10, scale: 2 }).notNull(),
  sgst: decimal("sgst", { precision: 10, scale: 2 }).notNull(),
  discount: decimal("discount", { precision: 10, scale: 2 }).default('0'),
  totalAmount: decimal("total_amount", { precision: 10, scale: 2 }).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  userIdIdx: index("invoices_user_id_idx").on(table.userId),
}));

// OTP verifications table
export const otpVerifications = pgTable("otp_verifications", {
  id: serial("id").primaryKey(),
  phone: text("phone"),
  email: text("email"),
  otp: text("otp").notNull(),
  purpose: text("purpose").notNull(),
  isVerified: boolean("is_verified").default(false),
  attempts: integer("attempts").default(0),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// PHASE 2: Platform configuration table
export const platformConfig = pgTable("platform_config", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  valueType: text("value_type").notNull(), // 'string', 'number', 'boolean', 'json'
  category: text("category").notNull(), // 'BUSINESS_CONFIG' or 'OPERATIONAL_CONFIG'
  description: text("description"),
  isEditable: boolean("is_editable").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedBy: integer("updated_by"), // Admin user ID
}, (table) => ({
  categoryIdx: index("platform_config_category_idx").on(table.category),
}));

// PHASE 2: Audit logs table for state transitions and admin actions
export const auditLogs = pgTable("audit_logs", {
  id: serial("id").primaryKey(),
  entityType: text("entity_type").notNull(), // 'service_request', 'user', 'config', etc.
  entityId: integer("entity_id").notNull(),
  action: text("action").notNull(), // 'state_change', 'update', 'delete', 'config_update'
  fromState: text("from_state"),
  toState: text("to_state"),
  changedBy: integer("changed_by"), // User/Admin ID
  metadata: json("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  entityIdx: index("audit_logs_entity_idx").on(table.entityType, table.entityId),
  createdIdx: index("audit_logs_created_idx").on(table.createdAt),
}));

// PHASE 3: Partner Wallets (Ledger-Based)
export const partnerWallets = pgTable("partner_wallets", {
  id: serial("id").primaryKey(),
  partnerId: integer("partner_id").notNull().unique().references(() => employees.id), // PHASE 1: FK → employees
  balanceHold: decimal("balance_hold", { precision: 10, scale: 2 }).notNull().default('0.00'),
  balanceAvailable: decimal("balance_available", { precision: 10, scale: 2 }).notNull().default('0.00'),
  totalEarned: decimal("total_earned", { precision: 10, scale: 2 }).notNull().default('0.00'),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  partnerIdx: uniqueIndex("partner_wallets_partner_idx").on(table.partnerId),
}));

// PHASE 3: Wallet Transactions (Ledger Events)
export const walletTransactionsV2 = pgTable("wallet_transactions_v2", {
  id: serial("id").primaryKey(),
  transactionId: text("transaction_id").notNull().unique(),
  partnerId: integer("partner_id").notNull().references(() => employees.id), // PHASE 1: FK → employees
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  transactionType: walletTransactionTypeEnum("transaction_type").notNull(),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  balanceHoldBefore: decimal("balance_hold_before", { precision: 10, scale: 2 }),
  balanceHoldAfter: decimal("balance_hold_after", { precision: 10, scale: 2 }),
  balanceAvailableBefore: decimal("balance_available_before", { precision: 10, scale: 2 }),
  balanceAvailableAfter: decimal("balance_available_after", { precision: 10, scale: 2 }),
  releaseDate: timestamp("release_date"), // For hold_credit transactions
  isReleased: boolean("is_released").default(false),
  releasedAt: timestamp("released_at"),
  parentTransactionId: integer("parent_transaction_id").references((): any => walletTransactionsV2.id),
  description: text("description"),
  metadata: json("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  partnerIdx: index("wallet_trans_v2_partner_idx").on(table.partnerId),
  serviceIdx: index("wallet_trans_v2_service_idx").on(table.serviceRequestId),
  typeIdx: index("wallet_trans_v2_type_idx").on(table.transactionType),
  releaseIdx: index("wallet_trans_v2_release_idx").on(table.isReleased, table.releaseDate),
  // IDEMPOTENCY: Unique constraint on service_request_id + transaction_type for hold_credit
  uniqueHoldCredit: uniqueIndex("wallet_trans_v2_unique_hold_credit").on(table.serviceRequestId, table.transactionType),
}));

export const withdrawalRequests = pgTable("withdrawal_requests", {
  id: serial("id").primaryKey(),
  partnerId: integer("partner_id").notNull().references(() => employees.id),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  method: text("method").notNull(), // 'bank' or 'upi'
  status: withdrawalStatusEnum("status").notNull().default("pending"),
  razorpayPayoutId: text("razorpay_payout_id"),
  failureReason: text("failure_reason"),
  paymentProofUrl: text("payment_proof_url"), // screenshot proof for manual payouts
  walletTransactionId: integer("wallet_transaction_id").references((): any => walletTransactionsV2.id),
  // A payout staff made themselves (outside Cashfree): how it was sent and the
  // bank's reference (UTR / UPI transaction id), so it can be traced and the
  // same transfer cannot be recorded against two requests.
  payoutMode: text("payout_mode"),             // imps | neft | rtgs | upi
  payoutReference: text("payout_reference"),
  paidByAdminId: integer("paid_by_admin_id"),
  paidAt: timestamp("paid_at"),
  // 1 for the first payout; each Retry of a failed request adds one, and the
  // Cashfree transfer id carries it (WDRW_12, then WDRW_12_2) — Cashfree
  // refuses a transfer id it has seen, so a retry needs a new one.
  payoutAttempt: integer("payout_attempt").notNull().default(1),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// PHASE 3: Inventory Items (Platform-Owned)
export const inventoryItems = pgTable("inventory_items", {
  id: serial("id").primaryKey(),
  itemCode: text("item_code").notNull().unique(),
  itemName: text("item_name").notNull(),
  category: text("category"),
  unit: text("unit").notNull(), // 'piece', 'meter', 'liter', etc.
  unitCost: decimal("unit_cost", { precision: 10, scale: 2 }).notNull(),
  currentStock: integer("current_stock").notNull().default(0),
  minStockLevel: integer("min_stock_level").default(10),
  ownerPartnerId: text("owner_partner_id").notNull().default('UNITEFIX_PLATFORM'),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  codeIdx: uniqueIndex("inventory_items_code_idx").on(table.itemCode),
  ownerIdx: index("inventory_items_owner_idx").on(table.ownerPartnerId),
  stockIdx: index("inventory_items_stock_idx").on(table.currentStock),
}));

// PHASE 3: Inventory Transactions (Audit Trail)
export const inventoryTransactions = pgTable("inventory_transactions", {
  id: serial("id").primaryKey(),
  transactionId: text("transaction_id").notNull().unique(),
  itemId: integer("item_id").notNull().references(() => inventoryItems.id),
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  transactionType: inventoryTransactionTypeEnum("transaction_type").notNull(),
  quantity: integer("quantity").notNull(), // Negative for consumption
  unitCostSnapshot: decimal("unit_cost_snapshot", { precision: 10, scale: 2 }).notNull(),
  totalCost: decimal("total_cost", { precision: 10, scale: 2 }).notNull(),
  performedBy: integer("performed_by"), // Partner ID who consumed/restocked
  stockBefore: integer("stock_before").notNull(),
  stockAfter: integer("stock_after").notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  itemIdx: index("inventory_trans_item_idx").on(table.itemId),
  serviceIdx: index("inventory_trans_service_idx").on(table.serviceRequestId),
  typeIdx: index("inventory_trans_type_idx").on(table.transactionType),
  // IDEMPOTENCY: Unique constraint on service_request_id + item_id for consumption
  uniqueConsumption: uniqueIndex("inventory_trans_unique_consumption").on(table.serviceRequestId, table.itemId, table.transactionType),
}));

// PHASE 7: Support Tickets table
export const supportTickets = pgTable("support_tickets", {
  id: serial("id").primaryKey(),
  ticketId: text("ticket_id").notNull().unique(),
  userId: integer("user_id").notNull().references(() => users.id),
  subject: text("subject").notNull(),
  description: text("description").notNull(),
  category: ticketCategoryEnum("category").notNull().default('general'),
  status: ticketStatusEnum("status").notNull().default('open'),
  priority: ticketPriorityEnum("priority").notNull().default('medium'),
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  productOrderId: integer("product_order_id").references(() => productOrders.id),
  assignedTo: integer("assigned_to"), // Admin user ID
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  userIdIdx: index("support_tickets_user_id_idx").on(table.userId),
  statusIdx: index("support_tickets_status_idx").on(table.status),
  categoryIdx: index("support_tickets_category_idx").on(table.category),
}));

// PHASE 7: Ticket Messages table
export const ticketMessages = pgTable("ticket_messages", {
  id: serial("id").primaryKey(),
  ticketId: integer("ticket_id").notNull().references(() => supportTickets.id),
  senderType: text("sender_type").notNull(), // 'customer', 'admin', 'system'
  senderId: integer("sender_id"),
  message: text("message").notNull(),
  isInternal: boolean("is_internal").default(false), // Internal admin notes
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  ticketIdIdx: index("ticket_messages_ticket_id_idx").on(table.ticketId),
}));

// PHASE 5: Service Charges table (employee enters after service)
// PHASE 1: Updated with sparePartsCost + serviceLaborCost per AI_CONTEXT §3.C
export const serviceCharges = pgTable("service_charges", {
  id: serial("id").primaryKey(),
  serviceRequestId: integer("service_request_id").notNull().unique().references(() => serviceRequests.id),
  sparePartsCost: decimal("spare_parts_cost", { precision: 10, scale: 2 }).notNull().default('0'),
  serviceLaborCost: decimal("service_labor_cost", { precision: 10, scale: 2 }).notNull().default('0'),
  serviceAmount: decimal("service_amount", { precision: 10, scale: 2 }), // Legacy — computed: parts + labor
  partsUsed: text("parts_used"),
  technicianNotes: text("technician_notes"),
  enteredBy: integer("entered_by").notNull(), // Employee ID
  enteredAt: timestamp("entered_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  serviceRequestIdx: uniqueIndex("service_charges_service_request_idx").on(table.serviceRequestId),
}));

// PHASE 5: Shipments table (Delhivery integration)
export const shipments = pgTable("shipments", {
  id: serial("id").primaryKey(),
  orderId: text("order_id").notNull().references(() => productOrders.orderId),
  waybill: text("waybill").notNull().unique(),
  shipmentId: text("shipment_id"),
  carrier: text("carrier").notNull().default('delhivery'),
  status: shipmentStatusEnum("status").notNull().default('created'),
  trackingUrl: text("tracking_url"),
  estimatedDelivery: timestamp("estimated_delivery"),
  deliveredAt: timestamp("delivered_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  orderIdIdx: index("shipments_order_id_idx").on(table.orderId),
  waybillIdx: uniqueIndex("shipments_waybill_idx").on(table.waybill),
}));

// PHASE 4: Service OTPs table (handshake verification)
export const serviceOtps = pgTable("service_otps", {
  id: serial("id").primaryKey(),
  serviceRequestId: integer("service_request_id").notNull().references(() => serviceRequests.id),
  otp: text("otp").notNull(),
  generatedBy: integer("generated_by").notNull(), // Customer user ID
  isVerified: boolean("is_verified").default(false),
  verifiedBy: integer("verified_by"), // Technician provider ID
  verifiedAt: timestamp("verified_at"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  serviceRequestIdx: index("service_otps_service_request_idx").on(table.serviceRequestId),
}));

// PHASE 8: Ratings table
export const ratings = pgTable("ratings", {
  id: serial("id").primaryKey(),
  serviceRequestId: integer("service_request_id").notNull().references(() => serviceRequests.id),
  fromUserId: integer("from_user_id").notNull().references(() => users.id),
  toProviderId: integer("to_provider_id").notNull().references(() => employees.id), // PHASE 1: FK → employees
  rating: integer("rating").notNull(), // 1-5 stars
  review: text("review"),
  isVisible: boolean("is_visible").default(true),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  serviceRequestIdx: uniqueIndex("ratings_service_request_idx").on(table.serviceRequestId), // One rating per service
  providerIdx: index("ratings_provider_idx").on(table.toProviderId),
  userIdx: index("ratings_user_idx").on(table.fromUserId),
}));

// PHASE 9: Social Auth
export const socialAuthProviders = pgTable("social_auth_providers", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  provider: text("provider").notNull(), // google, facebook
  providerId: text("provider_id").notNull(),
  email: text("email"),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  providerUnique: uniqueIndex("social_auth_provider_unique").on(table.provider, table.providerId),
  userIdx: index("social_auth_user_idx").on(table.userId),
}));

// PHASE 9: Notifications & Device Tokens
export const deviceTokens = pgTable("device_tokens", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  token: text("token").notNull(), // FCM/APNS token
  platform: text("platform").notNull(), // android, ios, web
  isActive: boolean("is_active").default(true),
  lastUsedAt: timestamp("last_used_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  userTokenUnique: uniqueIndex("device_tokens_unique").on(table.userId, table.token),
}));

export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  title: text("title").notNull(),
  body: text("body").notNull(),
  type: text("type").notNull(), // order_update, promo, system
  data: jsonb("data"), // Deep link or extra data
  isRead: boolean("is_read").default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  userIdx: index("notifications_user_idx").on(table.userId),
}));

// The trade list a service expert ticks during signup — "Electrician",
// "Computer Technician", "CCTV Technician" and so on.
//
// Deliberately NOT derived from service_categories. Those describe what the
// CUSTOMER is buying (Computer, PRINTER, CCTV…); this describes what the EXPERT
// does, in the words an expert would use about themselves. Keeping them apart
// means the customer-facing catalogue can be reorganised without disturbing how
// technicians describe their trade, and vice versa.
//
// `source` records who introduced the row. An expert who cannot find their trade
// adds it from the signup screen, and it lands here flagged 'expert' so an admin
// can rename, merge or remove it later rather than the list quietly filling with
// near-duplicates.
export const technicianTypes = pgTable("technician_types", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  source: text("source").notNull().default('admin'), // 'admin' | 'expert'
  /** employees.id of the expert who suggested it; null for admin-created rows. */
  suggestedBy: integer("suggested_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  // Case-insensitive uniqueness is enforced by a lower(name) index in the
  // migration — Drizzle cannot express a functional index here, and without it
  // "Electrician" and "electrician" would both be creatable.
  activeSortIdx: index("technician_types_active_sort_idx").on(table.isActive, table.sortOrder),
}));

/**
 * Which trades can take work from a service category.
 *
 * Assignment needs to answer "who can do this job?", and until now the queue
 * compared employees.services (trade names, "Computer Technician") against
 * service_requests.service_type (catalog service names, "CCTV Installation").
 * Those are different vocabularies, so the match never fired and every expert
 * looked equally suitable.
 *
 * Mapped at CATEGORY level, not per service: services inside a category are
 * done by the same trades, so per-service rows would be admin busywork with no
 * extra signal. A category with no rows here means "no trade restriction known"
 * and every expert stays eligible — see resolveEligibleEmployeeIds.
 */
export const serviceCategoryTechnicianTypes = pgTable("service_category_technician_types", {
  categoryId: integer("category_id").notNull().references(() => serviceCategories.id, { onDelete: "cascade" }),
  technicianTypeId: integer("technician_type_id").notNull().references(() => technicianTypes.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.categoryId, table.technicianTypeId] }),
  typeIdx: index("sctt_technician_type_idx").on(table.technicianTypeId),
}));

/**
 * An expert's trades, by id.
 *
 * employees.services stores trade NAMES, so renaming a type in the admin CRUD
 * page silently detached every expert holding it. This table is the durable
 * link; employees.services is kept in step as a display copy so existing
 * readers (admin table, CSV export, the app's profile screen) keep working.
 */
export const employeeTechnicianTypes = pgTable("employee_technician_types", {
  employeeId: integer("employee_id").notNull().references(() => employees.id, { onDelete: "cascade" }),
  technicianTypeId: integer("technician_type_id").notNull().references(() => technicianTypes.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.employeeId, table.technicianTypeId] }),
  typeIdx: index("ett_technician_type_idx").on(table.technicianTypeId),
}));

// Counter-sale bills raised at the shop for in-house visits.
//
// The invoice itself lives in `invoices` (so numbering, GST and the PDF path are
// shared with every other invoice); this table holds what `invoices` has no room
// for — the itemisation and who raised it. `invoices.service_request_id` and
// `product_order_id` are both null for these, which is how the PDF generator
// recognises a manual bill.
export const manualBills = pgTable("manual_bills", {
  id: serial("id").primaryKey(),
  invoiceId: integer("invoice_id").notNull().references(() => invoices.id),
  // [{ description, quantity, unitPrice, total }]
  items: jsonb("items").notNull(),
  notes: text("notes"),
  createdBy: integer("created_by"), // admin_users.id
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  invoiceIdx: index("manual_bills_invoice_idx").on(table.invoiceId),
}));

// Marketing broadcast history — one row per admin-sent campaign.
// `recipientCount` is how many users the audience resolved to; `deliveredCount`
// is how many DEVICES FCM accepted. They differ because a user can have zero
// devices (in-app only) or several.
export const notificationCampaigns = pgTable("notification_campaigns", {
  id: serial("id").primaryKey(),
  audience: text("audience").notNull(), // customers | experts | all
  title: text("title").notNull(),
  body: text("body").notNull(),
  deepLink: text("deep_link"),
  recipientCount: integer("recipient_count").notNull().default(0),
  deliveredCount: integer("delivered_count").notNull().default(0),
  failedCount: integer("failed_count").notNull().default(0),
  sentBy: integer("sent_by"), // admin_users.id
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  createdIdx: index("notification_campaigns_created_idx").on(table.createdAt),
}));

// PHASE 10: Payment Transactions table (tracks every Razorpay event)
export const paymentTransactions = pgTable("payment_transactions", {
  id: serial("id").primaryKey(),
  orderId: text("order_id").references(() => productOrders.orderId),
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  // FTTH recharges are a third kind of payment. Without this column they are
  // invisible to /api/admin/payments/stuck, /api/admin/payments/transactions and
  // the reconcile endpoint — the exact tools that exist because a payment with
  // no entity link has already gone wrong here once.
  // Declared lazily: ftthRecharges is defined further down the file.
  ftthRechargeId: integer("ftth_recharge_id").references((): any => ftthRecharges.id),
  // Two more kinds of payment, linked the same way.
  b2bOrderId: integer("b2b_order_id").references((): any => b2bOrders.id),
  partnerDepositId: integer("partner_deposit_id").references((): any => partnerDeposits.id),
  razorpayOrderId: text("razorpay_order_id"),
  razorpayPaymentId: text("razorpay_payment_id"),
  amount: integer("amount").notNull(), // In paise
  currency: text("currency").notNull().default('INR'),
  eventType: paymentEventTypeEnum("event_type").notNull(),
  status: paymentStatusEnum("status").notNull().default('pending'),
  method: text("method"), // upi, card, netbanking, wallet
  metadata: jsonb("metadata"), // Raw Razorpay response
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  orderIdx: index("payment_tx_order_idx").on(table.orderId),
  serviceIdx: index("payment_tx_service_idx").on(table.serviceRequestId),
  razorpayOrderIdx: index("payment_tx_razorpay_order_idx").on(table.razorpayOrderId),
  razorpayPaymentIdx: index("payment_tx_razorpay_payment_idx").on(table.razorpayPaymentId),
  statusIdx: index("payment_tx_status_idx").on(table.status),
  ftthIdx: index("payment_tx_ftth_idx").on(table.ftthRechargeId),
}));

// PHASE 10: Return Requests table
export const returnRequests = pgTable("return_requests", {
  id: serial("id").primaryKey(),
  requestId: text("request_id").notNull().unique(), // RET-XXXXXXXX format
  orderId: text("order_id").notNull().references(() => productOrders.orderId),
  userId: integer("user_id").notNull().references(() => users.id),
  type: returnTypeEnum("type").notNull(), // return or exchange
  reason: returnReasonEnum("reason").notNull(),
  description: text("description"),
  photos: jsonb("photos"), // Array of photo URLs
  status: returnStatusEnum("status").notNull().default('requested'),
  refundAmount: integer("refund_amount"), // In paise, set by admin on approval
  adminRemarks: text("admin_remarks"),
  approvedBy: integer("approved_by"), // Admin user ID
  returnWaybill: text("return_waybill"), // Delhivery waybill for return shipment
  replacementOrderId: text("replacement_order_id"), // For exchanges
  deliveredAt: timestamp("delivered_at"), // When original order was delivered
  returnWindowExpiresAt: timestamp("return_window_expires_at"), // deliveredAt + 1 day
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  orderIdx: index("return_requests_order_idx").on(table.orderId),
  userIdx: index("return_requests_user_idx").on(table.userId),
  statusIdx: index("return_requests_status_idx").on(table.status),
  typeIdx: index("return_requests_type_idx").on(table.type),
}));

// PHASE 10: Refunds table (tracks Razorpay refund lifecycle)
export const refunds = pgTable("refunds", {
  id: serial("id").primaryKey(),
  refundId: text("refund_id").notNull().unique(), // REF-XXXXXXXX format
  paymentTransactionId: integer("payment_transaction_id").references(() => paymentTransactions.id),
  returnRequestId: integer("return_request_id").references(() => returnRequests.id),
  razorpayRefundId: text("razorpay_refund_id"),
  razorpayPaymentId: text("razorpay_payment_id"), // Original payment to refund against
  amount: integer("amount").notNull(), // In paise
  status: refundStatusEnum("status").notNull().default('initiated'),
  reason: text("reason"),
  initiatedBy: integer("initiated_by"), // Admin user ID
  processedAt: timestamp("processed_at"),
  metadata: jsonb("metadata"), // Raw Razorpay refund response
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  paymentTxIdx: index("refunds_payment_tx_idx").on(table.paymentTransactionId),
  returnRequestIdx: index("refunds_return_request_idx").on(table.returnRequestId),
  razorpayRefundIdx: uniqueIndex("refunds_razorpay_refund_idx").on(table.razorpayRefundId),
  statusIdx: index("refunds_status_idx").on(table.status),
}))

/**
 * Roles are USER-CREATED; the capability keys they grant are not (see
 * shared/capabilities.ts for why).
 *
 * `scope` is the hard boundary and is deliberately not a capability: a 'staff'
 * role can never reach the operator portal and an 'operator' role can never
 * reach the staff console, whatever is ticked. authenticateAdmin and
 * authenticateOperator each require their own scope, so a mis-configured role
 * cannot put a third-party ISP inside the staff console.
 */
export const adminRoleScopeEnum = pgEnum('admin_role_scope', ['staff', 'operator']);

export const adminRoles = pgTable("admin_roles", {
  id: serial("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  description: text("description"),
  scope: adminRoleScopeEnum("scope").notNull().default('staff'),
  // System roles (super_admin, admin, operator) cannot be deleted and their slug
  // cannot change — too much code and too many existing rows key off them.
  isSystem: boolean("is_system").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  slugIdx: uniqueIndex("admin_roles_slug_idx").on(table.slug),
}));

export const adminRoleCapabilities = pgTable("admin_role_capabilities", {
  roleId: integer("role_id").notNull().references(() => adminRoles.id, { onDelete: 'cascade' }),
  capability: text("capability").notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.roleId, table.capability] }),
}));

// Admin users table
export const adminUsers = pgTable("admin_users", {
  id: serial("id").primaryKey(),
  username: text("username").notNull().unique(),
  email: text("email").notNull().unique(),
  password: text("password").notNull(),
  // Kept as the role's SLUG, mirroring roleId. The JWT carries it, and a great
  // deal of existing code reads it; dropping it would have been a much wider
  // change than this feature warrants. roleId is the authority — `role` is
  // written from it and never independently.
  role: text("role").notNull().default("admin"),
  roleId: integer("role_id").references(() => adminRoles.id),
  isActive: boolean("is_active").default(true),
  // Archive rather than delete: admin_users.id is referenced by audit_logs,
  // ftth_operators and recharge fulfilment, and a hard delete would strip the
  // attribution off history. A truly unreferenced account can still be purged.
  deletedAt: timestamp("deleted_at"),
  lastLogin: timestamp("last_login"),
  /** Signed in with a password someone else set (a temporary one): must choose their own first. Partner Hub logins. */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  passwordChangedAt: timestamp("password_changed_at"),
  /** Wrong passwords since the last good sign-in; every 5th locks the login (LoginGuard). */
  failedLoginCount: integer("failed_login_count").notNull().default(0),
  lockedUntil: timestamp("locked_until"),
  lastFailedLoginAt: timestamp("last_failed_login_at"),
  /** Two-step login (TOTP). Secret sealed with secret-box; null = not set up. Never sent to a browser. */
  mfaSecret: text("mfa_secret"),
  mfaEnabledAt: timestamp("mfa_enabled_at"),
  /** The 30-second step of the last code accepted: the same code can't be used twice. */
  mfaLastStep: integer("mfa_last_step"),
  /** SHA-256 of each unused backup code. */
  mfaBackupCodes: jsonb("mfa_backup_codes").$type<string[]>(),
  /** During setup, before the first code proves the app has it. */
  mfaPendingSecret: text("mfa_pending_secret"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const adminRolesRelations = relations(adminRoles, ({ many }) => ({
  capabilities: many(adminRoleCapabilities),
  users: many(adminUsers),
}));

export const adminRoleCapabilitiesRelations = relations(adminRoleCapabilities, ({ one }) => ({
  role: one(adminRoles, { fields: [adminRoleCapabilities.roleId], references: [adminRoles.id] }),
}));

export type AdminRole = typeof adminRoles.$inferSelect;
export type AdminRoleCapability = typeof adminRoleCapabilities.$inferSelect;

// Relations
// Relations — PHASE 1: All serviceProviders references replaced with employees
export const usersRelations = relations(users, ({ many, one }) => ({
  serviceRequests: many(serviceRequests),
  productOrders: many(productOrders),
  cartItems: many(cartItems),
  customer: one(customers, {
    fields: [users.id],
    references: [customers.userId],
  }),
  employee: one(employees, {
    fields: [users.id],
    references: [employees.userId],
  }),
  referredBy: one(users, {
    fields: [users.referredById],
    references: [users.id],
  }),
}));

export const customersRelations = relations(customers, ({ one }) => ({
  user: one(users, {
    fields: [customers.userId],
    references: [users.id],
  }),
}));

export const employeesRelations = relations(employees, ({ one, many }) => ({
  user: one(users, {
    fields: [employees.userId],
    references: [users.id],
  }),
  serviceRequests: many(serviceRequests),
  walletTransactions: many(walletTransactions),
}));

// serviceProvidersRelations DELETED — table no longer exists

export const serviceRequestsRelations = relations(serviceRequests, ({ one }) => ({
  user: one(users, {
    fields: [serviceRequests.userId],
    references: [users.id],
  }),
  employee: one(employees, {
    fields: [serviceRequests.providerId],
    references: [employees.id],
  }),
}));

export const walletTransactionsRelations = relations(walletTransactions, ({ one }) => ({
  employee: one(employees, {
    fields: [walletTransactions.providerId],
    references: [employees.id],
  }),
  serviceRequest: one(serviceRequests, {
    fields: [walletTransactions.serviceRequestId],
    references: [serviceRequests.id],
  }),
}));

export const productOrdersRelations = relations(productOrders, ({ one, many }) => ({
  user: one(users, {
    fields: [productOrders.userId],
    references: [users.id],
  }),
  returnRequests: many(returnRequests),
  paymentTransactions: many(paymentTransactions),
}));

export const invoiceRelations = relations(invoices, ({ one }) => ({
  user: one(users, {
    fields: [invoices.userId],
    references: [users.id],
  }),
}));

export const serviceCategoriesRelations = relations(serviceCategories, ({ many }) => ({
  services: many(services),
}));

export const servicesRelations = relations(services, ({ one }) => ({
  category: one(serviceCategories, {
    fields: [services.categoryId],
    references: [serviceCategories.id],
  }),
}));

// PHASE 10: Payment transaction relations
export const paymentTransactionsRelations = relations(paymentTransactions, ({ one, many }) => ({
  order: one(productOrders, {
    fields: [paymentTransactions.orderId],
    references: [productOrders.orderId],
  }),
  serviceRequest: one(serviceRequests, {
    fields: [paymentTransactions.serviceRequestId],
    references: [serviceRequests.id],
  }),
  refunds: many(refunds),
}));

// PHASE 10: Return request relations
export const returnRequestsRelations = relations(returnRequests, ({ one }) => ({
  order: one(productOrders, {
    fields: [returnRequests.orderId],
    references: [productOrders.orderId],
  }),
  user: one(users, {
    fields: [returnRequests.userId],
    references: [users.id],
  }),
}));

// PHASE 10: Refund relations
export const refundsRelations = relations(refunds, ({ one }) => ({
  paymentTransaction: one(paymentTransactions, {
    fields: [refunds.paymentTransactionId],
    references: [paymentTransactions.id],
  }),
  returnRequest: one(returnRequests, {
    fields: [refunds.returnRequestId],
    references: [returnRequests.id],
  }),
}));

export const cartItemsRelations = relations(cartItems, ({ one }) => ({
  user: one(users, {
    fields: [cartItems.userId],
    references: [users.id],
  }),
  product: one(products, {
    fields: [cartItems.productId],
    references: [products.id],
  }),
}));

// PHASE 11: Product Catalog relations
export const productCategoriesRelations = relations(productCategories, ({ many }) => ({
  brands: many(productBrands),
  products: many(products),
}));

export const productBrandsRelations = relations(productBrands, ({ one, many }) => ({
  category: one(productCategories, {
    fields: [productBrands.categoryId],
    references: [productCategories.id],
  }),
  products: many(products),
}));

export const productsRelations = relations(products, ({ one, many }) => ({
  productCategory: one(productCategories, {
    fields: [products.categoryId],
    references: [productCategories.id],
  }),
  brand: one(productBrands, {
    fields: [products.brandId],
    references: [productBrands.id],
  }),
  variants: many(productVariants),
  productImages: many(productImages),
  cartItems: many(cartItems),
}));

export const productVariantsRelations = relations(productVariants, ({ one, many }) => ({
  product: one(products, {
    fields: [productVariants.productId],
    references: [products.id],
  }),
  images: many(productImages),
}));

export const productImagesRelations = relations(productImages, ({ one }) => ({
  product: one(products, {
    fields: [productImages.productId],
    references: [products.id],
  }),
  variant: one(productVariants, {
    fields: [productImages.variantId],
    references: [productVariants.id],
  }),
}));

// Zod schemas
export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertCustomerSchema = createInsertSchema(customers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertEmployeeSchema = createInsertSchema(employees).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

// insertServiceProviderSchema DELETED — serviceProviders table removed (Phase 1)

export const insertServiceRequestSchema = createInsertSchema(serviceRequests).omit({
  id: true,
  serviceId: true,
  createdAt: true,
  updatedAt: true,
});

export const insertProductOrderSchema = createInsertSchema(productOrders).omit({
  id: true,
  orderId: true,
  createdAt: true,
  updatedAt: true,
});

export const insertProductSchema = createInsertSchema(products).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

// PHASE 11: Product Catalog schemas
export const insertProductCategorySchema = createInsertSchema(productCategories).omit({
  id: true,
  createdAt: true,
});

export const insertProductBrandSchema = createInsertSchema(productBrands).omit({
  id: true,
  createdAt: true,
});

export const insertProductVariantSchema = createInsertSchema(productVariants).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertProductImageSchema = createInsertSchema(productImages).omit({
  id: true,
  createdAt: true,
});

export const insertCartItemSchema = createInsertSchema(cartItems).omit({
  id: true,
  createdAt: true,
});

export const insertInvoiceSchema = createInsertSchema(invoices).omit({
  id: true,
  invoiceId: true,
  createdAt: true,
});

export const insertOtpVerificationSchema = createInsertSchema(otpVerifications).omit({
  id: true,
  createdAt: true,
});

export const insertAdminUserSchema = createInsertSchema(adminUsers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertWalletTransactionSchema = createInsertSchema(walletTransactions).omit({
  id: true,
  createdAt: true,
});


export const insertServiceablePincodeSchema = createInsertSchema(serviceablePincodes).omit({
  createdAt: true,
});



// PHASE 2: Platform config and audit logs schemas
export const insertPlatformConfigSchema = createInsertSchema(platformConfig);

export const insertAuditLogSchema = createInsertSchema(auditLogs).omit({
  id: true,
  createdAt: true,
});

// PHASE 7: Support ticket schemas
export const insertSupportTicketSchema = createInsertSchema(supportTickets).omit({
  id: true,
  ticketId: true,
  createdAt: true,
  updatedAt: true,
});

export const insertTicketMessageSchema = createInsertSchema(ticketMessages).omit({
  id: true,
  createdAt: true,
});

// PHASE 5: Service charge and shipment schemas
export const insertServiceChargeSchema = createInsertSchema(serviceCharges).omit({
  id: true,
  createdAt: true,
});

export const insertShipmentSchema = createInsertSchema(shipments).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertServiceOtpSchema = createInsertSchema(serviceOtps).omit({
  id: true,
  createdAt: true,
});

// PHASE 8: Rating schema
export const insertRatingSchema = createInsertSchema(ratings).omit({
  id: true,
  createdAt: true,
});

// PHASE 9: Social Auth & Notifications schemas
export const insertSocialAuthSchema = createInsertSchema(socialAuthProviders).omit({
  id: true,
  createdAt: true,
});

export const insertDeviceTokenSchema = createInsertSchema(deviceTokens).omit({
  id: true,
  createdAt: true,
  lastUsedAt: true,
});

export const insertNotificationSchema = createInsertSchema(notifications).omit({
  id: true,
  createdAt: true,
  isRead: true,
});

// PHASE 10: Payment transaction, return request, refund schemas
export const insertPaymentTransactionSchema = createInsertSchema(paymentTransactions).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertReturnRequestSchema = createInsertSchema(returnRequests).omit({
  id: true,
  requestId: true,
  createdAt: true,
  updatedAt: true,
});

export const insertRefundSchema = createInsertSchema(refunds).omit({
  id: true,
  refundId: true,
  createdAt: true,
  updatedAt: true,
});

export const insertServiceCategorySchema = createInsertSchema(serviceCategories).omit({
  id: true,
  createdAt: true,
});

export const insertServiceSchema = createInsertSchema(services).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

// Types
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;

export type InsertCustomer = z.infer<typeof insertCustomerSchema>;
export type Customer = typeof customers.$inferSelect;

export type InsertEmployee = z.infer<typeof insertEmployeeSchema>;
export type Employee = typeof employees.$inferSelect;

// InsertServiceProvider and ServiceProvider types DELETED — serviceProviders table removed (Phase 1)

export type InsertServiceRequest = z.infer<typeof insertServiceRequestSchema>;
export type ServiceRequest = typeof serviceRequests.$inferSelect;

export type InsertProductOrder = z.infer<typeof insertProductOrderSchema>;
export type ProductOrder = typeof productOrders.$inferSelect;

export type InsertProduct = z.infer<typeof insertProductSchema>;
export type Product = typeof products.$inferSelect;

// PHASE 11: Product Catalog types
export type ProductCategory = typeof productCategories.$inferSelect;
export type InsertProductCategory = z.infer<typeof insertProductCategorySchema>;

export type ProductBrand = typeof productBrands.$inferSelect;
export type InsertProductBrand = z.infer<typeof insertProductBrandSchema>;

export type ProductVariant = typeof productVariants.$inferSelect;
export type InsertProductVariant = z.infer<typeof insertProductVariantSchema>;

export type ProductImage = typeof productImages.$inferSelect;
export type InsertProductImage = z.infer<typeof insertProductImageSchema>;

export type InsertCartItem = z.infer<typeof insertCartItemSchema>;
export type CartItem = typeof cartItems.$inferSelect;

export type InsertInvoice = z.infer<typeof insertInvoiceSchema>;
export type Invoice = typeof invoices.$inferSelect;

export type InsertOtpVerification = z.infer<typeof insertOtpVerificationSchema>;
export type OtpVerification = typeof otpVerifications.$inferSelect;

export type InsertAdminUser = z.infer<typeof insertAdminUserSchema>;
export type AdminUser = typeof adminUsers.$inferSelect;

export type InsertWalletTransaction = z.infer<typeof insertWalletTransactionSchema>;
export type WalletTransaction = typeof walletTransactions.$inferSelect;

export type InsertServiceablePincode = z.infer<typeof insertServiceablePincodeSchema>;
export type ServiceablePincode = typeof serviceablePincodes.$inferSelect;

export type InsertDistrict = z.infer<typeof insertDistrictSchema>;
export type District = typeof districts.$inferSelect;

// PHASE 2: New types
export type InsertPlatformConfig = z.infer<typeof insertPlatformConfigSchema>;
export type PlatformConfig = typeof platformConfig.$inferSelect;

export type InsertAuditLog = z.infer<typeof insertAuditLogSchema>;
export type AuditLog = typeof auditLogs.$inferSelect;

// PHASE 3: Wallet and Inventory schemas
export const insertPartnerWalletSchema = createInsertSchema(partnerWallets).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertWithdrawalRequestSchema = createInsertSchema(withdrawalRequests).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertWalletTransactionV2Schema = createInsertSchema(walletTransactionsV2).omit({
  id: true,
  createdAt: true,
});

export const insertInventoryItemSchema = createInsertSchema(inventoryItems).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertInventoryTransactionSchema = createInsertSchema(inventoryTransactions).omit({
  id: true,
  createdAt: true,
});

// PHASE 3: Types
export type PartnerWallet = typeof partnerWallets.$inferSelect;
export type WalletTransactionV2 = typeof walletTransactionsV2.$inferSelect;
export type WithdrawalRequest = typeof withdrawalRequests.$inferSelect;
export type InsertWalletTransactionV2 = z.infer<typeof insertWalletTransactionV2Schema>;

export type InventoryItem = typeof inventoryItems.$inferSelect;
export type InsertInventoryItem = z.infer<typeof insertInventoryItemSchema>;

export type InventoryTransaction = typeof inventoryTransactions.$inferSelect;
export type InsertInventoryTransaction = z.infer<typeof insertInventoryTransactionSchema>;

// PHASE 7: Support types
export type SupportTicket = typeof supportTickets.$inferSelect;
export type InsertSupportTicket = z.infer<typeof insertSupportTicketSchema>;

export type TicketMessage = typeof ticketMessages.$inferSelect;
export type InsertTicketMessage = z.infer<typeof insertTicketMessageSchema>;

// PHASE 5: Service charge and shipment types
export type ServiceCharge = typeof serviceCharges.$inferSelect;
export type InsertServiceCharge = z.infer<typeof insertServiceChargeSchema>;

export type Shipment = typeof shipments.$inferSelect;
export type InsertShipment = z.infer<typeof insertShipmentSchema>;

export type ServiceOtp = typeof serviceOtps.$inferSelect;
export type InsertServiceOtp = z.infer<typeof insertServiceOtpSchema>;

// PHASE 8: Rating types
export type Rating = typeof ratings.$inferSelect;
export type InsertRating = z.infer<typeof insertRatingSchema>;

// PHASE 9: Social Auth & Notification types
export type SocialAuthProvider = typeof socialAuthProviders.$inferSelect;
export type InsertSocialAuth = z.infer<typeof insertSocialAuthSchema>;

export type DeviceToken = typeof deviceTokens.$inferSelect;
export type InsertDeviceToken = z.infer<typeof insertDeviceTokenSchema>;

export type Notification = typeof notifications.$inferSelect;
export type InsertNotification = z.infer<typeof insertNotificationSchema>;

export type NotificationCampaign = typeof notificationCampaigns.$inferSelect;
export type InsertNotificationCampaign = typeof notificationCampaigns.$inferInsert;

export type TechnicianType = typeof technicianTypes.$inferSelect;
export type InsertTechnicianType = typeof technicianTypes.$inferInsert;

export type ManualBill = typeof manualBills.$inferSelect;
export type InsertManualBill = typeof manualBills.$inferInsert;

/** One line on a counter-sale bill. */
export interface ManualBillItem {
  description: string;
  quantity: number;
  unitPrice: number;
  total: number;
}

// PHASE 10: Payment, Return, Refund types
export type PaymentTransaction = typeof paymentTransactions.$inferSelect;
export type InsertPaymentTransaction = z.infer<typeof insertPaymentTransactionSchema>;

export type ReturnRequest = typeof returnRequests.$inferSelect;
export type InsertReturnRequest = z.infer<typeof insertReturnRequestSchema>;

export type Refund = typeof refunds.$inferSelect;
export type InsertRefund = z.infer<typeof insertRefundSchema>;

// PHASE 12: Refresh Tokens — persisted in DB instead of in-memory Map
export const refreshTokens = pgTable("refresh_tokens", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text("token_hash").notNull().unique(), // SHA-256 hash of the refresh token
  userRole: text("user_role").notNull(), // 'user', 'serviceman', 'admin'
  deviceInfo: text("device_info"), // Optional: device identifier for multi-device support
  /** The sign-in this token belongs to (auth_sessions); carried across every rotation. Null on tokens from before sessions. */
  sessionId: integer("session_id"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  tokenHashIdx: uniqueIndex("refresh_tokens_hash_idx").on(table.tokenHash),
  userIdx: index("refresh_tokens_user_idx").on(table.userId),
  expiresIdx: index("refresh_tokens_expires_idx").on(table.expiresAt),
}));

/**
 * One row per sign-in: an app login (users) or a website login (admin_users —
 * staff, Partner Hub, operators). What it is, where from, when last active,
 * and whether it has ended. Kept 90 days after it ends (SessionService.cleanup).
 * Location is only what Cloudflare tells us (country, sometimes city) — no
 * third-party IP lookups.
 */
export const authSessions = pgTable("auth_sessions", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id, { onDelete: 'cascade' }),
  adminUserId: integer("admin_user_id").references(() => adminUsers.id, { onDelete: 'cascade' }),
  kind: text("kind").notNull(),                 // 'app' | 'web'
  role: text("role"),
  platform: text("platform"),                   // 'android' | 'ios' | 'web' | 'unknown'
  appVersion: text("app_version"),              // the app's build number, when it says
  userAgent: text("user_agent"),
  ip: text("ip"),
  country: text("country"),
  city: text("city"),
  createdAt: timestamp("created_at").notNull(),
  lastSeenAt: timestamp("last_seen_at").notNull(),
  endedAt: timestamp("ended_at"),
  endedReason: text("ended_reason"),            // 'signed_out' | 'ended_by_staff' | 'ended_by_user' | 'replaced'
  endedBy: integer("ended_by"),                 // admin_users.id when staff ended it
  /** Last time this sign-in entered a two-step code (login or step-up before a sensitive action). */
  mfaAt: timestamp("mfa_at"),
}, (t) => ({
  userIdx: index("auth_sessions_user_idx").on(t.userId),
  adminIdx: index("auth_sessions_admin_idx").on(t.adminUserId),
}));
export type AuthSession = typeof authSessions.$inferSelect;

export const insertRefreshTokenSchema = createInsertSchema(refreshTokens).omit({
  id: true,
  createdAt: true,
});

export type ServiceCategory = typeof serviceCategories.$inferSelect;
export type InsertServiceCategory = z.infer<typeof insertServiceCategorySchema>;

export type ServiceItem = typeof services.$inferSelect;
export type InsertServiceItem = z.infer<typeof insertServiceSchema>;

export type RefreshToken = typeof refreshTokens.$inferSelect;
export type InsertRefreshToken = z.infer<typeof insertRefreshTokenSchema>;

// ==================== FTTH — PHASE 0 ====================
// Broadband (fibre) operators sell their own plans through UniteFix. An operator
// is a LOW-TRUST admin: they sign in to the same dashboard as staff but must
// never reach a staff route.
//
// Operator identity lives in `admin_users.role = 'operator'`, NOT in
// `userRoleEnum`. Two reasons:
//   1. `users.role` is the mobile account table; the dashboard never reads it,
//      so an operator there could not sign in at all.
//   2. `admin_users.role` is plain text, so this needs no ALTER TYPE — and
//      `authenticateAdmin` already refuses every role that is not admin /
//      super_admin, which means all ~90 existing /api/admin/* routes reject an
//      operator token on day one with no per-route allowlist to keep in sync.

export const ftthOperatorStatusEnum = pgEnum('ftth_operator_status', [
  'pending_approval',
  'active',
  'paused',
  'disabled',
]);

export const ftthOperators = pgTable("ftth_operators", {
  id: serial("id").primaryKey(),

  // Null until a super_admin approves the application and mints the login.
  // An application therefore exists with no way to sign in, which is the point.
  adminUserId: integer("admin_user_id").unique().references(() => adminUsers.id),

  companyName: text("company_name").notNull(),
  legalName: text("legal_name"),
  gstin: text("gstin"),
  contactName: text("contact_name"),
  contactEmail: text("contact_email").notNull(),
  contactPhone: text("contact_phone").notNull(),

  // How the operator appears in the customer app's operator list.
  logoUrl: text("logo_url"),
  brandColor: text("brand_color"),

  status: ftthOperatorStatusEnum("status").notNull().default('pending_approval'),

  // Commercial terms are PER OPERATOR — you will not agree the same lead bounty
  // with every ISP. Null falls back to FTTH_CONFIG.DEFAULT_* platform config.
  leadFeePaise: integer("lead_fee_paise"),
  convenienceFeePaise: integer("convenience_fee_paise"),

  approvedByAdminId: integer("approved_by_admin_id").references(() => adminUsers.id),
  approvedAt: timestamp("approved_at"),
  rejectionReason: text("rejection_reason"),

  // The party this operator IS. An ISP is one vertical of a business partner;
  // this row keeps the FTTH-specific terms and the party row keeps the rest.
  // Nullable until the backfill has run, NOT NULL after.
  businessPartnerId: integer("business_partner_id").references((): any => businessPartners.id),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  adminUserIdx: uniqueIndex("ftth_operators_admin_user_idx").on(table.adminUserId),
  businessPartnerIdx: uniqueIndex("ftth_operators_business_partner_idx").on(table.businessPartnerId),
  statusIdx: index("ftth_operators_status_idx").on(table.status),
}));

// Serviceability. With one operator you can list everyone; at fifteen across the
// district, a customer in Yellapur must not be offered an ISP that only wires
// Karwar. Joins to the existing coverage model — `serviceable_pincodes.pincode`
// is already a text primary key.
export const ftthOperatorPincodes = pgTable("ftth_operator_pincodes", {
  operatorId: integer("operator_id").notNull().references(() => ftthOperators.id, { onDelete: 'cascade' }),
  pincode: text("pincode").notNull().references(() => serviceablePincodes.pincode),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.operatorId, table.pincode] }),
  pincodeIdx: index("ftth_operator_pincodes_pincode_idx").on(table.pincode),
}));

export const ftthOperatorsRelations = relations(ftthOperators, ({ one, many }) => ({
  adminUser: one(adminUsers, {
    fields: [ftthOperators.adminUserId],
    references: [adminUsers.id],
  }),
  pincodes: many(ftthOperatorPincodes),
}));

export const ftthOperatorPincodesRelations = relations(ftthOperatorPincodes, ({ one }) => ({
  operator: one(ftthOperators, {
    fields: [ftthOperatorPincodes.operatorId],
    references: [ftthOperators.id],
  }),
}));

// The public application form. adminUserId/status/approval columns are omitted
// deliberately — an applicant must not be able to approve themselves by posting
// extra fields.
export const insertFtthOperatorSchema = createInsertSchema(ftthOperators).pick({
  companyName: true,
  legalName: true,
  gstin: true,
  contactName: true,
  contactEmail: true,
  contactPhone: true,
});

export type FtthOperator = typeof ftthOperators.$inferSelect;
export type InsertFtthOperator = z.infer<typeof insertFtthOperatorSchema>;
export type FtthOperatorPincode = typeof ftthOperatorPincodes.$inferSelect;

// ==================== FTTH — PHASE 1+ ====================
// Plans, connections, leads, recharges and the operator ledger.
//
// MONEY IS INTEGER PAISE throughout, matching payment_transactions.amount.
// Decimals were the earlier draft's choice and would have meant converting at
// every Razorpay boundary, which is exactly where rounding errors become real
// money.

export const ftthConnectionStatusEnum = pgEnum('ftth_connection_status', [
  'pending_id',   // operator has not mapped an ISP customer id yet
  'active',
  'suspended',
  'closed',
]);

export const ftthIdRequestStatusEnum = pgEnum('ftth_id_request_status', [
  'pending', 'approved', 'rejected',
]);

export const ftthLeadStatusEnum = pgEnum('ftth_lead_status', [
  'new', 'contacted', 'converted', 'closed',
]);

export const ftthRechargeStatusEnum = pgEnum('ftth_recharge_status', [
  'created',   // order raised, customer has not paid
  'pending',   // payment in flight
  'success',
  'failed',
  'refunded',
]);

export const ftthLedgerEntryTypeEnum = pgEnum('ftth_ledger_entry_type', [
  'recharge_collected',  // + owed to the operator
  'platform_fee',        // − UniteFix's convenience fee
  'lead_fee',            // − bounty the operator owes UniteFix
  'settlement_paid',     // − money actually remitted
  'adjustment',          // ± manual correction
]);

/**
 * Operator-authored plans.
 *
 * `speedMbps` and `durationMonths` are FREE INTEGERS — never an enum, never a
 * hardcoded ladder. Operator A sells 30/50/100, operator B sells 40/60/200, a
 * third sells 25/75. Nothing in the schema, API or UI may contain a speed list:
 * every speed and duration shown anywhere is derived from these rows. Onboarding
 * an ISP with an unusual tier must never require a deploy.
 *
 * `name`, `dataLimitGb` and `benefits` exist because ISPs do not sell a clean
 * (speed × duration) grid — "100 Mbps + IPTV", "40 Mbps, 3.3 TB FUP". A rigid
 * two-axis schema would force a migration the first time one of those appears.
 *
 * The matrix is deliberately allowed to be SPARSE: 30 Mbps at 1 and 6 months but
 * not 3 is a legitimate catalogue, and the UI honours it.
 */
export const ftthPlans = pgTable("ftth_plans", {
  id: serial("id").primaryKey(),
  operatorId: integer("operator_id").notNull().references(() => ftthOperators.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  speedMbps: integer("speed_mbps").notNull(),
  durationMonths: integer("duration_months").notNull(),
  // Set for a plan sold in days (30 days, 28 days): it ends 11:59 PM IST on its
  // last day, and durationMonths holds the nearest month count. See shared/ftth-duration.ts.
  durationDays: integer("duration_days"),
  listPricePaise: integer("list_price_paise").notNull(),   // GST-inclusive, as the operator quotes it
  discountPaise: integer("discount_paise").notNull().default(0),
  dataLimitGb: integer("data_limit_gb"),                   // null = unlimited / no FUP
  benefits: jsonb("benefits"),                             // ["OTT pack", "Free installation"]
  isRecommended: boolean("is_recommended").notNull().default(false), // Admin/Operator push to 1-Year/Best Value
  badgeText: text("badge_text"),                           // e.g. "Recommended", "Best Value • Save ₹1,800"
  sortOrder: integer("sort_order").notNull().default(0),
  // Plans are SOFT-deleted only — ftth_recharges holds an FK to them.
  isActive: boolean("is_active").notNull().default(true),
  /**
   * Operator deleted it. Distinct from isActive=false ("hidden"): a hidden
   * plan still shows in the operator's catalogue to be re-shown; a deleted one
   * is gone from every list. The row stays because recharges point at it.
   * A plan nothing points at is hard-deleted instead.
   */
  deletedAt: timestamp("deleted_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  operatorActiveIdx: index("ftth_plans_operator_active_idx").on(table.operatorId, table.isActive),
  operatorSpeedIdx: index("ftth_plans_operator_speed_idx").on(table.operatorId, table.speedMbps),
}));

/** What an add-on is, so a bill can group and label them consistently. */
export const ftthAddonKindEnum = pgEnum('ftth_addon_kind', [
  'telephone', 'ott', 'iptv', 'static_ip', 'installation', 'other',
]);

/**
 * How a catalogue price turns into a line on a specific plan.
 *
 *   flat       — charged once, whatever the plan's term (an OTT pack, a setup fee)
 *   per_month  — multiplied by the plan's durationMonths (telephone rental)
 *
 * This is what lets the price live in ONE place. The first version of add-ons
 * priced each plan separately precisely because telephone on a 12-month plan is
 * the twelve-month charge; with a basis, the catalogue holds ₹118 once and every
 * plan derives its own figure.
 */
export const ftthPricingBasisEnum = pgEnum('ftth_pricing_basis', ['flat', 'per_month']);

/**
 * The operator's master list of add-ons, priced once.
 *
 * Strictly PER OPERATOR. Every ISP negotiates its own rate with Hotstar and its
 * own telephone rental; a shared catalogue would mean either one price for all
 * or an override on every row, which is the per-plan problem again one level up.
 *
 * `exclusiveGroup` says "at most one of these per plan": Hotstar Basic and
 * Hotstar Premium share a group, so a customer cannot buy both. Enforced in
 * quote(), not only in the UI.
 *
 * No logo column yet — decided: icons come from `kind` until Phase 4.
 */
export const ftthAddonCatalog = pgTable("ftth_addon_catalog", {
  id: serial("id").primaryKey(),
  operatorId: integer("operator_id").notNull().references(() => ftthOperators.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),                            // "Netflix Basic", "Telephone"
  kind: ftthAddonKindEnum("kind").notNull().default('other'),
  description: text("description"),
  pricingBasis: ftthPricingBasisEnum("pricing_basis").notNull().default('flat'),
  defaultPricePaise: integer("default_price_paise").notNull(),
  // What a link inherits when it does not say otherwise.
  defaultOptional: boolean("default_optional").notNull().default(true),
  exclusiveGroup: text("exclusive_group"),
  sortOrder: integer("sort_order").notNull().default(0),
  // Soft-retired: links keep pointing here, recharges keep their snapshot, and
  // the operator gets it back with its price when the season returns.
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  operatorIdx: index("ftth_addon_catalog_operator_idx").on(table.operatorId, table.isActive),
  operatorNameIdx: uniqueIndex("ftth_addon_catalog_operator_name_idx").on(table.operatorId, table.name),
}));

/**
 * Extras billed alongside a broadband plan — telephone rental, an OTT pack, a
 * static IP.
 *
 * ADDITIVE, never a re-description of the plan price. `listPricePaise` on the
 * plan stays exactly what it always was — the broadband line — and every add-on
 * is charged ON TOP of it. That is the whole reason this is a separate table
 * rather than a breakdown field: folding the components into the plan price
 * would have silently repriced every live plan the moment someone itemised one.
 * A plan with no add-ons costs precisely what it costs today.
 *
 * NOW A LINK. A row attaches one catalogue item to one plan. The price is the
 * catalogue's — derived through its pricing basis — unless `priceOverridePaise`
 * says otherwise for this plan alone. Change the catalogue and every plan
 * without an override follows; a negotiated "₹99 OTT on the annual plan only"
 * is one override on one link.
 *
 * `label`, `kind` and `amountPaise` remain for rows written before the
 * catalogue existed (`catalogId IS NULL`). Those price exactly as they always
 * did, which is what makes this deployable without a freeze. They go away in
 * Phase 4, after the backfill has had a full cycle to prove itself.
 *
 * Mandatory add-ons are always billed. Optional ones the customer chooses, and
 * the choice is frozen onto the recharge row so a bill reprinted later shows
 * what was actually bought rather than what is on sale now.
 */
export const ftthPlanAddons = pgTable("ftth_plan_addons", {
  id: serial("id").primaryKey(),
  planId: integer("plan_id").notNull().references(() => ftthPlans.id, { onDelete: 'cascade' }),
  // The link. Null only on legacy rows.
  catalogId: integer("catalog_id").references(() => ftthAddonCatalog.id, { onDelete: 'restrict' }),
  // Beats the catalogue for this plan only. Null = follow the catalogue.
  priceOverridePaise: integer("price_override_paise"),
  // Legacy self-description; authoritative only while catalogId is null.
  label: text("label").notNull(),                          // "Telephone", "OTT Pack"
  kind: ftthAddonKindEnum("kind").notNull().default('other'),
  amountPaise: integer("amount_paise").notNull(),
  // false = always billed with the plan; true = the customer opts in.
  isOptional: boolean("is_optional").notNull().default(false),
  description: text("description"),
  sortOrder: integer("sort_order").notNull().default(0),
  // Soft-disabled rather than deleted: recharge rows freeze their own snapshot,
  // but keeping the row means an operator can retire a pack without losing it.
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  planIdx: index("ftth_plan_addons_plan_idx").on(table.planId, table.isActive),
  catalogIdx: index("ftth_plan_addons_catalog_idx").on(table.catalogId),
}));

export type FtthAddonCatalogItem = typeof ftthAddonCatalog.$inferSelect;
export type InsertFtthAddonCatalogItem = typeof ftthAddonCatalog.$inferInsert;
export type FtthPlanAddon = typeof ftthPlanAddons.$inferSelect;
export type InsertFtthPlanAddon = typeof ftthPlanAddons.$inferInsert;

/**
 * A customer's connection with one operator.
 *
 * `validTill` is the SINGLE source of truth for expiry. The earlier draft
 * carried `nextRenewalDate` here and `validFrom`/`validTo` on the recharge;
 * duplicated state like that drifts. Recharge rows keep periodStart/periodEnd
 * as history only.
 */
export const ftthConnections = pgTable("ftth_connections", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id),
  operatorId: integer("operator_id").notNull().references(() => ftthOperators.id),
  ispConnectionId: text("isp_connection_id"),   // e.g. POORVI-9912; null until assigned
  status: ftthConnectionStatusEnum("status").notNull().default('pending_id'),
  currentPlanId: integer("current_plan_id").references(() => ftthPlans.id),
  validTill: timestamp("valid_till"),
  customerName: text("customer_name"),
  customerPhone: text("customer_phone"),
  customerEmail: text("customer_email"),
  installationAddress: text("installation_address"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  // One connection per user PER OPERATOR (when userId is assigned).
  userOperatorIdx: index("ftth_conn_user_operator_idx").on(table.userId, table.operatorId),
  // The same ISP id cannot be mapped to two connections under the same operator.
  ispIdIdx: uniqueIndex("ftth_conn_isp_id_idx").on(table.operatorId, table.ispConnectionId),
  operatorPhoneIdx: index("ftth_conn_op_phone_idx").on(table.operatorId, table.customerPhone),
  operatorStatusIdx: index("ftth_conn_operator_status_idx").on(table.operatorId, table.status),
  validTillIdx: index("ftth_conn_valid_till_idx").on(table.validTill),
}));

/**
 * Every mobile number a broadband subscriber has had. The connection — its
 * ISP id, recharges and history — never changes; only which number (and so
 * which UniteFix member) it belongs to. A number is never deleted: when it is
 * replaced or suspended its row is closed with when, why and by whom.
 */
export const ftthConnectionPhones = pgTable("ftth_connection_phones", {
  id: serial("id").primaryKey(),
  connectionId: integer("connection_id").notNull().references(() => ftthConnections.id, { onDelete: 'cascade' }),
  phone: text("phone").notNull(),                       // 10 digits
  userId: integer("user_id").references(() => users.id),
  status: text("status").notNull().default('active'),   // active | suspended
  reason: text("reason"),                               // why it was added
  addedByAdminId: integer("added_by_admin_id"),
  endedAt: timestamp("ended_at"),
  endedReason: text("ended_reason"),                    // changed | suspended | … free text
  endedByAdminId: integer("ended_by_admin_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ connIdx: index("ftth_conn_phones_conn_idx").on(t.connectionId) }));
export type FtthConnectionPhone = typeof ftthConnectionPhones.$inferSelect;

/**
 * Renewal reminders already sent: one row per connection, validity end and day
 * (5 days left … ends today). The unique key is what makes the job send each
 * reminder once, however often it runs or the server restarts; a recharge
 * moves valid_till, so the next period gets its own reminders.
 */
export const ftthRenewalReminders = pgTable("ftth_renewal_reminders", {
  id: serial("id").primaryKey(),
  connectionId: integer("connection_id").notNull().references(() => ftthConnections.id, { onDelete: 'cascade' }),
  userId: integer("user_id").notNull(),
  validTill: timestamp("valid_till").notNull(),
  daysLeft: integer("days_left").notNull(),
  sentAt: timestamp("sent_at").notNull().defaultNow(),
}, (t) => ({ onceIdx: uniqueIndex("ftth_renewal_reminders_once").on(t.connectionId, t.validTill, t.daysLeft) }));

/**
 * A partner asking UniteFix to change the bank account its settlements go to.
 * The account on business_partners changes only when a super admin approves,
 * after matching the proof (cancelled cheque / passbook / statement), so a
 * stolen Hub password cannot redirect a payout. One open request per partner.
 */
export const partnerBankChangeRequests = pgTable("partner_bank_change_requests", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references((): any => businessPartners.id, { onDelete: 'cascade' }),
  beneficiaryName: text("beneficiary_name").notNull(),
  accountNumber: text("account_number").notNull(),
  accountNumberEnc: text("account_number_enc"),
  accountNumberHash: text("account_number_hash"),
  ifsc: text("ifsc").notNull(),
  reason: text("reason").notNull(),
  proofUrl: text("proof_url").notNull(),
  proofFileName: text("proof_file_name"),
  // The automatic bank check at request time: verified | failed | manual (not configured).
  checkStatus: text("check_status"),
  checkNameAtBank: text("check_name_at_bank"),
  checkReference: text("check_reference"),
  previousLast4: text("previous_last4"),
  previousIfsc: text("previous_ifsc"),
  status: text("status").notNull().default('pending'),   // pending | approved | rejected | cancelled
  requestedByAdminUserId: integer("requested_by_admin_user_id"),
  decidedByAdminId: integer("decided_by_admin_id"),
  decidedAt: timestamp("decided_at"),
  decisionNote: text("decision_note"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/**
 * The operator's receipt for a paid recharge: a tax invoice (or bill of supply)
 * in the operator's own series, issued to the customer. One per recharge.
 */
export const ftthRechargeReceipts = pgTable("ftth_recharge_receipts", {
  rechargeId: integer("recharge_id").primaryKey().references(() => ftthRecharges.id, { onDelete: 'cascade' }),
  documentId: integer("document_id").notNull(),   // tax_documents.id
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/** "I'm already a customer" — map an existing ISP account to a UniteFix login. */
export const ftthIdRequests = pgTable("ftth_id_requests", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  operatorId: integer("operator_id").notNull().references(() => ftthOperators.id),
  connectionId: integer("connection_id").references(() => ftthConnections.id),
  claimedName: text("claimed_name").notNull(),
  claimedPhone: text("claimed_phone").notNull(),
  claimedAddress: text("claimed_address"),
  claimedIspId: text("claimed_isp_id"),   // what the customer thinks their id is
  status: ftthIdRequestStatusEnum("status").notNull().default('pending'),
  rejectionReason: text("rejection_reason"),
  reviewedByAdminId: integer("reviewed_by_admin_id").references(() => adminUsers.id),
  reviewedAt: timestamp("reviewed_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  operatorStatusIdx: index("ftth_id_req_operator_status_idx").on(table.operatorId, table.status),
  userIdx: index("ftth_id_req_user_idx").on(table.userId),
}));

/** "I want a new connection" — the lead-generation revenue line. */
export const ftthLeads = pgTable("ftth_leads", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  operatorId: integer("operator_id").notNull().references(() => ftthOperators.id),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  address: text("address").notNull(),
  pincode: text("pincode").notNull(),
  notes: text("notes"),
  status: ftthLeadStatusEnum("status").notNull().default('new'),
  convertedConnectionId: integer("converted_connection_id").references(() => ftthConnections.id),
  // Snapshot at conversion — renegotiating the bounty must not re-price history.
  leadFeePaise: integer("lead_fee_paise"),
  convertedAt: timestamp("converted_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  operatorStatusIdx: index("ftth_leads_operator_status_idx").on(table.operatorId, table.status),
  userIdx: index("ftth_leads_user_idx").on(table.userId),
}));

/**
 * One recharge transaction.
 *
 * Everything priced is SNAPSHOT onto this row at initiate. Storing only planId —
 * the earlier draft's design — means editing the ₹471 plan tomorrow silently
 * re-prices every historic recharge. `billing-engine.ts:9` already establishes
 * this pattern for bookings; this is the same idea.
 */
export const ftthRecharges = pgTable("ftth_recharges", {
  id: serial("id").primaryKey(),
  connectionId: integer("connection_id").notNull().references(() => ftthConnections.id),
  planId: integer("plan_id").notNull().references(() => ftthPlans.id),

  // --- frozen snapshot ---
  planName: text("plan_name").notNull(),
  speedMbps: integer("speed_mbps").notNull(),
  durationMonths: integer("duration_months").notNull(),
  durationDays: integer("duration_days"),   // set when the plan was sold in days
  listPricePaise: integer("list_price_paise").notNull(),
  discountPaise: integer("discount_paise").notNull().default(0),
  // The add-ons actually bought, frozen at purchase: [{label, kind, amountPaise}].
  // Frozen rather than joined, for the same reason booking pricing is frozen —
  // a receipt reprinted next year must show what was sold, not today's catalogue.
  addonsSnapshot: jsonb("addons_snapshot"),
  addonsTotalPaise: integer("addons_total_paise").notNull().default(0),
  convenienceFeePaise: integer("convenience_fee_paise").notNull().default(0),
  gstOnConvenienceFeePaise: integer("gst_on_convenience_fee_paise").notNull().default(0),
  totalPaise: integer("total_paise").notNull(),              // what the customer pays
  operatorPayablePaise: integer("operator_payable_paise").notNull(),
  platformRevenuePaise: integer("platform_revenue_paise").notNull(),

  razorpayOrderId: text("razorpay_order_id"),
  razorpayPaymentId: text("razorpay_payment_id"),
  status: ftthRechargeStatusEnum("status").notNull().default('created'),
  periodStart: timestamp("period_start"),
  periodEnd: timestamp("period_end"),
  failureReason: text("failure_reason"),
  // The operator confirming they performed the recharge in their own portal.
  fulfilledAt: timestamp("fulfilled_at"),
  fulfilledByAdminId: integer("fulfilled_by_admin_id").references(() => adminUsers.id),
  /** The customer who started (and pays for) this recharge: may track it even if the connection later changes hands. */
  paidByUserId: integer("paid_by_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  connectionIdx: index("ftth_recharges_connection_idx").on(table.connectionId),
  statusIdx: index("ftth_recharges_status_idx").on(table.status),
  // Unique: one recharge per Razorpay order. Half of what stops a customer
  // opening two orders and paying both.
  razorpayOrderIdx: uniqueIndex("ftth_recharges_rzp_order_idx").on(table.razorpayOrderId),
  razorpayPaymentIdx: index("ftth_recharges_rzp_payment_idx").on(table.razorpayPaymentId),
}));

/**
 * Append-only operator ledger.
 *
 * NOT walletTransactions / walletTransactionsV2 — both are
 * `partnerId → employees.id NOT NULL` (see :258 and :532) and an operator is not
 * an employee. This borrows their shape instead, including the idempotency
 * index technique at :553.
 *
 * `amountPaise` is SIGNED: positive is owed to the operator, negative is paid
 * out or deducted. This is what makes "what do we owe Poorvi this week" a query
 * rather than a spreadsheet, and it is the only place the lead fee accrues.
 */
export const ftthOperatorLedger = pgTable("ftth_operator_ledger", {
  id: serial("id").primaryKey(),
  operatorId: integer("operator_id").notNull().references(() => ftthOperators.id),
  entryType: ftthLedgerEntryTypeEnum("entry_type").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  rechargeId: integer("recharge_id").references(() => ftthRecharges.id),
  leadId: integer("lead_id").references(() => ftthLeads.id),
  balanceBeforePaise: integer("balance_before_paise").notNull().default(0),
  balanceAfterPaise: integer("balance_after_paise").notNull().default(0),
  description: text("description"),
  metadata: jsonb("metadata"),
  createdByAdminId: integer("created_by_admin_id").references(() => adminUsers.id),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  operatorIdx: index("ftth_ledger_operator_idx").on(table.operatorId, table.createdAt),
  // Idempotency. NULLs do not collide in Postgres, so manual `adjustment` and
  // `settlement_paid` rows (which carry neither id) are unaffected.
  rechargeEntryIdx: uniqueIndex("ftth_ledger_recharge_entry_idx").on(table.entryType, table.rechargeId),
  leadEntryIdx: uniqueIndex("ftth_ledger_lead_entry_idx").on(table.entryType, table.leadId),
}));

export const ftthPlansRelations = relations(ftthPlans, ({ one }) => ({
  operator: one(ftthOperators, { fields: [ftthPlans.operatorId], references: [ftthOperators.id] }),
}));

export const ftthConnectionsRelations = relations(ftthConnections, ({ one, many }) => ({
  operator: one(ftthOperators, { fields: [ftthConnections.operatorId], references: [ftthOperators.id] }),
  user: one(users, { fields: [ftthConnections.userId], references: [users.id] }),
  recharges: many(ftthRecharges),
}));

export const ftthRechargesRelations = relations(ftthRecharges, ({ one }) => ({
  connection: one(ftthConnections, { fields: [ftthRecharges.connectionId], references: [ftthConnections.id] }),
  plan: one(ftthPlans, { fields: [ftthRecharges.planId], references: [ftthPlans.id] }),
}));

export type FtthPlan = typeof ftthPlans.$inferSelect;
export type FtthConnection = typeof ftthConnections.$inferSelect;
export type FtthIdRequest = typeof ftthIdRequests.$inferSelect;
export type FtthLead = typeof ftthLeads.$inferSelect;
export type FtthRecharge = typeof ftthRecharges.$inferSelect;
export type FtthLedgerEntry = typeof ftthOperatorLedger.$inferSelect;

// ============================================================================
// SPARE PARTS PROVENANCE & WARRANTY
//
// Before this, a part fitted to a job was a free-text word and a lump sum, in
// two different places: service_charges.parts_used (a column) and
// pricingSnapshot.extraPartsCost (a field inside a JSON blob). Neither
// recorded brand, vendor, warranty length or any proof of purchase, so a
// customer claiming three months later could not be answered at all.
//
// Both write paths now land here. The line items are the source of truth for
// what a job charged for parts; the snapshot figure is derived from them.
// ============================================================================

/**
 * Where a part came from. This is the fact the whole warranty question turns
 * on, and the one nothing used to record.
 */
export const partSourceTypeEnum = pgEnum('part_source_type', [
  'platform',           // UniteFix stock — we warrant it because we sold it
  'approved_vendor',    // A vendor we have a relationship with — they honour it through us
  'technician_local',   // Bought from any local shop — warranty is that shop's paper card
  'customer_supplied',  // The customer bought it. We warrant the fitting and nothing else.
]);

/**
 * Who actually stands behind the part. Derived from the source, but stored
 * rather than computed, because it is printed on the invoice: a certificate
 * saying "UniteFix" over a part we do not back is a promise we did not mean
 * to make and would have to keep.
 */
export const warrantyBackerEnum = pgEnum('warranty_backer', [
  'unitefix',
  'vendor',
  'manufacturer',
  'none',              // no warranty offered on this line
]);

export const warrantyClaimStatusEnum = pgEnum('warranty_claim_status', [
  'open',
  'inspecting',
  'resolved',
  'rejected',
]);

/** The technician verdict that routes who absorbs the cost. */
export const warrantyVerdictEnum = pgEnum('warranty_verdict', [
  'workmanship_fault',  // we fitted it wrong — always ours
  'part_failed',        // the component failed — routed by source
  'customer_damage',    // chargeable
  'out_of_warranty',    // chargeable
  'unrelated',          // nothing to do with the original job
]);

export const costBearerEnum = pgEnum('warranty_cost_bearer', [
  'unitefix',
  'vendor',
  'technician',
  'customer',
]);

export const servicePartItems = pgTable("service_part_items", {
  id: serial("id").primaryKey(),
  serviceRequestId: integer("service_request_id").notNull().references(() => serviceRequests.id),

  partName: text("part_name").notNull(),
  brand: text("brand"),
  category: text("category"),                       // drives the default warranty period

  // What makes 'platform' true rather than asserted. A platform line without
  // this is downgraded to technician_local by resolvePartItem().
  sparePartId: integer("spare_part_id").references((): any => spareParts.id),
  // Set when the technician could not find the part and proposed it.
  proposalId: integer("proposal_id").references((): any => sparePartProposals.id),

  sourceType: partSourceTypeEnum("source_type").notNull().default('technician_local'),
  vendorName: text("vendor_name"),                  // free text until an approved-vendor table exists
  vendorId: integer("vendor_id"),                   // reserved for that table; no FK yet

  // Paise and an explicit quantity, not one ambiguous "cost". Three money
  // conventions already coexist in this schema; integer paise is the one that
  // cannot silently lose half a rupee on a split.
  unitPricePaise: integer("unit_price_paise").notNull().default(0),
  quantity: integer("quantity").notNull().default(1),
  /**
   * The GST rate this line was taxed at on the customer's invoice. Catalogue
   * parts carry their own rate; a local purchase takes the service rate frozen
   * on the booking. Null on rows recorded before parts were taxed.
   */
  gstPercent: decimal("gst_percent", { precision: 4, scale: 2 }),

  warrantyDays: integer("warranty_days").notNull().default(0),
  warrantyBacker: warrantyBackerEnum("warranty_backer").notNull().default('none'),

  // Two dates, deliberately. A vendor's warranty runs from the date on their
  // bill, not from the day we fitted it. A technician fitting a part bought
  // three weeks ago would otherwise have us print an expiry the vendor will
  // not honour — a promise we cannot keep, made in writing.
  vendorBillDate: timestamp("vendor_bill_date"),
  installedAt: timestamp("installed_at"),
  warrantyStartsAt: timestamp("warranty_starts_at"),
  warrantyExpiresAt: timestamp("warranty_expires_at"),

  billPhotoUrl: text("bill_photo_url"),
  serialNumber: text("serial_number"),              // most local parts have none — optional by design

  // Was this sourced with proof? Stored rather than derived because the claim
  // routing reads it long after the fact, and the rule for what counted as
  // documented may change.
  isDocumented: boolean("is_documented").notNull().default(false),

  recordedBy: integer("recorded_by"),               // employee id
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  serviceIdx: index("service_part_items_service_idx").on(table.serviceRequestId),
  expiryIdx: index("service_part_items_expiry_idx").on(table.warrantyExpiresAt),
  sourceIdx: index("service_part_items_source_idx").on(table.sourceType),
}));

export const warrantyClaims = pgTable("warranty_claims", {
  id: serial("id").primaryKey(),
  claimId: text("claim_id").notNull().unique(),
  serviceRequestId: integer("service_request_id").notNull().references(() => serviceRequests.id),
  partItemId: integer("part_item_id").references(() => servicePartItems.id),  // null = a workmanship claim

  raisedByUserId: integer("raised_by_user_id").notNull(),
  // Set only when the office keyed the claim in on the customer's behalf — most
  // warranty calls arrive by telephone. The claim still belongs to the customer;
  // this records who took the call.
  loggedByAdminId: integer("logged_by_admin_id"),
  description: text("description").notNull(),

  status: warrantyClaimStatusEnum("status").notNull().default('open'),
  verdict: warrantyVerdictEnum("verdict"),
  verdictNotes: text("verdict_notes"),
  costBearer: costBearerEnum("cost_bearer"),

  inspectedBy: integer("inspected_by"),             // employee id
  inspectedAt: timestamp("inspected_at"),
  // The revisit booking created to actually fix it, if one was needed.
  resolutionServiceRequestId: integer("resolution_service_request_id"),

  // Partner Hub — partner-first warranty on a partner's job: the partner has
  // until partner_respond_by to take it; a fault that was theirs is charged to them.
  partnerId: integer("partner_id"),
  partnerRespondBy: timestamp("partner_respond_by"),
  partnerTakenAt: timestamp("partner_taken_at"),
  partnerTechnicianId: integer("partner_technician_id"),
  partnerNote: text("partner_note"),
  partnerChargePaise: integer("partner_charge_paise"),

  createdAt: timestamp("created_at").defaultNow(),
  resolvedAt: timestamp("resolved_at"),
}, (table) => ({
  serviceIdx: index("warranty_claims_service_idx").on(table.serviceRequestId),
  statusIdx: index("warranty_claims_status_idx").on(table.status),
  claimIdIdx: uniqueIndex("warranty_claims_claim_id_idx").on(table.claimId),
}));

export type ServicePartItem = typeof servicePartItems.$inferSelect;
export type InsertServicePartItem = typeof servicePartItems.$inferInsert;
export type WarrantyClaim = typeof warrantyClaims.$inferSelect;
export type InsertWarrantyClaim = typeof warrantyClaims.$inferInsert;

// ==================== BUSINESS PARTNERS, SPARE PARTS, B2B ====================
//
// See spare_parts_inventory_plan.md. Two words, deliberately:
//   "partner"          = a TECHNICIAN (employees). Unchanged everywhere.
//   "business partner" = a company that does commerce with UniteFix — an ISP, a
//                        CCTV installer, a computer shop, a consultant.
// Nothing new here uses bare "partner" for the second thing.

export const businessPartnerStatusEnum = pgEnum('business_partner_status', [
  'pending_approval', 'active', 'paused', 'disabled',
]);

/** Admin-managed, like technician_types. A partner may hold several. */
export const partnerVerticals = pgTable("partner_verticals", {
  id: serial("id").primaryKey(),
  code: text("code").notNull().unique(),            // 'isp', 'computer', 'cctv', 'consultation'
  name: text("name").notNull(),
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * The party. Who a business is, how to reach them, what terms they are on, and
 * how they sign in. What they DO is in partner_verticals; anything a vertical
 * needs beyond that lives in its own profile table (ftth_operators is the first).
 */
export const businessPartners = pgTable("business_partners", {
  id: serial("id").primaryKey(),
  partnerCode: text("partner_code").notNull().unique(),   // "BP-0001"
  legalName: text("legal_name").notNull(),
  displayName: text("display_name").notNull(),
  gstin: text("gstin"),
  pan: text("pan"),
  panEnc: text("pan_enc"),
  panHash: text("pan_hash"),
  contactName: text("contact_name"),
  contactPhone: text("contact_phone").notNull(),
  contactEmail: text("contact_email"),
  address: text("address"),
  pincode: text("pincode"),
  district: text("district"),
  status: businessPartnerStatusEnum("status").notNull().default('pending_approval'),

  // Two doors. The web portal signs in through admin_users (today's operator
  // login); the mobile app through users (Truecaller, role business_partner).
  adminUserId: integer("admin_user_id").references(() => adminUsers.id),
  userId: integer("user_id").references(() => users.id),

  // Commerce terms. 0 = prepaid only.
  creditLimitPaise: integer("credit_limit_paise").notNull().default(0),
  paymentTermsDays: integer("payment_terms_days").notNull().default(0),

  // Payout, for verticals where UniteFix owes them. Admin-only to edit — a
  // compromised portal login that can swap an account number redirects the
  // next settlement to the attacker.
  beneficiaryName: text("beneficiary_name"),
  bankAccountNumber: text("bank_account_number"),
  // Encrypted copy + lookup fingerprint (security 3.1; server/lib/pii-box.ts). Filled by PiiSeal.
  bankAccountNumberEnc: text("bank_account_number_enc"),
  bankAccountNumberHash: text("bank_account_number_hash"),
  bankIfsc: text("bank_ifsc"),
  upiId: text("upi_id"),
  cashfreeBeneId: text("cashfree_bene_id"),

  // ── Partner Hub: KYC, tax identity, plan (see shared/hub.ts) ──
  stateCode: text("state_code"),                   // from the GSTIN; decides CGST+SGST vs IGST
  stateName: text("state_name"),
  gstinStatus: text("gstin_status").notNull().default('unchecked'),   // unchecked | format_ok | invalid | verified
  gstinCheckedAt: timestamp("gstin_checked_at"),
  panStatus: text("pan_status").notNull().default('unchecked'),       // unchecked | format_ok | invalid | mismatch
  bankStatus: text("bank_status").notNull().default('unverified'),    // unverified | pending | verified | failed
  bankVerifiedAt: timestamp("bank_verified_at"),
  bankVerificationRef: text("bank_verification_ref"),
  bankHolderNameAtBank: text("bank_holder_name_at_bank"),
  hubPlan: text("hub_plan").notNull().default('starter'),            // starter | pro
  hubPlanSince: timestamp("hub_plan_since"),
  aatoAbove5cr: boolean("aato_above_5cr").notNull().default(false),   // e-invoicing (IRN) applies
  appliedVia: text("applied_via"),                                     // self | admin | ftth
  coveragePincodes: text("coverage_pincodes").array(),
  submittedAt: timestamp("submitted_at"),                              // application complete (docs + agreement)
  // Phase 3 — the partner's own invoicing
  invoicePrefix: text("invoice_prefix"),                               // 1–4 letters/digits, e.g. "KNS"
  gstFilingFrequency: text("gst_filing_frequency").notNull().default('monthly'), // monthly | quarterly (QRMP)
  invoiceTerms: text("invoice_terms"),
  // Phase 4 — field service
  fieldFeePercent: decimal("field_fee_percent", { precision: 5, scale: 2 }), // null = platform default
  fieldTier: text("field_tier").notNull().default('new'),                    // new | standard | preferred | restricted
  fieldSupportPhone: text("field_support_phone"),
  // The code customers book this partner with (POORVI12), and the link
  // app.unitefix.com/p/<code>. Made on first use (partner-link.service.ts).
  shareCode: text("share_code"),
  // Default cut of each technician's job, unless set on the technician.
  fieldCommissionType: text("field_commission_type").notNull().default('percent'),   // percent | fixed
  fieldCommissionValue: decimal("field_commission_value", { precision: 10, scale: 2 }).notNull().default('20'),
  // Phase 7 — selling products
  sellerTier: text("seller_tier").notNull().default('new'),         // new | standard | preferred | restricted
  sellerTierLocked: boolean("seller_tier_locked").notNull().default(false), // staff override wins over the computed tier
  sellerScore: integer("seller_score"),
  grievanceName: text("grievance_name"),
  grievancePhone: text("grievance_phone"),
  grievanceEmail: text("grievance_email"),
  returnPolicy: text("return_policy"),
  delhiveryPickupName: text("delhivery_pickup_name"),
  // Field service: working hours pause the assign-by clock; auto-assign after a window the partner can use to pick by hand
  fieldHours: jsonb("field_hours"),                                     // [{ weekday 0-6, startTime 'HH:MM', endTime 'HH:MM' }] IST; null = round the clock
  fieldAutoAssign: boolean("field_auto_assign").notNull().default(false),
  fieldAutoAssignMinutes: integer("field_auto_assign_minutes").notNull().default(15),                   // the seller's pickup point as registered with Delhivery
  alertPrefs: jsonb("alert_prefs"),
  eventsProfile: jsonb("events_profile"),                               // public events page: { tagline, about, coverPhoto, instagram }
  venueProfile: jsonb("venue_profile"),                                 // a hall's page and policies (see venue.service.ts VenueProfile)
  portfolioProfile: jsonb("portfolio_profile"),                         // a photographer's page (see portfolio.service.ts PortfolioProfile)

  approvedByAdminId: integer("approved_by_admin_id").references(() => adminUsers.id),
  approvedAt: timestamp("approved_at"),
  /** Approved by the system because every check passed for a vertical that allows it. */
  autoApprovedAt: timestamp("auto_approved_at"),
  rejectionReason: text("rejection_reason"),
  notes: text("notes"),
  // ── Payouts: set per partner by staff (partner_platform_plan.md §2.5) ──
  payoutSchedule: text("payout_schedule").notNull().default('weekly'),   // weekly | fortnightly | monthly | on_request
  /** Paid by Cashfree without a person up to this amount; null = every payout needs staff approval. */
  payoutAutoLimitPaise: integer("payout_auto_limit_paise"),
  /** Below this nothing is drafted on schedule (a request can still ask for it). */
  payoutMinPaise: integer("payout_min_paise").notNull().default(10000),
  payoutsOnHold: boolean("payouts_on_hold").notNull().default(false),
  /** Last change of payout bank or UPI details (not the first): payouts wait 24 h after it (PayoutGuard). */
  payoutDetailsChangedAt: timestamp("payout_details_changed_at"),
  payoutHoldReason: text("payout_hold_reason"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  statusIdx: index("business_partners_status_idx").on(table.status),
  adminUserIdx: uniqueIndex("business_partners_admin_user_idx").on(table.adminUserId),
  userIdx: uniqueIndex("business_partners_user_idx").on(table.userId),
}));

export const businessPartnerVerticals = pgTable("business_partner_verticals", {
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  verticalId: integer("vertical_id").notNull().references(() => partnerVerticals.id, { onDelete: 'cascade' }),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.businessPartnerId, table.verticalId] }),
}));

// ── Spare parts ─────────────────────────────────────────────────────────────

export const sparePartStatusEnum = pgEnum('spare_part_status', ['active', 'discontinued', 'pending_review']);
export const sparePartProposalStatusEnum = pgEnum('spare_part_proposal_status', ['pending', 'approved', 'rejected', 'merged']);
export const stockLocationEnum = pgEnum('stock_location', ['warehouse', 'technician']);
export const stockMovementTypeEnum = pgEnum('stock_movement_type', [
  'purchase_in', 'transfer_to_technician', 'return_to_warehouse',
  'consumed', 'sold_to_partner', 'partner_return', 'adjustment', 'write_off',
]);

/**
 * The catalogue. Three prices, three audiences:
 *   unitPricePaise   — billed to a CUSTOMER when fitted on a job
 *   tradePricePaise  — billed to a BUSINESS PARTNER on a B2B order; null = not sold B2B
 *   costPricePaise   — what UniteFix paid; never leaves the admin panel
 */
export const spareParts = pgTable("spare_parts", {
  id: serial("id").primaryKey(),
  partCode: text("part_code").notNull().unique(),         // "AC-CAP-2.5UF"
  name: text("name").notNull(),
  brand: text("brand"),
  specification: text("specification"),
  unit: text("unit").notNull().default('piece'),
  unitPricePaise: integer("unit_price_paise").notNull(),
  tradePricePaise: integer("trade_price_paise"),
  costPricePaise: integer("cost_price_paise"),
  warrantyDays: integer("warranty_days").notNull().default(0),
  gstPercent: decimal("gst_percent", { precision: 4, scale: 2 }),
  /** HSN for tax invoices. 4 digits up to ₹5 cr turnover, 6 above. */
  hsnCode: text("hsn_code"),
  photoUrl: text("photo_url"),
  status: sparePartStatusEnum("status").notNull().default('active'),
  createdFromProposalId: integer("created_from_proposal_id").references((): any => sparePartProposals.id),
  createdByAdminId: integer("created_by_admin_id"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  statusIdx: index("spare_parts_status_idx").on(table.status, table.isActive),
  nameIdx: index("spare_parts_name_idx").on(table.name),
}));

/** A capacitor fits AC and fan. Many-to-many, searched by the job's category first. */
export const sparePartCategories = pgTable("spare_part_categories", {
  sparePartId: integer("spare_part_id").notNull().references(() => spareParts.id, { onDelete: 'cascade' }),
  categoryId: integer("category_id").notNull().references(() => serviceCategories.id, { onDelete: 'cascade' }),
}, (table) => ({
  pk: primaryKey({ columns: [table.sparePartId, table.categoryId] }),
  categoryIdx: index("spare_part_categories_category_idx").on(table.categoryId),
}));

/**
 * On-hand quantity per location. The real flow is "pick up five capacitors
 * Monday, fit them across the week", so a technician's kit is a location.
 * A CACHE of spare_part_movements — rebuildable, never authoritative.
 */
export const sparePartStock = pgTable("spare_part_stock", {
  id: serial("id").primaryKey(),
  sparePartId: integer("spare_part_id").notNull().references(() => spareParts.id, { onDelete: 'cascade' }),
  location: stockLocationEnum("location").notNull(),
  holderEmployeeId: integer("holder_employee_id").references(() => employees.id),
  quantity: integer("quantity").notNull().default(0),
  reorderLevel: integer("reorder_level").notNull().default(5),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  // Postgres treats NULLs as distinct in a unique index, so warehouse rows
  // (holder NULL) are made unique by the migration's partial index instead.
  partLocationHolderIdx: index("spare_part_stock_part_loc_holder_idx").on(table.sparePartId, table.location, table.holderEmployeeId),
}));

/** Append-only. Every change to any quantity, with what caused it. */
export const sparePartMovements = pgTable("spare_part_movements", {
  id: serial("id").primaryKey(),
  movementId: text("movement_id").notNull().unique(),     // "SPM-…"
  sparePartId: integer("spare_part_id").notNull().references(() => spareParts.id),
  movementType: stockMovementTypeEnum("movement_type").notNull(),
  quantity: integer("quantity").notNull(),                // signed, from the point of view of the affected row
  fromLocation: stockLocationEnum("from_location"),
  toLocation: stockLocationEnum("to_location"),
  fromHolderEmployeeId: integer("from_holder_employee_id"),
  toHolderEmployeeId: integer("to_holder_employee_id"),
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  servicePartItemId: integer("service_part_item_id").references(() => servicePartItems.id),
  b2bOrderItemId: integer("b2b_order_item_id").references((): any => b2bOrderItems.id),
  unitCostPaise: integer("unit_cost_paise"),
  performedByEmployeeId: integer("performed_by_employee_id"),
  performedByAdminId: integer("performed_by_admin_id"),
  stockBefore: integer("stock_before").notNull(),
  stockAfter: integer("stock_after").notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  partIdx: index("spare_part_movements_part_idx").on(table.sparePartId, table.createdAt),
  // One consumption per fitted line, one sale per order line — however many
  // times the button is pressed.
  lineIdx: uniqueIndex("spare_part_movements_line_idx").on(table.servicePartItemId, table.movementType),
  b2bLineIdx: uniqueIndex("spare_part_movements_b2b_line_idx").on(table.b2bOrderItemId, table.movementType),
}));

/** What a technician could not find. Nothing enters the catalogue without an admin's id. */
export const sparePartProposals = pgTable("spare_part_proposals", {
  id: serial("id").primaryKey(),
  proposedByEmployeeId: integer("proposed_by_employee_id").notNull().references(() => employees.id),
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  name: text("name").notNull(),
  brand: text("brand"),
  specification: text("specification"),
  categoryId: integer("category_id").references(() => serviceCategories.id),
  unit: text("unit").notNull().default('piece'),
  indicativePricePaise: integer("indicative_price_paise"),
  vendorName: text("vendor_name"),
  photoUrl: text("photo_url"),
  status: sparePartProposalStatusEnum("status").notNull().default('pending'),
  resolvedSparePartId: integer("resolved_spare_part_id").references((): any => spareParts.id),
  reviewedByAdminId: integer("reviewed_by_admin_id"),
  reviewedAt: timestamp("reviewed_at"),
  reviewNotes: text("review_notes"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  statusIdx: index("spare_part_proposals_status_idx").on(table.status),
  proposerIdx: index("spare_part_proposals_proposer_idx").on(table.proposedByEmployeeId),
}));

// ── Technician deposit (parts access) ───────────────────────────────────────

export const depositStatusEnum = pgEnum('deposit_status', [
  'unpaid', 'pending_payment', 'held', 'partially_drawn', 'refund_requested', 'refunded', 'forfeited',
]);
export const depositEntryTypeEnum = pgEnum('deposit_entry_type', [
  'paid_in', 'drawn_warranty', 'drawn_shortage', 'drawn_damage', 'topped_up', 'refunded', 'adjustment',
]);

/**
 * Collateral, NOT earnings. Never touches partner_wallets — that table has
 * twelve writers and two ledgers already found disagreeing in production.
 */
export const partnerDeposits = pgTable("partner_deposits", {
  id: serial("id").primaryKey(),
  employeeId: integer("employee_id").notNull().references(() => employees.id),
  purpose: text("purpose").notNull().default('parts_access'),
  requiredPaise: integer("required_paise").notNull(),
  paidPaise: integer("paid_paise").notNull().default(0),
  drawnPaise: integer("drawn_paise").notNull().default(0),
  status: depositStatusEnum("status").notNull().default('unpaid'),
  razorpayOrderId: text("razorpay_order_id"),
  razorpayPaymentId: text("razorpay_payment_id"),
  paidAt: timestamp("paid_at"),
  refundedAt: timestamp("refunded_at"),
  refundReference: text("refund_reference"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  employeePurposeIdx: uniqueIndex("partner_deposits_employee_purpose_idx").on(table.employeeId, table.purpose),
  rzpOrderIdx: uniqueIndex("partner_deposits_rzp_order_idx").on(table.razorpayOrderId),
}));

export const partnerDepositLedger = pgTable("partner_deposit_ledger", {
  id: serial("id").primaryKey(),
  depositId: integer("deposit_id").notNull().references(() => partnerDeposits.id),
  entryType: depositEntryTypeEnum("entry_type").notNull(),
  amountPaise: integer("amount_paise").notNull(),         // signed: + into the deposit, − out of it
  warrantyClaimId: integer("warranty_claim_id").references(() => warrantyClaims.id),
  sparePartMovementId: integer("spare_part_movement_id").references(() => sparePartMovements.id),
  balanceBeforePaise: integer("balance_before_paise").notNull(),
  balanceAfterPaise: integer("balance_after_paise").notNull(),
  createdByAdminId: integer("created_by_admin_id"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  depositIdx: index("partner_deposit_ledger_deposit_idx").on(table.depositId, table.createdAt),
  // One draw per claim, however many times the button is pressed.
  claimIdx: uniqueIndex("partner_deposit_ledger_claim_idx").on(table.warrantyClaimId, table.entryType),
}));

// ── B2B ordering ────────────────────────────────────────────────────────────

export const b2bOrderStatusEnum = pgEnum('b2b_order_status', [
  'draft', 'placed', 'paid', 'confirmed', 'packed', 'dispatched', 'delivered', 'cancelled', 'returned',
]);
export const b2bPaymentModeEnum = pgEnum('b2b_payment_mode', ['prepaid', 'credit']);
export const b2bPaymentStatusEnum = pgEnum('b2b_payment_status', ['unpaid', 'paid', 'partially_paid', 'refunded']);
export const b2bEventTypeEnum = pgEnum('b2b_event_type', [
  'placed', 'payment_received', 'confirmed', 'packed', 'dispatched', 'out_for_delivery',
  'delivered', 'cancelled', 'return_requested', 'returned', 'note',
]);
export const b2bActorTypeEnum = pgEnum('b2b_actor_type', ['partner', 'admin', 'system']);

export const b2bOrders = pgTable("b2b_orders", {
  id: serial("id").primaryKey(),
  orderCode: text("order_code").notNull().unique(),       // "B2B-2026-00042"
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id),
  status: b2bOrderStatusEnum("status").notNull().default('placed'),
  paymentMode: b2bPaymentModeEnum("payment_mode").notNull().default('prepaid'),
  paymentStatus: b2bPaymentStatusEnum("payment_status").notNull().default('unpaid'),
  subtotalPaise: integer("subtotal_paise").notNull(),
  gstPaise: integer("gst_paise").notNull().default(0),
  shippingPaise: integer("shipping_paise").notNull().default(0),
  discountPaise: integer("discount_paise").notNull().default(0),
  totalPaise: integer("total_paise").notNull(),
  deliveryAddress: jsonb("delivery_address"),
  deliveryContact: jsonb("delivery_contact"),
  razorpayOrderId: text("razorpay_order_id"),
  razorpayPaymentId: text("razorpay_payment_id"),
  notes: text("notes"),
  cancelReason: text("cancel_reason"),
  placedAt: timestamp("placed_at").defaultNow(),
  paidAt: timestamp("paid_at"),
  confirmedAt: timestamp("confirmed_at"),
  dispatchedAt: timestamp("dispatched_at"),
  deliveredAt: timestamp("delivered_at"),
  cancelledAt: timestamp("cancelled_at"),
  confirmedByAdminId: integer("confirmed_by_admin_id"),
  dispatchedByAdminId: integer("dispatched_by_admin_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  partnerIdx: index("b2b_orders_partner_idx").on(table.businessPartnerId, table.createdAt),
  statusIdx: index("b2b_orders_status_idx").on(table.status),
  rzpOrderIdx: uniqueIndex("b2b_orders_rzp_order_idx").on(table.razorpayOrderId),
}));

/** Frozen at placement, as every other price in this system is. */
export const b2bOrderItems = pgTable("b2b_order_items", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id").notNull().references(() => b2bOrders.id, { onDelete: 'cascade' }),
  sparePartId: integer("spare_part_id").notNull().references(() => spareParts.id),
  partCode: text("part_code").notNull(),
  name: text("name").notNull(),
  specification: text("specification"),
  quantity: integer("quantity").notNull(),
  unitPricePaise: integer("unit_price_paise").notNull(),  // = trade price at placement
  gstPercent: decimal("gst_percent", { precision: 4, scale: 2 }),
  lineTotalPaise: integer("line_total_paise").notNull(),
  quantityFulfilled: integer("quantity_fulfilled").notNull().default(0),
  // Soft stock check at placement: true when the warehouse could not cover it
  // and the order was allowed anyway, so admin knows to procure.
  backordered: boolean("backordered").notNull().default(false),
}, (table) => ({
  orderIdx: index("b2b_order_items_order_idx").on(table.orderId),
}));

/** The tracking timeline. Rendered as stages, like recharge tracking. */
export const b2bOrderEvents = pgTable("b2b_order_events", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id").notNull().references(() => b2bOrders.id, { onDelete: 'cascade' }),
  eventType: b2bEventTypeEnum("event_type").notNull(),
  fromStatus: text("from_status"),
  toStatus: text("to_status"),
  actorType: b2bActorTypeEnum("actor_type").notNull(),
  actorId: integer("actor_id"),
  payload: jsonb("payload"),                              // courier, tracking id, photo, note
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  orderIdx: index("b2b_order_events_order_idx").on(table.orderId, table.createdAt),
}));

export const bpLedgerEntryTypeEnum = pgEnum('bp_ledger_entry_type', [
  'order_invoice', 'payment_received', 'credit_note', 'refund', 'adjustment',
  'settlement_paid', 'settlement_received',
  // Partner Hub phase 2
  'fee_charge',         // UniteFix fees billed to the partner (Hub Pro plan), +
  'settlement_offset',  // parts dues settled out of money UniteFix owed, −
  // Partner Hub phase 4 (field service)
  'service_value',      // a partner technician's job, released after the hold, −
  'cash_collected',     // UniteFix's share of cash a partner technician collected, +
  'warranty_draw',      // a warranty fix that was the partner's fault (workmanship / undocumented part), +
  // Partner Hub phase 7 (selling products)
  'marketplace_sale',       // a delivered order past its return window, −
  'marketplace_commission', // UniteFix commission + GST on it, +
  'tcs',                    // GST TCS (s.52) collected by UniteFix as e-commerce operator, +
  'tds',                    // income-tax TDS (s.194-O), +
  // Partner Hub: online collections and store fees
  'online_collection',      // a customer paid the partner through a UniteFix pay link, −
  'gateway_fee',            // UniteFix's collection fee + GST on it, +
  'store_penalty',          // a store order dispatched late or cancelled by the seller, +
  'consignment_sale',       // the partner's consigned parts UniteFix drew from its warehouse (payout, GST on the monthly invoice), −
  'booking_commission',     // Celebrations: UniteFix commission + GST on a hall / photography booking made through UniteFix, +
  'travel_job',             // Travel: what UniteFix pays a travel partner for an assignment on a finished trip, −
]);

/**
 * Partner transactions. SIGN CONVENTION, stated once:
 *   balance > 0  → the partner owes UniteFix
 *   balance < 0  → UniteFix owes the partner
 * An order on credit is +, a payment received is −, a refund we issue is +.
 *
 * ftth_operator_ledger runs the OPPOSITE convention and is live money. It is
 * not migrated; the statement API unions the two at read time.
 */
export const businessPartnerLedger = pgTable("business_partner_ledger", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id),
  entryType: bpLedgerEntryTypeEnum("entry_type").notNull(),
  amountPaise: integer("amount_paise").notNull(),         // signed
  b2bOrderId: integer("b2b_order_id").references(() => b2bOrders.id),
  paymentTransactionId: integer("payment_transaction_id"),
  balanceBeforePaise: integer("balance_before_paise").notNull(),
  balanceAfterPaise: integer("balance_after_paise").notNull(),
  description: text("description"),
  metadata: jsonb("metadata"),
  createdByAdminId: integer("created_by_admin_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  partnerIdx: index("bp_ledger_partner_idx").on(table.businessPartnerId, table.createdAt),
  // One invoice per order, one refund per order.
  orderEntryIdx: uniqueIndex("bp_ledger_order_entry_idx").on(table.entryType, table.b2bOrderId),
}));

export type PartnerVertical = typeof partnerVerticals.$inferSelect;
export type BusinessPartner = typeof businessPartners.$inferSelect;
export type InsertBusinessPartner = typeof businessPartners.$inferInsert;
export type SparePart = typeof spareParts.$inferSelect;
export type InsertSparePart = typeof spareParts.$inferInsert;
export type SparePartStockRow = typeof sparePartStock.$inferSelect;
export type SparePartMovement = typeof sparePartMovements.$inferSelect;
export type SparePartProposal = typeof sparePartProposals.$inferSelect;
export type PartnerDeposit = typeof partnerDeposits.$inferSelect;
export type B2bOrder = typeof b2bOrders.$inferSelect;
export type B2bOrderItem = typeof b2bOrderItems.$inferSelect;
export type B2bOrderEvent = typeof b2bOrderEvents.$inferSelect;
export type BusinessPartnerLedgerEntry = typeof businessPartnerLedger.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Partner Hub (phase 1) — modules, team, documents, agreements
// ─────────────────────────────────────────────────────────────────────────────

/** Admin overrides on top of what the partner's verticals switch on. */
export const partnerModules = pgTable("partner_modules", {
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  module: text("module").notNull(),
  enabled: boolean("enabled").notNull(),
  setByAdminId: integer("set_by_admin_id"),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({ pk: primaryKey({ columns: [table.businessPartnerId, table.module] }) }));

/** People who sign in to a partner's Hub. Each is an admin_users login with role 'partner' (or the legacy 'operator'). */
export const partnerUsers = pgTable("partner_users", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  adminUserId: integer("admin_user_id").notNull().unique().references(() => adminUsers.id),
  role: text("role").notNull(),                       // owner | manager | accountant | dispatcher | technician
  status: text("status").notNull().default('active'), // active | revoked
  displayName: text("display_name"),
  phone: text("phone"),
  invitedByAdminUserId: integer("invited_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({ bpIdx: index("partner_users_bp_idx").on(table.businessPartnerId) }));

export const partnerDocuments = pgTable("partner_documents", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  docType: text("doc_type").notNull(),
  fileUrl: text("file_url").notNull(),
  fileName: text("file_name"),
  mimeType: text("mime_type"),
  expiresAt: text("expires_at"),                      // DATE, kept as text yyyy-mm-dd
  status: text("status").notNull().default('uploaded'), // uploaded | verified | rejected | superseded
  reviewNote: text("review_note"),
  reviewedByAdminId: integer("reviewed_by_admin_id"),
  reviewedAt: timestamp("reviewed_at"),
  uploadedByAdminUserId: integer("uploaded_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({ bpTypeIdx: index("partner_documents_bp_type_idx").on(table.businessPartnerId, table.docType) }));

export const partnerAgreements = pgTable("partner_agreements", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  agreementCode: text("agreement_code").notNull(),
  version: text("version").notNull(),
  acceptedByAdminUserId: integer("accepted_by_admin_user_id"),
  acceptedAt: timestamp("accepted_at").defaultNow(),
  ip: text("ip"),
  userAgent: text("user_agent"),
}, (table) => ({ uq: uniqueIndex("partner_agreements_bp_code_version_key").on(table.businessPartnerId, table.agreementCode, table.version) }));

export type PartnerUser = typeof partnerUsers.$inferSelect;
export type PartnerDocument = typeof partnerDocuments.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Partner Hub (phase 2) — GST documents, purchase bills, settlement runs
// ─────────────────────────────────────────────────────────────────────────────

/** Consecutive document numbers per series per financial year. */
export const documentSeries = pgTable("document_series", {
  seriesKey: text("series_key").notNull(),
  fy: text("fy").notNull(),
  nextNo: integer("next_no").notNull().default(1),
}, (table) => ({ pk: primaryKey({ columns: [table.seriesKey, table.fy] }) }));

/**
 * Every GST document the platform issues, whoever the issuer: UniteFix's
 * invoices to partners (parts, fees) and — from phase 3 — partners' own
 * invoices to their customers. One store, so the GST desk reads one place.
 * Amounts are frozen at issue; a correction is a credit note, never an edit.
 */
export const taxDocuments = pgTable("tax_documents", {
  id: serial("id").primaryKey(),
  docKind: text("doc_kind").notNull(),                 // tax_invoice | credit_note | bill_of_supply
  issuer: text("issuer").notNull(),                    // unitefix | partner
  issuerPartnerId: integer("issuer_partner_id").references(() => businessPartners.id),
  seriesKey: text("series_key").notNull(),
  fy: text("fy").notNull(),
  number: text("number").notNull(),
  purpose: text("purpose").notNull(),                  // b2b_order | fee | partner_sale | ...
  b2bOrderId: integer("b2b_order_id").references(() => b2bOrders.id),
  recipientPartnerId: integer("recipient_partner_id").references(() => businessPartners.id),
  originalDocumentId: integer("original_document_id"),
  supplier: jsonb("supplier").notNull(),
  recipient: jsonb("recipient").notNull(),
  placeOfSupplyCode: text("place_of_supply_code"),
  placeOfSupplyName: text("place_of_supply_name"),
  isInterstate: boolean("is_interstate").notNull().default(false),
  taxablePaise: integer("taxable_paise").notNull(),
  cgstPaise: integer("cgst_paise").notNull().default(0),
  sgstPaise: integer("sgst_paise").notNull().default(0),
  igstPaise: integer("igst_paise").notNull().default(0),
  totalPaise: integer("total_paise").notNull(),
  periodFrom: text("period_from"),
  periodTo: text("period_to"),
  status: text("status").notNull().default('issued'),  // issued | cancelled
  irn: text("irn"),
  irnStatus: text("irn_status"),
  notes: text("notes"),
  issuedAt: timestamp("issued_at").defaultNow(),
  createdByAdminId: integer("created_by_admin_id"),
  // Phase 3 — a partner's own sale
  partnerCustomerId: integer("partner_customer_id"),
  dueDate: text("due_date"),
});

export const taxDocumentLines = pgTable("tax_document_lines", {
  id: serial("id").primaryKey(),
  documentId: integer("document_id").notNull().references(() => taxDocuments.id, { onDelete: 'cascade' }),
  lineNo: integer("line_no").notNull(),
  description: text("description").notNull(),
  hsnSac: text("hsn_sac"),
  quantity: decimal("quantity", { precision: 12, scale: 3 }).notNull().default('1'),
  unit: text("unit"),
  ratePaise: integer("rate_paise").notNull(),
  taxablePaise: integer("taxable_paise").notNull(),
  gstRate: decimal("gst_rate", { precision: 5, scale: 2 }).notNull().default('0'),
  cgstPaise: integer("cgst_paise").notNull().default(0),
  sgstPaise: integer("sgst_paise").notNull().default(0),
  igstPaise: integer("igst_paise").notNull().default(0),
  totalPaise: integer("total_paise").notNull(),
});

/** Bills from other suppliers that a partner records for its purchase register. */
export const partnerPurchaseBills = pgTable("partner_purchase_bills", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  supplierName: text("supplier_name").notNull(),
  supplierGstin: text("supplier_gstin"),
  billNumber: text("bill_number").notNull(),
  billDate: text("bill_date").notNull(),
  taxablePaise: integer("taxable_paise").notNull(),
  cgstPaise: integer("cgst_paise").notNull().default(0),
  sgstPaise: integer("sgst_paise").notNull().default(0),
  igstPaise: integer("igst_paise").notNull().default(0),
  totalPaise: integer("total_paise").notNull(),
  fileUrl: text("file_url"),
  notes: text("notes"),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * One payout to a partner: what UniteFix owed (broadband recharges, and from
 * later phases service value and store sales), what the partner owed for
 * parts, the explicit offset between them, and the money sent.
 */
export const settlementRuns = pgTable("settlement_runs", {
  id: serial("id").primaryKey(),
  runCode: text("run_code").notNull().unique(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id),
  status: text("status").notNull().default('draft'),   // draft | processing | paid | failed | cancelled
  ftthOwedPaise: integer("ftth_owed_paise").notNull().default(0),
  b2bBalancePaise: integer("b2b_balance_paise").notNull().default(0),
  offsetPaise: integer("offset_paise").notNull().default(0),
  payoutPaise: integer("payout_paise").notNull().default(0),
  method: text("method"),                              // cashfree | manual
  payoutReference: text("payout_reference"),
  cashfreeTransferId: text("cashfree_transfer_id"),
  failureReason: text("failure_reason"),
  notes: text("notes"),
  createdByAdminId: integer("created_by_admin_id"),
  paidByAdminId: integer("paid_by_admin_id"),
  createdAt: timestamp("created_at").defaultNow(),
  paidAt: timestamp("paid_at"),
  /** How the run started: staff | schedule | request. */
  origin: text("origin").notNull().default('staff'),
});

/**
 * Every identity check on a partner, automatic (Cashfree Secure ID) or by
 * hand (staff, with a note and the document they compared). Append-only:
 * the newest row per (partner, check) is the current result.
 */
export const partnerVerificationChecks = pgTable("partner_verification_checks", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  check: text("check").notNull(),            // pan | gstin | bank | fssai | driving_licence | vehicle_rc
  subject: text("subject"),                  // the number checked, masked where sensitive
  status: text("status").notNull(),          // verified | failed | needs_review | manual_required
  method: text("method").notNull(),          // cashfree | manual
  nameFound: text("name_found"),             // name the registry returned
  nameMatch: text("name_match"),             // match | partial | mismatch
  validUntil: text("valid_until"),           // yyyy-mm-dd, for licences
  reference: text("reference"),              // provider reference id
  detail: jsonb("detail"),                   // the useful part of the provider response (no secrets)
  note: text("note"),
  documentId: integer("document_id"),        // partner_documents row compared by hand
  checkedByAdminId: integer("checked_by_admin_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({ bpCheckIdx: index("partner_checks_bp_check_idx").on(table.businessPartnerId, table.check, table.createdAt) }));

/** A partner asks to be paid now (their schedule allows requests, or staff were asked). */
export const partnerPayoutRequests = pgTable("partner_payout_requests", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  requestedByAdminUserId: integer("requested_by_admin_user_id"),
  note: text("note"),
  status: text("status").notNull().default('requested'),   // requested | paid | processing | declined | cancelled
  settlementRunId: integer("settlement_run_id").references(() => settlementRuns.id),
  decidedByAdminId: integer("decided_by_admin_id"),
  decidedAt: timestamp("decided_at"),
  decisionNote: text("decision_note"),
  createdAt: timestamp("created_at").defaultNow(),
});

export type TaxDocument = typeof taxDocuments.$inferSelect;
export type TaxDocumentLine = typeof taxDocumentLines.$inferSelect;
export type SettlementRun = typeof settlementRuns.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Partner Hub (phase 3) — the partner's customers, quotations, payments
// ─────────────────────────────────────────────────────────────────────────────

export const partnerCustomers = pgTable("partner_customers", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  phone: text("phone"),
  email: text("email"),
  gstin: text("gstin"),
  stateCode: text("state_code"),
  stateName: text("state_name"),
  address: text("address"),
  pincode: text("pincode"),
  tags: text("tags").array().notNull().default([] as any),
  notes: text("notes"),
  linkedUserId: integer("linked_user_id").references(() => users.id),
  ftthConnectionId: integer("ftth_connection_id").references(() => ftthConnections.id),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  archivedAt: timestamp("archived_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** A quotation is not a tax document; it becomes one when invoiced. Versions keep the history of a revised quote. */
export const partnerQuotations = pgTable("partner_quotations", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  customerId: integer("customer_id").notNull().references(() => partnerCustomers.id),
  number: text("number").notNull(),
  version: integer("version").notNull().default(1),
  status: text("status").notNull().default('draft'),   // draft | sent | accepted | declined | expired | invoiced | superseded
  validUntil: text("valid_until"),
  lines: jsonb("lines").notNull(),
  taxablePaise: integer("taxable_paise").notNull(),
  taxPaise: integer("tax_paise").notNull(),
  totalPaise: integer("total_paise").notNull(),
  notes: text("notes"),
  terms: text("terms"),
  source: text("source"),                                // consulting | events | ... (which module raised it)
  sourceRefId: integer("source_ref_id"),
  invoiceDocumentId: integer("invoice_document_id").references(() => taxDocuments.id),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  // Phase 6 — the client opens, accepts or declines it by link
  publicToken: text("public_token"),
  respondedAt: timestamp("responded_at"),
  clientResponseNote: text("client_response_note"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Money a partner's customer paid against one of the partner's invoices (cash, UPI, bank…). */
export const partnerInvoicePayments = pgTable("partner_invoice_payments", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  documentId: integer("document_id").notNull().references(() => taxDocuments.id),
  amountPaise: integer("amount_paise").notNull(),
  method: text("method").notNull(),                      // cash | upi | bank | card | cheque | other
  reference: text("reference"),
  receivedOn: text("received_on").notNull(),
  notes: text("notes"),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
});

export type PartnerCustomer = typeof partnerCustomers.$inferSelect;
export type PartnerQuotation = typeof partnerQuotations.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Partner Hub (phase 4) — field service: territories, rates, job earnings
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pincodes a partner serves. 'proposed' until UniteFix approves (which also
 * makes the pincode serviceable); one exclusive partner per pincode.
 */
export const partnerTerritories = pgTable("partner_territories", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  pincode: text("pincode").notNull(),
  mode: text("mode").notNull().default('exclusive'),        // exclusive | shared
  status: text("status").notNull().default('proposed'),     // proposed | active | paused | withdrawn | rejected
  proposedArea: text("proposed_area"),
  proposedDistrict: text("proposed_district"),
  proposedAt: timestamp("proposed_at").defaultNow(),
  activatedAt: timestamp("activated_at"),
  activatedByAdminId: integer("activated_by_admin_id"),
  pausedReason: text("paused_reason"),
  reviewNote: text("review_note"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** A partner's own all-in price for a catalogue service, within UniteFix's guardrails. */
export const partnerServiceRates = pgTable("partner_service_rates", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  catalogServiceId: integer("catalog_service_id").notNull().references(() => services.id),
  basePrice: integer("base_price").notNull(),                // rupees, GST-inclusive, like services.base_price
  status: text("status").notNull().default('pending_review'), // pending_review | live | rejected | retired
  effectiveFrom: timestamp("effective_from").notNull(),
  submittedAt: timestamp("submitted_at").defaultNow(),
  submittedByAdminUserId: integer("submitted_by_admin_user_id"),
  reviewedByAdminId: integer("reviewed_by_admin_id"),
  reviewedAt: timestamp("reviewed_at"),
  reviewNote: text("review_note"),
});

/**
 * The services a field partner offers: their own list, built by them, with
 * nothing pre-filled and every entry removable. An entry is either a UniteFix
 * catalogue service they take (catalogServiceId set — UniteFix bookings for it
 * in their territory come to them, at their rate in partner_service_rates) or
 * their own service (no catalogue id — their name and price, for their own
 * invoices, quotations and technicians).
 */
export const partnerServices = pgTable("partner_services", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  catalogServiceId: integer("catalog_service_id").references(() => services.id),
  name: text("name").notNull(),
  category: text("category"),
  pricePaise: integer("price_paise"),          // own services; a catalogue service's price is its rate
  unit: text("unit"),                          // per visit, per point, per hour, per metre …
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  bpIdx: index("partner_services_bp_idx").on(table.businessPartnerId),
  catalogIdx: uniqueIndex("partner_services_bp_catalog_idx").on(table.businessPartnerId, table.catalogServiceId),
}));
export type PartnerService = typeof partnerServices.$inferSelect;

/**
 * A partner asking an expert who already works with UniteFix to join them as
 * their technician. Joining moves the expert's jobs and pay to the partner, so
 * it takes the expert's say-so: a code sent to their app, read out to the partner.
 */
export const partnerTechnicianInvites = pgTable("partner_technician_invites", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  employeeId: integer("employee_id").notNull().references(() => employees.id),
  codeHash: text("code_hash").notNull(),
  attempts: integer("attempts").notNull().default(0),
  status: text("status").notNull().default('pending'),   // pending | accepted | expired | cancelled
  expiresAt: timestamp("expires_at").notNull(),
  invitedByAdminUserId: integer("invited_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  acceptedAt: timestamp("accepted_at"),
}, (table) => ({
  bpIdx: index("partner_technician_invites_bp_idx").on(table.businessPartnerId, table.status),
}));

/** What a partner earned on one job; released to the partner ledger after the hold. */
export const partnerJobEarnings = pgTable("partner_job_earnings", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id),
  serviceRequestId: integer("service_request_id").notNull().unique().references(() => serviceRequests.id),
  employeeId: integer("employee_id").references(() => employees.id),
  amountPaise: integer("amount_paise").notNull(),
  releaseAt: timestamp("release_at").notNull(),
  status: text("status").notNull().default('held'),          // held | released | reversed
  ledgerEntryId: integer("ledger_entry_id"),
  releasedAt: timestamp("released_at"),
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow(),
});

export type PartnerTerritory = typeof partnerTerritories.$inferSelect;
export type PartnerServiceRate = typeof partnerServiceRates.$inferSelect;
export type PartnerJobEarning = typeof partnerJobEarnings.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Partner Hub (phase 5) — consulting
// ─────────────────────────────────────────────────────────────────────────────

/** What a consultant sells: a fixed session/package, an hourly rate, or a monthly retainer. */
export const consultServices = pgTable("consult_services", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  description: text("description"),
  kind: text("kind").notNull().default('fixed'),            // fixed | hourly | retainer
  pricePaise: integer("price_paise").notNull(),             // per session / per hour / per month, before GST
  durationMinutes: integer("duration_minutes").notNull().default(60),
  mode: text("mode").notNull().default('online'),           // online | onsite | both
  sac: text("sac").notNull().default('998311'),
  gstRate: decimal("gst_rate", { precision: 5, scale: 2 }).notNull().default('18'),
  sessionsIncluded: integer("sessions_included"),
  hoursIncluded: decimal("hours_included", { precision: 6, scale: 2 }),
  isPublic: boolean("is_public").notNull().default(true),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Weekly working hours (IST), e.g. Mon 10:00–13:00. Several windows per day allowed. */
export const consultAvailability = pgTable("consult_availability", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  weekday: integer("weekday").notNull(),                    // 0 = Sunday … 6 = Saturday
  startTime: text("start_time").notNull(),                  // "10:00"
  endTime: text("end_time").notNull(),                      // "13:00"
  createdAt: timestamp("created_at").defaultNow(),
});

export const consultTimeOff = pgTable("consult_time_off", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  day: text("day").notNull(),
  reason: text("reason"),
});

export const consultAppointments = pgTable("consult_appointments", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  customerId: integer("customer_id").notNull().references(() => partnerCustomers.id),
  serviceId: integer("service_id").notNull().references(() => consultServices.id),
  retainerId: integer("retainer_id"),
  startsAt: timestamp("starts_at").notNull(),
  endsAt: timestamp("ends_at").notNull(),
  mode: text("mode").notNull().default('online'),
  location: text("location"),
  meetingLink: text("meeting_link"),
  status: text("status").notNull().default('confirmed'),     // requested | confirmed | completed | cancelled | no_show
  source: text("source").notNull().default('hub'),           // hub | public
  clientMessage: text("client_message"),
  privateNotes: text("private_notes"),
  clientNotes: text("client_notes"),                         // shared with the client on their booking page
  pricePaise: integer("price_paise").notNull().default(0),
  invoiceDocumentId: integer("invoice_document_id").references(() => taxDocuments.id),
  publicToken: text("public_token").notNull().unique(),
  cancelledReason: text("cancelled_reason"),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** A monthly retainer that invoices itself on its billing day. */
export const consultRetainers = pgTable("consult_retainers", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  customerId: integer("customer_id").notNull().references(() => partnerCustomers.id),
  serviceId: integer("service_id").references(() => consultServices.id),
  title: text("title").notNull(),
  monthlyFeePaise: integer("monthly_fee_paise").notNull(),
  sac: text("sac").notNull().default('998311'),
  gstRate: decimal("gst_rate", { precision: 5, scale: 2 }).notNull().default('18'),
  hoursIncluded: decimal("hours_included", { precision: 6, scale: 2 }),
  billingDay: integer("billing_day").notNull().default(1),
  startDate: text("start_date").notNull(),
  endDate: text("end_date"),
  status: text("status").notNull().default('active'),       // active | paused | ended
  lastBilledPeriod: text("last_billed_period"),             // YYYY-MM
  lastBillError: text("last_bill_error"),
  notes: text("notes"),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** One invoice per retainer per month — the primary key makes a second impossible. */
export const consultRetainerBills = pgTable("consult_retainer_bills", {
  retainerId: integer("retainer_id").notNull().references(() => consultRetainers.id, { onDelete: 'cascade' }),
  period: text("period").notNull(),
  documentId: integer("document_id").references(() => taxDocuments.id),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({ pk: primaryKey({ columns: [table.retainerId, table.period] }) }));

export type ConsultService = typeof consultServices.$inferSelect;
export type ConsultAppointment = typeof consultAppointments.$inferSelect;
export type ConsultRetainer = typeof consultRetainers.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Partner Hub (phase 6) — events
// ─────────────────────────────────────────────────────────────────────────────

/** Building blocks for event quotations: venue, décor, catering per plate, AV per day… */
export const eventPackages = pgTable("event_packages", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  category: text("category").notNull().default('other'),   // venue | decor | catering | cake | av | photography | staff | other
  description: text("description"),
  unit: text("unit").notNull().default('event'),           // event | plate | hour | day | piece
  pricePaise: integer("price_paise").notNull(),
  // The public page: venues are listed with photos and capacity; everything
  // else marked showOnPage is an add-on the client can tick while building
  // their event (per plate items scale with guests; pieces/hours take a count).
  photos: jsonb("photos").$type<string[]>(),
  capacity: integer("capacity"),
  showOnPage: boolean("show_on_page").notNull().default(true),
  maxQty: integer("max_qty"),
  // Photographers: a package a client books, or an add-on to one (drone, extra album).
  isAddon: boolean("is_addon").notNull().default(false),
  sac: text("sac").notNull().default('998596'),
  gstRate: decimal("gst_rate", { precision: 5, scale: 2 }).notNull().default('18'),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const eventEnquiries = pgTable("event_enquiries", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  customerId: integer("customer_id").notNull().references(() => partnerCustomers.id),
  userId: integer("user_id").references(() => users.id),   // a UniteFix app customer, when it came from the app
  source: text("source").notNull().default('hub'),         // hub | public | app
  eventType: text("event_type").notNull(),
  eventDate: text("event_date"),
  guests: integer("guests"),
  venue: text("venue"),
  budgetPaise: integer("budget_paise"),
  message: text("message"),
  // What the client built on the public page: venue, theme, add-ons, their notes, the estimate.
  selection: jsonb("selection"),
  kind: text("kind").notNull().default('event'),           // event | hall | shoot
  basketId: integer("basket_id"),                          // several partners asked for the same day at once (Celebrations plan)
  status: text("status").notNull().default('new'),         // new | contacted | quoted | won | lost
  lostReason: text("lost_reason"),
  publicToken: text("public_token").notNull().unique(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const eventBookings = pgTable("event_bookings", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  enquiryId: integer("enquiry_id").references(() => eventEnquiries.id),
  customerId: integer("customer_id").notNull().references(() => partnerCustomers.id),
  quotationId: integer("quotation_id").notNull().references(() => partnerQuotations.id),
  title: text("title").notNull(),
  eventDate: text("event_date").notNull(),
  venue: text("venue"),
  guests: integer("guests"),
  status: text("status").notNull().default('confirmed'),   // pending (advance awaited) | confirmed | completed | cancelled
  totalPaise: integer("total_paise").notNull(),
  // Halls and photographers (and events booked through UniteFix)
  kind: text("kind").notNull().default('event'),           // event | hall | shoot
  origin: text("origin").notNull().default('hub'),         // hub | public | app — where the client came from
  spaceId: integer("space_id"),                            // a hall's space
  slot: text("slot"),                                      // am | pm | full
  holdExpiresAt: timestamp("hold_expires_at"),             // pending: the date is held until then for the advance
  depositPaise: integer("deposit_paise").notNull().default(0),      // refundable, collected and returned by the hall
  depositStatus: text("deposit_status").notNull().default('none'),  // none | due | collected | refunded | withheld
  depositNote: text("deposit_note"),
  cancellationPolicy: jsonb("cancellation_policy"),       // the terms when booked: [{ daysBefore, refundPercent }]
  commissionPercent: decimal("commission_percent", { precision: 5, scale: 2 }),
  /** The full rate frozen at booking (percent with a floor or cap, or a fixed amount); null = commissionPercent only. */
  commissionRule: jsonb("commission_rule"),
  commissionPaise: integer("commission_paise"),
  commissionGstPaise: integer("commission_gst_paise"),
  commissionChargedAt: timestamp("commission_charged_at"),
  cancelRequestedAt: timestamp("cancel_requested_at"),
  cancelRequestNote: text("cancel_request_note"),
  reviewPromptedAt: timestamp("review_prompted_at"),
  checklist: jsonb("checklist").notNull().default([] as any),   // [{ text, done, owner }]
  staff: jsonb("staff").notNull().default([] as any),           // [{ name, role, phone }]
  notes: text("notes"),
  finalInvoiceDocumentId: integer("final_invoice_document_id").references(() => taxDocuments.id),
  cancelledReason: text("cancelled_reason"),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Advance and milestone payments. A paid one carries its GST receipt voucher. */
export const eventMilestones = pgTable("event_milestones", {
  id: serial("id").primaryKey(),
  bookingId: integer("booking_id").notNull().references(() => eventBookings.id, { onDelete: 'cascade' }),
  label: text("label").notNull(),
  dueDate: text("due_date"),
  amountPaise: integer("amount_paise").notNull(),          // GST-inclusive
  status: text("status").notNull().default('due'),         // due | paid
  paidOn: text("paid_on"),
  method: text("method"),
  reference: text("reference"),
  receiptDocumentId: integer("receipt_document_id").references(() => taxDocuments.id),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
});

export const eventVendors = pgTable("event_vendors", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  category: text("category").notNull().default('other'),
  phone: text("phone"),
  gstin: text("gstin"),
  notes: text("notes"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

/** What the partner owes a vendor for one event. Paid with a GST bill → it joins the purchase register. */
export const eventVendorCosts = pgTable("event_vendor_costs", {
  id: serial("id").primaryKey(),
  bookingId: integer("booking_id").notNull().references(() => eventBookings.id, { onDelete: 'cascade' }),
  vendorId: integer("vendor_id").notNull().references(() => eventVendors.id),
  description: text("description").notNull(),
  taxablePaise: integer("taxable_paise").notNull(),
  gstPaise: integer("gst_paise").notNull().default(0),
  dueDate: text("due_date"),
  status: text("status").notNull().default('due'),         // due | paid
  paidOn: text("paid_on"),
  reference: text("reference"),
  billNumber: text("bill_number"),
  purchaseBillId: integer("purchase_bill_id").references(() => partnerPurchaseBills.id),
  createdAt: timestamp("created_at").defaultNow(),
});

export type EventPackage = typeof eventPackages.$inferSelect;
export type EventEnquiry = typeof eventEnquiries.$inferSelect;
export type EventBooking = typeof eventBookings.$inferSelect;
export type EventMilestone = typeof eventMilestones.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Partner Hub (phase 7) — sell products through the UniteFix store
// ─────────────────────────────────────────────────────────────────────────────

/** Commission per product category; anything unlisted uses the platform default. */
export const marketplaceCommission = pgTable("marketplace_commission", {
  productCategoryId: integer("product_category_id").primaryKey().references(() => productCategories.id),
  percent: decimal("percent", { precision: 5, scale: 2 }).notNull(),
  minPaise: integer("min_paise").notNull().default(0),
  updatedBy: integer("updated_by"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** One customer payment for a cart of partner listings, priced on the server. */
export const marketCheckouts = pgTable("market_checkouts", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  productOrderId: integer("product_order_id").references(() => productOrders.id),
  razorpayOrderId: text("razorpay_order_id").unique(),
  razorpayPaymentId: text("razorpay_payment_id"),
  amountPaise: integer("amount_paise").notNull(),
  lines: jsonb("lines").notNull(),
  address: text("address").notNull(),
  pincode: text("pincode"),
  customerName: text("customer_name"),
  customerPhone: text("customer_phone"),
  status: text("status").notNull().default('pending'),     // pending | paid | failed | expired | refund_due
  createdAt: timestamp("created_at").defaultNow(),
  paidAt: timestamp("paid_at"),
  // Store v2: one checkout per Idempotency-Key per customer; how it started; when its stock hold ends
  idempotencyKey: text("idempotency_key"),
  source: text("source").notNull().default('cart'),         // cart | buy_now
  shipStateCode: text("ship_state_code"),                   // GST state code of the delivery address (place of supply)
  expiresAt: timestamp("expires_at"),
  failureReason: text("failure_reason"),
});

/**
 * A customer's Shop delivery addresses (StoreAddresses): full postal
 * addresses for the invoice and the parcel label, most recently used first.
 */
export const storeAddresses = pgTable("store_addresses", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
  label: text("label"),                                     // Home | Work | anything short
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  line1: text("line1").notNull(),
  line2: text("line2"),
  city: text("city").notNull(),
  pincode: text("pincode").notNull(),
  stateCode: text("state_code").notNull(),
  lastUsedAt: timestamp("last_used_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({ userIdx: index("store_addresses_user_idx").on(t.userId) }));

/**
 * Store v2 cart: one row per product (and variant) per customer. The price
 * seen is kept only to say "the price changed"; checkout always re-prices.
 */
export const storeCartLines = pgTable("store_cart_lines", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
  productId: integer("product_id").notNull().references(() => products.id, { onDelete: 'cascade' }),
  variantId: integer("variant_id").references(() => productVariants.id, { onDelete: 'cascade' }),
  quantity: integer("quantity").notNull(),
  pricePaiseSeen: integer("price_paise_seen"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Stock held for a checkout while the customer pays. Available stock is
 * on-hand stock minus active holds, computed under a row lock on the stock row.
 * held → consumed (paid) | released (expired, failed, replaced).
 */
export const storeStockReservations = pgTable("store_stock_reservations", {
  id: serial("id").primaryKey(),
  checkoutId: integer("checkout_id").notNull().references(() => marketCheckouts.id, { onDelete: 'cascade' }),
  productId: integer("product_id").notNull().references(() => products.id),
  variantId: integer("variant_id").references(() => productVariants.id),
  quantity: integer("quantity").notNull(),
  status: text("status").notNull().default('held'),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  releasedAt: timestamp("released_at"),
});

/** The split: one per seller per checkout. What the seller fulfils and what settles. */
export const sellerOrders = pgTable("seller_orders", {
  id: serial("id").primaryKey(),
  code: text("code").notNull().unique(),
  checkoutId: integer("checkout_id").notNull().references(() => marketCheckouts.id),
  productOrderId: integer("product_order_id").references(() => productOrders.id),
  /** The partner selling; null = UniteFix's own sale (its GSTIN, its invoice series, no commission or TCS). */
  sellerPartnerId: integer("seller_partner_id").references(() => businessPartners.id),
  userId: integer("user_id").notNull().references(() => users.id),
  status: text("status").notNull().default('placed'),       // placed | confirmed | packed | dispatched | delivered | cancelled | returned
  taxablePaise: integer("taxable_paise").notNull(),
  gstPaise: integer("gst_paise").notNull(),
  totalPaise: integer("total_paise").notNull(),
  commissionPaise: integer("commission_paise").notNull().default(0),
  commissionGstPaise: integer("commission_gst_paise").notNull().default(0),
  tcsPaise: integer("tcs_paise").notNull().default(0),
  tdsPaise: integer("tds_paise").notNull().default(0),
  shipName: text("ship_name"), shipPhone: text("ship_phone"), shipAddress: text("ship_address"), shipPincode: text("ship_pincode"),
  courier: text("courier"), trackingId: text("tracking_id"),
  confirmedAt: timestamp("confirmed_at"), dispatchedAt: timestamp("dispatched_at"), deliveredAt: timestamp("delivered_at"),
  cancelledAt: timestamp("cancelled_at"), cancelReason: text("cancel_reason"), cancelledBy: text("cancelled_by"),
  refundPaise: integer("refund_paise").notNull().default(0), refundStatus: text("refund_status"), refundReference: text("refund_reference"),
  returnWindowDays: integer("return_window_days").notNull().default(7),
  settleAfter: timestamp("settle_after"), settledAt: timestamp("settled_at"),
  invoiceDocumentId: integer("invoice_document_id").references(() => taxDocuments.id),
  creditNoteDocumentId: integer("credit_note_document_id").references(() => taxDocuments.id),
  returnReason: text("return_reason"), returnRequestedAt: timestamp("return_requested_at"), returnStatus: text("return_status"),  // requested | approved | rejected | received
  // Payment collection fee, charged with the commission at settlement
  gatewayFeePaise: integer("gateway_fee_paise").notNull().default(0),
  gatewayFeeGstPaise: integer("gateway_fee_gst_paise").notNull().default(0),
  // Late dispatch / seller cancellation, charged to the ledger when it happens; staff can waive
  penaltyPaise: integer("penalty_paise").notNull().default(0),
  penaltyReason: text("penalty_reason"),
  penaltyWaivedAt: timestamp("penalty_waived_at"),
  // Courier booked through UniteFix (Delhivery): the parcel and the courier's reference
  shipmentRef: text("shipment_ref"),
  parcel: jsonb("parcel"),                                  // { weightGrams, lengthCm, widthCm, heightCm }
  courierChargePaise: integer("courier_charge_paise").notNull().default(0),   // charged to the seller at booking, + GST
  courierChargeGstPaise: integer("courier_charge_gst_paise").notNull().default(0),
  installationStatus: text("installation_status"),          // null (none bought) | pending | done — settles only when done
  installedAt: timestamp("installed_at"),
  /** Carrier the parcel was booked with through UniteFix: india_post | delhivery; null when the seller typed their own. */
  carrier: text("carrier"),
  /** Where the parcel is, from the carrier: booked | pickup_cancelled | handed_over | in_transit | on_hold | out_for_delivery | delivered | returning | returned. */
  trackingStatus: text("tracking_status"),
  trackingUpdatedAt: timestamp("tracking_updated_at"),
  // Store v2: place of supply, and the GST vouchers for the prepaid amount (Rules 50/51)
  shipStateCode: text("ship_state_code"),
  receiptVoucherDocumentId: integer("receipt_voucher_document_id").references(() => taxDocuments.id),
  refundVoucherDocumentId: integer("refund_voucher_document_id").references(() => taxDocuments.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const sellerOrderItems = pgTable("seller_order_items", {
  id: serial("id").primaryKey(),
  sellerOrderId: integer("seller_order_id").notNull().references(() => sellerOrders.id, { onDelete: 'cascade' }),
  productId: integer("product_id").notNull().references(() => products.id),
  variantId: integer("variant_id").references(() => productVariants.id),
  variantLabel: text("variant_label"),
  name: text("name").notNull(),
  quantity: integer("quantity").notNull(),
  unitPricePaise: integer("unit_price_paise").notNull(),   // GST-inclusive selling price
  mrpPaise: integer("mrp_paise"),
  gstRate: decimal("gst_rate", { precision: 5, scale: 2 }).notNull(),
  hsnCode: text("hsn_code"),
  taxablePaise: integer("taxable_paise").notNull(),
  taxPaise: integer("tax_paise").notNull(),
  commissionPaise: integer("commission_paise").notNull().default(0),
  kind: text("kind").notNull().default('goods'),           // goods | installation
});

export const sellerOrderEvents = pgTable("seller_order_events", {
  id: serial("id").primaryKey(),
  sellerOrderId: integer("seller_order_id").notNull().references(() => sellerOrders.id, { onDelete: 'cascade' }),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
  actorType: text("actor_type").notNull(),                   // seller | customer | admin | system
  actorId: integer("actor_id"),
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow(),
});

/** Verified-purchase reviews: one per order line, after delivery. */
export const productReviews = pgTable("product_reviews", {
  id: serial("id").primaryKey(),
  sellerOrderItemId: integer("seller_order_item_id").notNull().unique().references(() => sellerOrderItems.id, { onDelete: 'cascade' }),
  userId: integer("user_id").notNull().references(() => users.id),
  productId: integer("product_id").notNull().references(() => products.id),
  sellerPartnerId: integer("seller_partner_id").references(() => businessPartners.id),   // null = sold by UniteFix
  rating: integer("rating").notNull(),
  review: text("review"),
  sellerReply: text("seller_reply"),
  isVisible: boolean("is_visible").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type SellerOrder = typeof sellerOrders.$inferSelect;
export type MarketCheckout = typeof marketCheckouts.$inferSelect;

/** The Partner Hub's alert feed (the bell). Also emailed / pushed / texted per the partner's preferences. */
export const hubAlerts = pgTable("hub_alerts", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  link: text("link"),
  refType: text("ref_type"),
  refId: integer("ref_id"),
  readAt: timestamp("read_at"),
  createdAt: timestamp("created_at").defaultNow(),
});


/**
 * A link a partner sends a customer to pay online — an invoice's balance or
 * an event milestone. UniteFix collects through its gateway and owes the
 * partner the amount less the collection fee (both on the partner ledger).
 */
export const partnerPayLinks = pgTable("partner_pay_links", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  token: text("token").notNull().unique(),
  kind: text("kind").notNull(),                 // invoice | milestone
  refId: integer("ref_id").notNull(),           // tax_documents.id | event_milestones.id
  customerId: integer("customer_id"),
  description: text("description").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  status: text("status").notNull().default('open'), // open | paid | cancelled
  razorpayOrderId: text("razorpay_order_id"),
  razorpayPaymentId: text("razorpay_payment_id"),
  method: text("method"),
  paidAt: timestamp("paid_at"),
  feePaise: integer("fee_paise").notNull().default(0),
  feeGstPaise: integer("fee_gst_paise").notNull().default(0),
  note: text("note"),                           // what happened when it was applied, if not routine
  createdByAdminUserId: integer("created_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
});
export type PartnerPayLink = typeof partnerPayLinks.$inferSelect;

/** Days a field partner is closed: the assign-by clock and auto-assign wait for the next working day. */
export const partnerHolidays = pgTable("partner_holidays", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  day: text("day").notNull(),                   // YYYY-MM-DD (IST)
  reason: text("reason"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ bpDay: uniqueIndex("partner_holidays_bp_day_idx").on(t.businessPartnerId, t.day) }));
export type PartnerHoliday = typeof partnerHolidays.$inferSelect;

/**
 * Parts a partner puts in UniteFix's warehouse on sale-or-return. UniteFix
 * sells them through the B2B catalogue and its jobs; the partner is paid the
 * agreed payout for each unit drawn from the warehouse, and invoices UniteFix
 * monthly for what was drawn. Unsold units can go back.
 */
export const consignmentLots = pgTable("consignment_lots", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  sparePartId: integer("spare_part_id").notNull().references(() => spareParts.id),
  quantityOffered: integer("quantity_offered").notNull(),
  quantityReceived: integer("quantity_received").notNull().default(0),
  quantitySold: integer("quantity_sold").notNull().default(0),
  quantityReturned: integer("quantity_returned").notNull().default(0),
  unitPayoutPaise: integer("unit_payout_paise").notNull(),          // before GST
  status: text("status").notNull().default('proposed'),             // proposed | received | rejected | closed | withdrawn
  notes: text("notes"),
  reviewNote: text("review_note"),
  receivedAt: timestamp("received_at"),
  receivedByAdminId: integer("received_by_admin_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({ bpIdx: index("consignment_lots_bp_idx").on(t.businessPartnerId), partIdx: index("consignment_lots_part_idx").on(t.sparePartId, t.status) }));

/** Units drawn from a lot: one row per lot per stock movement. */
export const consignmentDraws = pgTable("consignment_draws", {
  id: serial("id").primaryKey(),
  lotId: integer("lot_id").notNull().references(() => consignmentLots.id, { onDelete: 'cascade' }),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  sparePartId: integer("spare_part_id").notNull(),
  movementId: integer("movement_id").notNull(),                    // spare_part_movements.id
  quantity: integer("quantity").notNull(),
  unitPayoutPaise: integer("unit_payout_paise").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ lotMove: uniqueIndex("consignment_draws_lot_move_idx").on(t.lotId, t.movementId), bpIdx: index("consignment_draws_bp_idx").on(t.businessPartnerId, t.createdAt) }));
export type ConsignmentLot = typeof consignmentLots.$inferSelect;

/**
 * A spare part the technician wants to fit, waiting on the customer.
 *
 * The technician asks; only the customer (the booking's owner, never the
 * technician's own login) can approve or reject. Approved requests are what
 * request-payment bills. Items are stored already priced by the server.
 */
export const partRequests = pgTable("part_requests", {
  id: serial("id").primaryKey(),
  serviceRequestId: integer("service_request_id").notNull().references(() => serviceRequests.id),
  employeeId: integer("employee_id").notNull(),
  customerUserId: integer("customer_user_id").notNull(),
  status: text("status").notNull().default('pending'),   // pending | approved | rejected | cancelled | expired
  items: jsonb("items").notNull(),                        // priced PartItemInput[] (paise, gst, warranty)
  reason: text("reason"),                                 // why it is needed, in the technician's words
  partsPaise: integer("parts_paise").notNull().default(0),
  gstPaise: integer("gst_paise").notNull().default(0),
  totalPaise: integer("total_paise").notNull().default(0),
  // Extra work the technician did beyond the booked service, all-in prices
  // (GST and UniteFix's fee are inside them, as in a catalogue price).
  workItems: jsonb("work_items").notNull().default([]),   // [{ description, amountPaise }]
  workPaise: integer("work_paise").notNull().default(0),
  workGstPaise: integer("work_gst_paise").notNull().default(0),
  earlierWarranty: jsonb("earlier_warranty"),             // the same part still under warranty from an earlier job, if any
  customerNote: text("customer_note"),                    // why the customer rejected / their question
  sentAt: timestamp("sent_at").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  decidedAt: timestamp("decided_at"),
  decidedByUserId: integer("decided_by_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ srIdx: index("part_requests_sr_idx").on(t.serviceRequestId, t.status) }));
export type PartRequest = typeof partRequests.$inferSelect;

/** An events partner's decoration themes, shown on their public page for clients to pick. */
export const eventThemes = pgTable("event_themes", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  description: text("description"),
  suitableFor: text("suitable_for"),            // "Birthdays, baby showers"
  photos: jsonb("photos").$type<string[]>(),
  pricePaise: integer("price_paise").notNull().default(0),   // decoration for this theme, before GST; 0 = included
  sac: text("sac").notNull().default('998596'),
  gstRate: decimal("gst_rate", { precision: 5, scale: 2 }).notNull().default('18'),
  isActive: boolean("is_active").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Photos of past events and Instagram posts — the partner's portfolio on their public page. */
export const eventGallery = pgTable("event_gallery", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  kind: text("kind").notNull(),                 // photo | instagram
  url: text("url").notNull(),                   // image URL, or the canonical Instagram post URL
  caption: text("caption"),
  themeId: integer("theme_id"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
});
export type EventTheme = typeof eventThemes.$inferSelect;
export type EventGalleryItem = typeof eventGallery.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Celebrations — halls, photographers and the public listing of both
// ─────────────────────────────────────────────────────────────────────────────

/** A bookable space in a hall partner's property: main hall, mini hall, lawn. */
export const venueSpaces = pgTable("venue_spaces", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  kind: text("kind").notNull().default('hall'),            // hall | banquet | lawn | terrace | rooftop | room | other
  description: text("description"),
  seated: integer("seated"),
  floating: integer("floating"),                           // standing / floating guests
  areaSqft: integer("area_sqft"),
  photos: jsonb("photos").$type<string[]>(),
  videoUrl: text("video_url"),                             // a YouTube / Vimeo / Instagram tour
  features: jsonb("features").$type<string[]>(),           // this space's own: "AC", "Stage", "Dining hall for 200"
  included: text("included"),                              // what the rent includes
  // Rent before GST, in paise, by kind of day and part of day. 0 / missing = not offered.
  rates: jsonb("rates").$type<{ weekday?: Record<string, number>; weekend?: Record<string, number>; peak?: Record<string, number> }>(),
  sac: text("sac").notNull().default('997212'),
  gstRate: decimal("gst_rate", { precision: 5, scale: 2 }).notNull().default('18'),
  isActive: boolean("is_active").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type VenueSpace = typeof venueSpaces.$inferSelect;

/**
 * Who has which date. One row per resource, day and half-day (am / pm; a full
 * day is both). A partial unique index over live rows (hold, booked, blocked)
 * makes a double booking impossible, whatever the screens do.
 */
export const bookingCalendar = pgTable("booking_calendar", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  resourceKind: text("resource_kind").notNull(),          // space | crew
  resourceId: integer("resource_id").notNull(),           // venue_spaces.id, or the photographer's crew number (1…)
  day: text("day").notNull(),                             // YYYY-MM-DD
  part: text("part").notNull(),                           // am | pm
  status: text("status").notNull(),                       // hold | booked | blocked | released
  holdExpiresAt: timestamp("hold_expires_at"),
  enquiryId: integer("enquiry_id"),
  bookingId: integer("booking_id"),
  note: text("note"),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  releasedAt: timestamp("released_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ dayIdx: index("booking_calendar_bp_day_idx").on(t.businessPartnerId, t.day) }));
export type BookingCalendarRow = typeof bookingCalendar.$inferSelect;

/** A partner's public listing in Celebrations, reviewed by UniteFix before it goes live. */
export const partnerListings = pgTable("partner_listings", {
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  kind: text("kind").notNull(),                            // venue | portfolio | events
  status: text("status").notNull().default('draft'),       // draft | submitted | live | changes_requested | paused
  reviewNote: text("review_note"),
  submittedAt: timestamp("submitted_at"),
  reviewedAt: timestamp("reviewed_at"),
  reviewedByAdminId: integer("reviewed_by_admin_id"),
  featured: boolean("featured").notNull().default(false),
  commissionPercent: decimal("commission_percent", { precision: 5, scale: 2 }),   // null = the default for the kind
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({ pk: primaryKey({ columns: [t.businessPartnerId, t.kind] }) }));
export type PartnerListing = typeof partnerListings.$inferSelect;

/** A photographer's albums — one story per event. */
export const portfolioAlbums = pgTable("portfolio_albums", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  title: text("title").notNull(),
  story: text("story"),
  location: text("location"),
  eventDate: text("event_date"),
  category: text("category").notNull().default('wedding'), // wedding | pre_wedding | candid | maternity | baby | portrait | product | event | other
  coverUrl: text("cover_url"),
  isPublished: boolean("is_published").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type PortfolioAlbum = typeof portfolioAlbums.$inferSelect;

/** Photos, short uploaded clips and linked films (YouTube, Vimeo, Instagram). */
export const portfolioMedia = pgTable("portfolio_media", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  albumId: integer("album_id").references(() => portfolioAlbums.id, { onDelete: 'cascade' }),
  kind: text("kind").notNull(),                            // photo | video | embed
  url: text("url").notNull(),
  thumbUrl: text("thumb_url"),
  provider: text("provider"),                              // youtube | vimeo | instagram (embeds)
  width: integer("width"),
  height: integer("height"),
  durationSec: integer("duration_sec"),
  caption: text("caption"),
  featured: boolean("featured").notNull().default(false),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ bpIdx: index("portfolio_media_bp_idx").on(t.businessPartnerId, t.albumId, t.sortOrder) }));
export type PortfolioMedia = typeof portfolioMedia.$inferSelect;

/** Verified reviews: one per booking made through UniteFix, after the event. */
export const partnerReviews = pgTable("partner_reviews", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  kind: text("kind").notNull(),                            // venue | portfolio | events
  bookingId: integer("booking_id").notNull().unique(),
  reviewerName: text("reviewer_name").notNull(),           // "Priya S."
  occasion: text("occasion"),
  eventDate: text("event_date"),
  rating: integer("rating").notNull(),                     // 1–5
  body: text("body"),
  reply: text("reply"),
  repliedAt: timestamp("replied_at"),
  status: text("status").notNull().default('published'),   // published | hidden
  hiddenReason: text("hidden_reason"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ bpIdx: index("partner_reviews_bp_idx").on(t.businessPartnerId, t.status) }));
export type PartnerReview = typeof partnerReviews.$inferSelect;

/** A Celebrations plan: one client asking several partners for the same day at once. */
export const celebrationBaskets = pgTable("celebration_baskets", {
  id: serial("id").primaryKey(),
  token: text("token").notNull().unique(),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  email: text("email"),
  userId: integer("user_id"),
  occasion: text("occasion"),
  eventDate: text("event_date").notNull(),
  guests: integer("guests"),
  createdAt: timestamp("created_at").defaultNow(),
});
export type CelebrationBasket = typeof celebrationBaskets.$inferSelect;

/**
 * A customer or expert asks UniteFix to delete their account; staff approve
 * (the account is deactivated and marked deleted, exactly as self-deletion
 * did) or deny with a reason the person sees.
 */
export const accountDeletionRequests = pgTable("account_deletion_requests", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  role: text("role").notNull(),                          // user | serviceman | business_partner
  reasonCategory: text("reason_category"),               // not_using | privacy | bad_experience | duplicate | moving | other
  reason: text("reason").notNull(),                      // in their own words
  status: text("status").notNull().default('pending'),   // pending | approved | denied | cancelled
  adminNote: text("admin_note"),                         // shown to the person on a denial
  decidedByAdminId: integer("decided_by_admin_id"),
  decidedAt: timestamp("decided_at"),
  source: text("source").notNull().default('app'),       // app | legacy_app (an older app's one-tap delete)
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ userIdx: index("account_deletion_requests_user_idx").on(t.userId, t.status) }));
export type AccountDeletionRequest = typeof accountDeletionRequests.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Newspapers — media partners publish editions; readers follow and read them
// ─────────────────────────────────────────────────────────────────────────────

/** A media partner's newspaper, reviewed by UniteFix before readers see it. */
export const newsPapers = pgTable("news_papers", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().unique().references(() => businessPartners.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  language: text("language").notNull().default('kannada'),   // kannada | english | hindi | marathi | konkani | tulu | urdu | other
  city: text("city"),
  frequency: text("frequency").notNull().default('daily'),     // daily | weekly | fortnightly | monthly
  description: text("description"),
  logoUrl: text("logo_url"),
  status: text("status").notNull().default('draft'),           // draft | submitted | live | changes_requested | paused
  reviewNote: text("review_note"),
  archiveUntil: timestamp("archive_until"),                     // a paid 30-day archive runs until this moment
  planRemindedFor: timestamp("plan_reminded_for"),              // the archiveUntil we last warned about
  /** Paper Pro free trial: once per business, started by the paper from its Hub. */
  proTrialStartedAt: timestamp("pro_trial_started_at"),
  proTrialEndsAt: timestamp("pro_trial_ends_at"),
  proTrialReminded: integer("pro_trial_reminded").notNull().default(0),   // days-left mark last warned at (7, 2, 0)
  /** Breaking-news alerts a day for this paper; null = UniteFix's default. */
  alertDailyLimit: integer("alert_daily_limit"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type NewsPaper = typeof newsPapers.$inferSelect;

/** One edition (a day's paper, or a city edition of it). The PDF is private; the preview is public. */
export const newsEditions = pgTable("news_editions", {
  id: serial("id").primaryKey(),
  paperId: integer("paper_id").notNull().references(() => newsPapers.id, { onDelete: 'cascade' }),
  editionDate: text("edition_date").notNull(),                 // YYYY-MM-DD
  title: text("title").notNull().default('Main edition'),
  headline: text("headline"),
  pageCount: integer("page_count").notNull().default(1),
  fileKey: text("file_key"),                                   // private storage key; null once removed
  fileSize: integer("file_size").notNull().default(0),
  previewUrl: text("preview_url"),                             // top half of page 1, public
  publicToken: text("public_token").notNull().unique(),
  status: text("status").notNull().default('live'),            // live | removed | expired
  removedReason: text("removed_reason"),
  reads: integer("reads").notNull().default(0),
  linkViews: integer("link_views").notNull().default(0),
  /** A scheduled edition (status 'scheduled') goes live at this moment, and followers are told then. */
  releaseAt: timestamp("release_at"),
  notifiedAt: timestamp("notified_at"),
  publishedAt: timestamp("published_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ paperIdx: index("news_editions_paper_idx").on(t.paperId, t.editionDate) }));
export type NewsEdition = typeof newsEditions.$inferSelect;

export const newsFollows = pgTable("news_follows", {
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
  paperId: integer("paper_id").notNull().references(() => newsPapers.id, { onDelete: 'cascade' }),
  source: text("source"),                                      // app | link | qr | web
  /** The reader keeps the paper's editions but not its breaking-news alerts. */
  alertsMuted: boolean("alerts_muted").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ pk: primaryKey({ columns: [t.userId, t.paperId] }) }));

/** Who read which edition (once per reader) — the paper's readership numbers. */
export const newsReads = pgTable("news_reads", {
  userId: integer("user_id").notNull(),
  editionId: integer("edition_id").notNull().references(() => newsEditions.id, { onDelete: 'cascade' }),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ pk: primaryKey({ columns: [t.userId, t.editionId] }) }));

/** A paid 30-day archive: 1, 3 or 6 months, plus GST, paid online. */
export const newsArchivePlans = pgTable("news_archive_plans", {
  id: serial("id").primaryKey(),
  paperId: integer("paper_id").notNull().references(() => newsPapers.id, { onDelete: 'cascade' }),
  months: integer("months").notNull(),
  amountPaise: integer("amount_paise").notNull(),               // before GST
  gstPaise: integer("gst_paise").notNull(),
  status: text("status").notNull().default('created'),         // created | paid | failed
  razorpayOrderId: text("razorpay_order_id"),
  razorpayPaymentId: text("razorpay_payment_id"),
  startsAt: timestamp("starts_at"),
  endsAt: timestamp("ends_at"),
  invoiceDocumentId: integer("invoice_document_id"),
  createdByAdminUserId: integer("created_by_admin_user_id"),
  paidAt: timestamp("paid_at"),
  createdAt: timestamp("created_at").defaultNow(),
});
export type NewsArchivePlan = typeof newsArchivePlans.$inferSelect;

/**
 * Referral band: a customer's free enquiry (travel, hotels, catering, loans,
 * real estate, driving school...). Sent first to partner businesses that take
 * the service in the customer's pincode; the first to take it gets the
 * customer's number. Not taken within BUSINESS_CONFIG.ENQUIRY_PARTNER_HOURS,
 * it shows for UniteFix staff, who call back or forward it (enquiry.service.ts).
 */
export const serviceEnquiries = pgTable("service_enquiries", {
  id: serial("id").primaryKey(),
  ref: text("ref").notNull().unique(),                         // EQ000123
  userId: integer("user_id").notNull().references(() => users.id),
  catalogServiceId: integer("catalog_service_id").references(() => services.id),
  categoryId: integer("category_id").references(() => serviceCategories.id),
  serviceName: text("service_name").notNull(),
  pincode: text("pincode"),
  address: text("address"),
  details: text("details").notNull(),
  preferredDate: text("preferred_date"),                       // YYYY-MM-DD, optional
  budget: text("budget"),
  // new → taken (a partner) | forwarded (staff gave it to a partner) | contacted (staff called) → closed
  status: text("status").notNull().default('new'),
  partnerId: integer("partner_id").references((): any => businessPartners.id),
  notifiedPartnerIds: jsonb("notified_partner_ids").notNull().default([]),
  takenAt: timestamp("taken_at"),
  staffDueAt: timestamp("staff_due_at"),                       // when it shows for staff if nobody takes it
  staffNote: text("staff_note"),
  closedReason: text("closed_reason"),
  closedAt: timestamp("closed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  userIdx: index("service_enquiries_user_idx").on(table.userId),
  statusIdx: index("service_enquiries_status_idx").on(table.status),
  partnerIdx: index("service_enquiries_partner_idx").on(table.partnerId),
}));
export type ServiceEnquiry = typeof serviceEnquiries.$inferSelect;

/**
 * Home screen cards (shared/home-cards.ts): sets of up to four "Home Services"
 * cards that staff schedule always, every year between two days, or on dates.
 */
export const homeCardSets = pgTable("home_card_sets", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),                                 // for staff: "Monsoon", "Tax season"
  heading: text("heading"),                                     // above the cards on the app; null = "Home Services"
  schedule: text("schedule").notNull().default('yearly'),       // always | yearly | dates
  fromMmdd: text("from_mmdd"),                                  // yearly: MM-DD (may be after toMmdd: across the new year)
  toMmdd: text("to_mmdd"),
  startsOn: text("starts_on"),                                  // dates: YYYY-MM-DD
  endsOn: text("ends_on"),
  priority: integer("priority").notNull().default(0),          // higher wins when sets overlap
  isActive: boolean("is_active").notNull().default(true),
  cards: jsonb("cards").notNull().default([]),                  // HomeCard[] in order, at most 4
  createdBy: integer("created_by"),
  updatedBy: integer("updated_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type HomeCardSet = typeof homeCardSets.$inferSelect;

/**
 * Connections to outside services that staff set up in the admin (WhatsApp
 * Cloud API). config holds the non-secret settings; secret is sealed
 * (server/lib/secret-box.ts) and never sent back to the browser.
 */
export const integrationSettings = pgTable("integration_settings", {
  key: text("key").primaryKey(),                                // 'whatsapp'
  config: jsonb("config").notNull().default({}),
  secret: text("secret"),
  updatedBy: integer("updated_by"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Travel planner (shared/travel.ts). Staff manage regions ("Sirsi tourism"),
 * the places in them and the pickup points; customers send a trip plan for a
 * quotation, and a travel manager is assigned to call them.
 */
export const travelRegions = pgTable("travel_regions", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),                                 // "Murdeshwar to Gokarna"
  tagline: text("tagline"),                                     // "Temples, beaches and the island"
  photoKey: text("photo_key"),                                  // bundled app photo, e.g. 'coast'
  photoUrl: text("photo_url"),
  bestMonths: jsonb("best_months").notNull().default([]),       // 1-12
  sortOrder: integer("sort_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type TravelRegion = typeof travelRegions.$inferSelect;

export const travelPlaces = pgTable("travel_places", {
  id: serial("id").primaryKey(),
  regionId: integer("region_id").references(() => travelRegions.id),
  name: text("name").notNull(),
  kind: text("kind").notNull().default('nature'),              // PLACE_KINDS
  description: text("description"),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  visitMinutes: integer("visit_minutes").notNull().default(90),
  bestMonths: jsonb("best_months").notNull().default([]),
  featured: boolean("featured").notNull().default(false),      // "Best pick" in the app
  photoUrl: text("photo_url"),
  sortOrder: integer("sort_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type TravelPlace = typeof travelPlaces.$inferSelect;

export const travelPickups = pgTable("travel_pickups", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),                                 // "Sirsi", "Hubballi airport"
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
});
export type TravelPickup = typeof travelPickups.$inferSelect;

export const travelTrips = pgTable("travel_trips", {
  id: serial("id").primaryKey(),
  code: text("code").notNull().unique(),                        // "TR-7K2M9Q", what the customer and manager quote
  customerUserId: integer("customer_user_id").references(() => users.id),
  contactName: text("contact_name").notNull(),
  contactPhone: text("contact_phone").notNull(),
  adults: integer("adults").notNull().default(1),
  children: integer("children").notNull().default(0),
  tripType: text("trip_type").notNull().default('round_trip'), // round_trip | one_way
  pickupId: integer("pickup_id"),
  pickupText: text("pickup_text"),                              // the name, or what the customer typed
  dropId: integer("drop_id"),
  dropText: text("drop_text"),
  regionIds: jsonb("region_ids").notNull().default([]),
  placeIds: jsonb("place_ids").notNull().default([]),           // in the planned order
  plan: jsonb("plan"),                                          // TripPlan when sent
  pace: text("pace").notNull().default('balanced'),
  startDate: text("start_date"),                                // YYYY-MM-DD
  days: integer("days"),
  stay: text("stay").notNull().default('standard'),            // StayChoice
  rooms: integer("rooms"),
  needsCab: boolean("needs_cab").notNull().default(true),
  needsGuide: boolean("needs_guide").notNull().default(false),
  budgetPerPerson: integer("budget_per_person"),                // rupees
  notes: text("notes"),
  status: text("status").notNull().default('new'),             // TRIP_STATUSES
  managerAdminId: integer("manager_admin_id").references(() => adminUsers.id),
  managerName: text("manager_name"),
  managerPhone: text("manager_phone"),
  assignedAt: timestamp("assigned_at"),
  quoteAmount: integer("quote_amount"),                         // rupees, for the whole group
  quoteNote: text("quote_note"),
  quotedAt: timestamp("quoted_at"),
  staffNote: text("staff_note"),
  // The customer quotation and its advance (travel.service.ts): the price is held until
  // quoteValidUntil; booking takes advancePercent of it, not refundable.
  quoteValidUntil: timestamp("quote_valid_until"),
  chosenQuoteId: integer("chosen_quote_id"),
  costAmount: integer("cost_amount"),                          // what the chosen supplier charges us
  advancePercent: integer("advance_percent"),
  advanceAmount: integer("advance_amount"),                    // rupees
  advanceStatus: text("advance_status").notNull().default('none'), // none | due | paid
  advancePaidAt: timestamp("advance_paid_at"),
  advancePaymentId: text("advance_payment_id"),
  paymentLinkId: text("payment_link_id"),
  paymentLinkUrl: text("payment_link_url"),
  paymentLinkStatus: text("payment_link_status"),              // created | paid | expired | cancelled
  // Trip day (Phase 1 safety): the pickup code the traveller gives the driver, and when it ran.
  startCode: text("start_code"),
  startedAt: timestamp("started_at"),
  endedAt: timestamp("ended_at"),
  reminderSentAt: timestamp("reminder_sent_at"),
  lateAlertAt: timestamp("late_alert_at"),
  // Trip tracking (Phase 2) and money (Phase 3).
  lastLat: doublePrecision("last_lat"),
  lastLng: doublePrecision("last_lng"),
  lastPingAt: timestamp("last_ping_at"),
  lastPingSource: text("last_ping_source"),
  familyToken: text("family_token").unique(),
  checkedPlaceIds: jsonb("checked_place_ids").notNull().default([]),
  liveAlerts: jsonb("live_alerts").notNull().default({}),        // when each alert last fired, so it fires once
  ratedAt: timestamp("rated_at"),
  balanceReceived: integer("balance_received"),                   // rupees collected on the trip
  balanceMethod: text("balance_method"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({
  statusIdx: index("travel_trips_status_idx").on(t.status),
  customerIdx: index("travel_trips_customer_idx").on(t.customerUserId),
}));
export type TravelTrip = typeof travelTrips.$inferSelect;

export const travelTripMembers = pgTable("travel_trip_members", {
  id: serial("id").primaryKey(),
  tripId: integer("trip_id").notNull().references(() => travelTrips.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  phone: text("phone"),
  status: text("status").notNull().default('invited'),         // invited
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * Travel partners: cab operators, hotels, homestays, guides and boat or
 * activity operators in each area. The travel manager asks them for prices
 * (by phone or WhatsApp) and records each quote on the trip.
 */
export const travelPartners = pgTable("travel_partners", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  kinds: jsonb("kinds").notNull().default([]),                  // TRAVEL_PARTNER_KINDS
  baseTown: text("base_town"),
  regionIds: jsonb("region_ids").notNull().default([]),         // regions they serve
  contactName: text("contact_name"),
  phone: text("phone"),
  notes: text("notes"),
  isActive: boolean("is_active").notNull().default(true),
  /** Their Partner Hub account, once they have one: price requests, assignments, fleet and pay go through it. */
  businessPartnerId: integer("business_partner_id").unique().references(() => businessPartners.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type TravelPartner = typeof travelPartners.$inferSelect;

/** A travel partner's drivers. The licence is checked (Cashfree or staff) before a driver can take a trip. */
export const travelFleetDrivers = pgTable("travel_fleet_drivers", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  photoUrl: text("photo_url"),
  dlNumber: text("dl_number").notNull(),
  dob: text("dob"),                                             // yyyy-mm-dd, needed for the licence check
  dlStatus: text("dl_status").notNull().default('unverified'),  // unverified | verified | failed | needs_review
  dlValidUntil: text("dl_valid_until"),
  dlNameAtRto: text("dl_name_at_rto"),
  dlCheckedAt: timestamp("dl_checked_at"),
  dlCheckMethod: text("dl_check_method"),                       // cashfree | manual
  dlCheckNote: text("dl_check_note"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({ bpIdx: index("travel_fleet_drivers_bp_idx").on(t.businessPartnerId) }));

/** A travel partner's vehicles. RC, insurance and permit are checked before a vehicle can take a trip. */
export const travelFleetVehicles = pgTable("travel_fleet_vehicles", {
  id: serial("id").primaryKey(),
  businessPartnerId: integer("business_partner_id").notNull().references(() => businessPartners.id, { onDelete: 'cascade' }),
  regNo: text("reg_no").notNull(),
  model: text("model").notNull(),                               // "Innova Crysta, white"
  seats: integer("seats").notNull(),                            // passengers, not counting the driver
  rcStatus: text("rc_status").notNull().default('unverified'),  // unverified | verified | failed | needs_review
  rcValidUntil: text("rc_valid_until"),
  insuranceUpto: text("insurance_upto"),
  permitUpto: text("permit_upto"),
  rcOwner: text("rc_owner"),
  rcCheckedAt: timestamp("rc_checked_at"),
  rcCheckMethod: text("rc_check_method"),
  rcCheckNote: text("rc_check_note"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({ bpIdx: index("travel_fleet_vehicles_bp_idx").on(t.businessPartnerId), regIdx: uniqueIndex("travel_fleet_vehicles_bp_reg_idx").on(t.businessPartnerId, t.regNo) }));

/** One supplier price for a trip: our own team or a travel partner. */
export const travelTripQuotes = pgTable("travel_trip_quotes", {
  id: serial("id").primaryKey(),
  tripId: integer("trip_id").notNull().references(() => travelTrips.id, { onDelete: 'cascade' }),
  source: text("source").notNull(),                             // own | partner
  partnerId: integer("partner_id").references(() => travelPartners.id),
  label: text("label").notNull(),                               // name when asked
  covers: text("covers"),
  amount: integer("amount"),                                    // rupees, null while waiting
  status: text("status").notNull().default('asked'),           // asked | quoted | declined
  note: text("note"),
  createdBy: integer("created_by"),
  /** The partner answered in their Hub (rather than staff typing in a phone quote). */
  respondedAt: timestamp("responded_at"),
  respondedByAdminUserId: integer("responded_by_admin_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type TravelTripQuote = typeof travelTripQuotes.$inferSelect;

/**
 * Who is on a booked trip, per day (day null = every day): the driver and
 * vehicle, the stays, guides and activities. From our own experts or a travel
 * partner. A partner's driver needs licence, RC and photo checked, or a reason.
 */
export const travelTripTeam = pgTable("travel_trip_team", {
  id: serial("id").primaryKey(),
  tripId: integer("trip_id").notNull().references(() => travelTrips.id, { onDelete: 'cascade' }),
  day: integer("day"),
  role: text("role").notNull(),                                 // driver | stay | guide | activity
  source: text("source").notNull().default('partner'),         // own | partner
  employeeId: integer("employee_id").references(() => employees.id),
  partnerId: integer("partner_id").references(() => travelPartners.id),
  name: text("name").notNull(),
  phone: text("phone"),
  photoUrl: text("photo_url"),
  vehicle: text("vehicle"),                                     // "Innova Crysta, white"
  plate: text("plate"),                                         // "KA 31 M 4821"
  place: text("place"),                                         // stay address, activity point
  time: text("time"),                                           // pickup 07:30, check-in 18:00
  docs: jsonb("docs").notNull().default({}),                    // { licence, rc, photo } checked by staff
  docOverride: text("doc_override"),                            // why assigned without them
  driverToken: text("driver_token").unique(),                   // the driver's link
  acceptedAt: timestamp("accepted_at"),                         // the driver accepted the trip on the link
  /** A Hub partner's answer to the assignment: offered → accepted | declined. Null for partners without a Hub account. */
  partnerStatus: text("partner_status"),
  partnerRespondedAt: timestamp("partner_responded_at"),
  partnerDeclineReason: text("partner_decline_reason"),
  /** What UniteFix pays the partner for this assignment, in rupees. Posted to their statement when the trip ends. */
  partnerAmount: integer("partner_amount"),
  earningPostedAt: timestamp("earning_posted_at"),
  fleetDriverId: integer("fleet_driver_id"),
  fleetVehicleId: integer("fleet_vehicle_id"),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({ tripIdx: index("travel_trip_team_trip_idx").on(t.tripId) }));
export type TravelTripTeamMember = typeof travelTripTeam.$inferSelect;

/**
 * Safety desk (shared/safety.ts): SOS, help requests and reports about
 * behaviour, on trips and home-service visits.
 */
export const safetyIncidents = pgTable("safety_incidents", {
  id: serial("id").primaryKey(),
  code: text("code").notNull().unique(),                        // "SF-4K7Q2M"
  kind: text("kind").notNull(),                                 // sos | report | help
  severity: text("severity").notNull(),                         // critical | high | medium
  category: text("category"),
  context: text("context").notNull(),                           // trip | service
  tripId: integer("trip_id").references(() => travelTrips.id),
  serviceRequestId: integer("service_request_id").references(() => serviceRequests.id),
  reporterUserId: integer("reporter_user_id").references(() => users.id),
  subject: jsonb("subject"),                                    // IncidentSubject
  description: text("description"),
  lat: doublePrecision("lat"),
  lng: doublePrecision("lng"),
  liveToken: text("live_token").unique(),                       // the shared location page
  liveUntil: timestamp("live_until"),
  status: text("status").notNull().default('open'),            // open | acknowledged | resolved
  escalatedAt: timestamp("escalated_at"),
  acknowledgedAt: timestamp("acknowledged_at"),
  acknowledgedBy: integer("acknowledged_by"),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: integer("resolved_by"),
  action: text("action"),                                       // SAFETY_ACTIONS
  note: text("note"),
  paused: jsonb("paused"),                                      // what was paused, to lift it again
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({
  statusIdx: index("safety_incidents_status_idx").on(t.status),
  tripIdx: index("safety_incidents_trip_idx").on(t.tripId),
}));
export type SafetyIncident = typeof safetyIncidents.$inferSelect;

/** Locations shared after SOS (every 30 s, for 2 hours). */
export const safetyPings = pgTable("safety_pings", {
  id: serial("id").primaryKey(),
  incidentId: integer("incident_id").notNull().references(() => safetyIncidents.id, { onDelete: 'cascade' }),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  accuracy: doublePrecision("accuracy"),
  at: timestamp("at").defaultNow(),
}, (t) => ({ incidentIdx: index("safety_pings_incident_idx").on(t.incidentId) }));

/**
 * Trip tracking (Phase 2): where a trip is, from the traveller's app (Trip
 * mode, while open) or the driver's link. Kept 30 days; longer when the trip
 * has a safety case.
 */
export const travelTripPings = pgTable("travel_trip_pings", {
  id: serial("id").primaryKey(),
  tripId: integer("trip_id").notNull().references(() => travelTrips.id, { onDelete: 'cascade' }),
  source: text("source").notNull(),                             // traveller | driver
  teamMemberId: integer("team_member_id"),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  accuracy: doublePrecision("accuracy"),
  speed: doublePrecision("speed"),                              // m/s from the phone
  at: timestamp("at").defaultNow(),
}, (t) => ({ tripAtIdx: index("travel_trip_pings_trip_at_idx").on(t.tripId, t.at) }));

/** A traveller's rating of one person on the trip (Phase 3). */
export const travelRatings = pgTable("travel_ratings", {
  id: serial("id").primaryKey(),
  tripId: integer("trip_id").notNull().references(() => travelTrips.id, { onDelete: 'cascade' }),
  teamMemberId: integer("team_member_id"),
  role: text("role").notNull(),
  name: text("name").notNull(),
  employeeId: integer("employee_id"),
  partnerId: integer("partner_id"),
  phone: text("phone"),
  stars: integer("stars").notNull(),
  tags: jsonb("tags").notNull().default([]),
  comment: text("comment"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ tripIdx: index("travel_ratings_trip_idx").on(t.tripId), partnerIdx: index("travel_ratings_partner_idx").on(t.partnerId) }));

/** What UniteFix paid a partner (or our expert) for a trip (Phase 3). */
export const travelTripPayouts = pgTable("travel_trip_payouts", {
  id: serial("id").primaryKey(),
  tripId: integer("trip_id").notNull().references(() => travelTrips.id, { onDelete: 'cascade' }),
  partnerId: integer("partner_id").references(() => travelPartners.id),
  teamMemberId: integer("team_member_id"),
  payee: text("payee").notNull(),
  amount: integer("amount").notNull(),                          // rupees
  method: text("method").notNull().default('upi'),             // upi | bank | cash | other
  reference: text("reference"),
  note: text("note"),
  paidOn: text("paid_on"),                                      // YYYY-MM-DD
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ tripIdx: index("travel_trip_payouts_trip_idx").on(t.tripId) }));

// ── India Post (Department of Posts) for store parcels ────────────────────

/**
 * Article-number ranges India Post allocates to the contract (e.g. EK 21433001–21434000).
 * The 13-character number is prefix + 8-digit serial + check digit + "IN"
 * (UPU S10, weighted modulus 11). Numbers are taken in order, atomically.
 */
export const indiaPostBarcodeSeries = pgTable("india_post_barcode_series", {
  id: serial("id").primaryKey(),
  prefix: text("prefix").notNull(),                  // 2 letters, e.g. EK
  firstSerial: integer("first_serial").notNull(),    // 8 digits
  lastSerial: integer("last_serial").notNull(),
  nextSerial: integer("next_serial").notNull(),
  product: text("product").notNull().default('SP'),  // SP (Speed Post) | BP (Business Parcel)
  isActive: boolean("is_active").notNull().default(true),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
});

/** Every tracking event of a store parcel, from the bulk tracking job or the webhook. */
export const storeShipmentEvents = pgTable("store_shipment_events", {
  id: serial("id").primaryKey(),
  sellerOrderId: integer("seller_order_id").notNull().references(() => sellerOrders.id, { onDelete: 'cascade' }),
  carrier: text("carrier").notNull(),
  articleNumber: text("article_number").notNull(),
  code: text("code"),                                // the carrier's event code (ITEM_BOOK, BAG_OPEN …) or its text
  description: text("description").notNull(),
  status: text("status"),                            // what it means for us (see trackingStatus)
  office: text("office"),
  eventAt: timestamp("event_at").notNull(),
  source: text("source").notNull(),                  // tracking | webhook
  raw: jsonb("raw"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ orderIdx: index("store_shipment_events_order_idx").on(t.sellerOrderId, t.eventAt), uniq: uniqueIndex("store_shipment_events_uniq").on(t.sellerOrderId, t.eventAt, t.description) }));

/** India Post's answer for a pincode, kept for a month (state for GST, delivery office, whether it delivers). */
export const indiaPostPincodes = pgTable("india_post_pincodes", {
  pincode: text("pincode").primaryKey(),
  stateName: text("state_name"),
  city: text("city"),
  deliverable: boolean("deliverable").notNull(),
  officeId: text("office_id"),
  offices: jsonb("offices"),
  fetchedAt: timestamp("fetched_at").defaultNow(),
});

// ── Partner earnings: what UniteFix takes from each kind of partner ────────

/**
 * One rate, for one revenue stream, from a date. Rows are never edited: a
 * change is a new row, so the history is the table. The rate in force is the
 * newest row whose effective_from has passed. Scope: all partners (both ids
 * null), one business partner, or one broadband operator (FTTH operators that
 * are not linked to a business partner). kind 'inherit' ends an own rate.
 * Streams: ftth_convenience, ftth_lead, field_service, store_commission,
 * store_collection, venue, portfolio, events (see partner-fees.service.ts).
 */
export const partnerFeeRules = pgTable("partner_fee_rules", {
  id: serial("id").primaryKey(),
  stream: text("stream").notNull(),
  businessPartnerId: integer("business_partner_id").references(() => businessPartners.id),
  ftthOperatorId: integer("ftth_operator_id"),
  kind: text("kind").notNull(),                                     // percent | fixed | inherit
  percent: decimal("percent", { precision: 6, scale: 3 }),
  fixedPaise: integer("fixed_paise"),
  minPaise: integer("min_paise"),
  maxPaise: integer("max_paise"),
  effectiveFrom: timestamp("effective_from").notNull(),
  note: text("note"),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ lookupIdx: index("partner_fee_rules_lookup_idx").on(t.stream, t.businessPartnerId, t.ftthOperatorId, t.effectiveFrom) }));

// ── Paper Pro: breaking news, the paper's own ads, analytics ───────────────

/** A breaking-news alert: a short story pushed to the paper's followers. */
export const newsAlerts = pgTable("news_alerts", {
  id: serial("id").primaryKey(),
  paperId: integer("paper_id").notNull().references(() => newsPapers.id, { onDelete: 'cascade' }),
  headline: text("headline").notNull(),
  body: text("body"),
  imageUrl: text("image_url"),
  editionId: integer("edition_id"),                              // "read today's paper" goes here when set
  status: text("status").notNull().default('live'),              // live | removed
  removedReason: text("removed_reason"),
  recipients: integer("recipients").notNull().default(0),
  opens: integer("opens").notNull().default(0),
  reports: integer("reports").notNull().default(0),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ paperIdx: index("news_alerts_paper_idx").on(t.paperId, t.createdAt) }));
export type NewsAlert = typeof newsAlerts.$inferSelect;

/** A reader's report of an alert (once per reader). */
export const newsAlertReports = pgTable("news_alert_reports", {
  alertId: integer("alert_id").notNull().references(() => newsAlerts.id, { onDelete: 'cascade' }),
  userId: integer("user_id").notNull(),
  reason: text("reason"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ pk: primaryKey({ columns: [t.alertId, t.userId] }) }));

/** An ad the paper sold itself and shows to its readers (one per edition opened). */
export const newsAds = pgTable("news_ads", {
  id: serial("id").primaryKey(),
  paperId: integer("paper_id").notNull().references(() => newsPapers.id, { onDelete: 'cascade' }),
  title: text("title").notNull(),
  advertiser: text("advertiser"),
  imageUrl: text("image_url").notNull(),
  linkUrl: text("link_url"),
  phone: text("phone"),
  whatsapp: text("whatsapp"),
  startsOn: text("starts_on").notNull(),                         // YYYY-MM-DD
  endsOn: text("ends_on").notNull(),
  status: text("status").notNull().default('active'),            // active | paused | removed
  removedReason: text("removed_reason"),
  views: integer("views").notNull().default(0),
  taps: integer("taps").notNull().default(0),
  calls: integer("calls").notNull().default(0),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({ paperIdx: index("news_ads_paper_idx").on(t.paperId, t.status) }));
export type NewsAd = typeof newsAds.$inferSelect;

/** What readers did, for the paper's analytics: link_view | alert_open | ad_view | ad_tap | ad_call. */
export const newsEvents = pgTable("news_events", {
  id: serial("id").primaryKey(),
  paperId: integer("paper_id").notNull(),
  kind: text("kind").notNull(),
  editionId: integer("edition_id"),
  alertId: integer("alert_id"),
  adId: integer("ad_id"),
  userId: integer("user_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({ paperIdx: index("news_events_paper_idx").on(t.paperId, t.kind, t.createdAt) }));

/**
 * Two-person rule for large payouts (SecondApproval). 'first' = one staff
 * member's approval of one payout and amount (used once, by a different
 * staff member who pays); 'paid' = a payout that went out, for the 24-hour
 * total. Times are written by the server.
 */
export const payoutApprovals = pgTable("payout_approvals", {
  id: serial("id").primaryKey(),
  kind: text("kind").notNull(),                 // withdrawal | partner_payout
  refId: integer("ref_id").notNull(),           // withdrawal id, or business partner id
  amountPaise: integer("amount_paise").notNull(),
  stage: text("stage").notNull(),               // first | paid
  adminId: integer("admin_id"),
  usedBy: integer("used_by"),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").notNull(),
}, (t) => ({
  refIdx: index("payout_approvals_ref_idx").on(t.kind, t.refId),
  stageIdx: index("payout_approvals_stage_created_idx").on(t.stage, t.createdAt),
}));
