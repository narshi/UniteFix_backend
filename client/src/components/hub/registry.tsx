/**
 * Partner Hub navigation and routes — one registry.
 *
 * Each entry names the module it belongs to and the permission it needs. The
 * shell shows an entry only when the business has the module and the person
 * has the permission; `pending: true` entries are also open while an
 * application is under review. Later phases add their pages here.
 */

import type { ComponentType } from "react";
import type { HubModule, HubPermission } from "@shared/hub";
import type { HubMe } from "@/lib/hub";

import HubHome from "@/pages/hub/home";
import HubOnboarding from "@/pages/hub/onboarding";
import HubTeam from "@/pages/hub/team";
import HubSettings from "@/pages/hub/settings";
import HubDocuments from "@/pages/hub/documents";
import OperatorPlans from "@/pages/operator/plans";
import OperatorAddons from "@/pages/operator/addons";
import OperatorCoverage from "@/pages/operator/coverage";
import OperatorCustomers from "@/pages/operator/customers";
import OperatorLeads from "@/pages/operator/leads";
import OperatorSettlements from "@/pages/operator/settlements";
import OperatorRecharges from "@/pages/operator/recharges";
import OperatorOverview from "@/pages/operator/overview";
import { HubPartsCatalogue, HubPartsOrders, HubPartsOrderDetail, HubPartsConsignment } from "@/pages/hub/parts";
import HubPurchases from "@/pages/hub/purchases";
import HubMoney from "@/pages/hub/money";
import { HubAlertsPage } from "@/components/hub/AlertBell";
import { HubPayLinksPage } from "@/components/hub/PayLink";
import HubCustomers, { HubCustomerDetail } from "@/pages/hub/customers";
import { HubInvoices, HubInvoiceNew, HubInvoiceDetail, HubQuotations, HubQuotationNew, HubQuotationDetail, HubQuotationRevise } from "@/pages/hub/sales";
import HubGstDesk from "@/pages/hub/gst";
import { HubFieldJobs, HubFieldTechnicians, HubFieldTerritory, HubFieldServices, HubFieldEarnings, HubFieldWarranty, HubFieldSettings } from "@/pages/hub/field";
import { HubEnquiries } from "@/pages/hub/enquiries";
import { HubConsultServices, HubConsultCalendar, HubConsultAppointments, HubConsultRetainers } from "@/pages/hub/consulting";
import { HubEventEnquiries, HubEventQuotations, HubEventBookings, HubEventBookingDetail, HubEventPackages, HubEventVendors, HubEventCalendar } from "@/pages/hub/events";
import { HubEventShowcase } from "@/pages/hub/events-showcase";
import { HubStoreListings, HubStoreOrders, HubStoreReviews } from "@/pages/hub/store";
import { HubTravelTrips, HubTravelFleet } from "@/pages/hub/travel";
import { HubVenuePage, HubVenueSpaces, HubVenueCalendar, HubVenueRequests, HubReviews } from "@/pages/hub/venue";
import { HubPortfolioPage, HubPortfolioAlbums, HubPortfolioAlbum, HubPortfolioDates } from "@/pages/hub/portfolio";
import { HubNewsPaper, HubNewsEditions, HubNewsPlan } from "@/pages/hub/news";
import { HubNewsAnalytics, HubNewsBreaking, HubNewsAds } from "@/pages/hub/news-pro";

export interface HubEntry {
  path: string;
  /** Older URLs that land on the same page (bookmarks from the operator portal). */
  aliases?: string[];
  component: ComponentType<any>;
  module: HubModule;
  /** Shown when the business has any of these modules instead (pages several modules share). */
  anyModule?: HubModule[];
  /** An extra condition on the signed-in business. */
  show?: (me: HubMe) => boolean;
  perm?: HubPermission;
  /** Reachable while the application is under review. */
  pending?: boolean;
  nav?: { group: string; label: string; icon: string };
}

export const HUB_GROUP_ORDER = ["Home", "Venue", "Portfolio", "Newsroom", "Broadband", "Field service", "Consulting", "Events", "Store", "Parts", "Customers", "Sales", "Purchases", "Money", "GST desk", "Business"];

export const HUB_ENTRIES: HubEntry[] = [
  { path: "/partner", aliases: ["/", "/operator"], component: HubHome, module: "home", pending: true, nav: { group: "Home", label: "Overview", icon: "dashboard" } },
  { path: "/partner/alerts", component: HubAlertsPage, module: "home", pending: true },
  { path: "/partner/onboarding", component: HubOnboarding, module: "onboarding", pending: true, nav: { group: "Business", label: "Onboarding & KYC", icon: "verified_user" } },

  // Broadband — the operator portal's pages, moved inside the Hub.
  { path: "/partner/broadband", component: OperatorOverview, module: "broadband", perm: "ops:view", nav: { group: "Broadband", label: "Broadband overview", icon: "router" } },
  { path: "/partner/broadband/plans", aliases: ["/operator/plans"], component: OperatorPlans, module: "broadband", perm: "ops:manage", nav: { group: "Broadband", label: "Plans", icon: "speed" } },
  { path: "/partner/broadband/addons", aliases: ["/operator/addons"], component: OperatorAddons, module: "broadband", perm: "ops:manage", nav: { group: "Broadband", label: "Add-ons", icon: "add_circle" } },
  { path: "/partner/broadband/coverage", aliases: ["/operator/coverage"], component: OperatorCoverage, module: "broadband", perm: "ops:manage", nav: { group: "Broadband", label: "Coverage", icon: "map" } },
  { path: "/partner/broadband/subscribers", aliases: ["/operator/customers"], component: OperatorCustomers, module: "broadband", perm: "ops:view", nav: { group: "Broadband", label: "Subscribers", icon: "people" } },
  { path: "/partner/broadband/leads", aliases: ["/operator/leads"], component: OperatorLeads, module: "broadband", perm: "ops:view", nav: { group: "Broadband", label: "Leads", icon: "person_add" } },
  { path: "/partner/broadband/recharges", component: OperatorRecharges, module: "broadband", perm: "ops:view", nav: { group: "Broadband", label: "Recharge history", icon: "receipt_long" } },
  { path: "/partner/broadband/settlements", aliases: ["/operator/settlements"], component: OperatorSettlements, module: "broadband", perm: "money:view", nav: { group: "Broadband", label: "Recharge settlements", icon: "account_balance" } },

  // Phase 4 — field service in the partner's own territory.
  { path: "/partner/field/jobs", component: HubFieldJobs, module: "field", perm: "ops:view", nav: { group: "Field service", label: "Jobs", icon: "handyman" } },
  { path: "/partner/field/enquiries", component: HubEnquiries, module: "field", perm: "ops:view", nav: { group: "Field service", label: "Enquiries", icon: "forum" } },
  { path: "/partner/field/technicians", component: HubFieldTechnicians, module: "field", perm: "ops:view", nav: { group: "Field service", label: "Technicians", icon: "engineering" } },
  { path: "/partner/field/territory", component: HubFieldTerritory, module: "field", perm: "ops:view", nav: { group: "Field service", label: "Territory", icon: "map" } },
  { path: "/partner/field/services", aliases: ["/partner/field/rates"], component: HubFieldServices, module: "field", perm: "ops:view", nav: { group: "Field service", label: "Services", icon: "sell" } },
  { path: "/partner/field/warranty", component: HubFieldWarranty, module: "field", perm: "ops:view", nav: { group: "Field service", label: "Warranty", icon: "verified" } },
  { path: "/partner/field/settings", component: HubFieldSettings, module: "field", perm: "ops:view", nav: { group: "Field service", label: "Working hours", icon: "schedule" } },
  { path: "/partner/field/earnings", component: HubFieldEarnings, module: "field", perm: "money:view", nav: { group: "Field service", label: "Earnings", icon: "payments" } },

  // Phase 5 — consulting.
  { path: "/partner/consulting/appointments", component: HubConsultAppointments, module: "consulting", perm: "ops:view", nav: { group: "Consulting", label: "Appointments", icon: "event" } },
  { path: "/partner/consulting/calendar", component: HubConsultCalendar, module: "consulting", perm: "ops:view", nav: { group: "Consulting", label: "Calendar", icon: "calendar_month" } },
  { path: "/partner/consulting/services", component: HubConsultServices, module: "consulting", perm: "ops:view", nav: { group: "Consulting", label: "Services", icon: "psychology" } },
  { path: "/partner/consulting/retainers", component: HubConsultRetainers, module: "consulting", perm: "sales:manage", nav: { group: "Consulting", label: "Retainers", icon: "autorenew" } },

  // Phase 6 — events.
  { path: "/partner/events/enquiries", component: HubEventEnquiries, module: "events", perm: "ops:view", nav: { group: "Events", label: "Enquiries", icon: "mark_email_unread" } },
  { path: "/partner/events/quotations", component: HubEventQuotations, module: "events", perm: "sales:manage", nav: { group: "Events", label: "Quotations", icon: "request_quote" } },
  { path: "/partner/events/bookings", component: HubEventBookings, module: "events", perm: "ops:view", nav: { group: "Events", label: "Bookings", icon: "event_available" } },
  { path: "/partner/events/bookings/:id", component: HubEventBookingDetail, module: "events", perm: "ops:view" },
  { path: "/partner/events/calendar", component: HubEventCalendar, module: "events", perm: "ops:view", nav: { group: "Events", label: "Calendar", icon: "calendar_month" } },
  // Halls and photographers have their own page; the events page is for planners.
  { path: "/partner/events/showcase", component: HubEventShowcase, module: "events", perm: "ops:view", show: me => me.verticals.includes("events") || !(me.modules.includes("venue") || me.modules.includes("portfolio")), nav: { group: "Events", label: "Your page", icon: "photo_library" } },
  { path: "/partner/events/packages", component: HubEventPackages, module: "events", perm: "ops:view", nav: { group: "Events", label: "Packages", icon: "inventory" } },
  { path: "/partner/events/vendors", component: HubEventVendors, module: "events", perm: "ops:view", nav: { group: "Events", label: "Vendors", icon: "storefront" } },

  // Celebrations — halls. Bookings, quotations, add-ons and vendors are the Events pages.
  { path: "/partner/venue/page", component: HubVenuePage, module: "venue", perm: "ops:view", nav: { group: "Venue", label: "Hall page & policies", icon: "storefront" } },
  { path: "/partner/venue/spaces", component: HubVenueSpaces, module: "venue", perm: "ops:view", nav: { group: "Venue", label: "Spaces & rates", icon: "meeting_room" } },
  { path: "/partner/venue/calendar", component: HubVenueCalendar, module: "venue", perm: "ops:view", nav: { group: "Venue", label: "Calendar", icon: "calendar_month" } },
  { path: "/partner/venue/requests", component: HubVenueRequests, module: "venue", perm: "ops:view", nav: { group: "Venue", label: "Requests", icon: "mark_email_unread" } },
  // Celebrations — photographers.
  { path: "/partner/portfolio", component: HubPortfolioPage, module: "portfolio", perm: "ops:view", nav: { group: "Portfolio", label: "Portfolio page", icon: "photo_camera" } },
  { path: "/partner/portfolio/albums", component: HubPortfolioAlbums, module: "portfolio", perm: "ops:view", nav: { group: "Portfolio", label: "Albums", icon: "photo_library" } },
  { path: "/partner/portfolio/albums/:id", component: HubPortfolioAlbum, module: "portfolio", perm: "ops:view" },
  { path: "/partner/portfolio/dates", component: HubPortfolioDates, module: "portfolio", perm: "ops:view", nav: { group: "Portfolio", label: "Dates", icon: "event_available" } },
  // Newspapers.
  { path: "/partner/news", component: HubNewsPaper, module: "newsroom", perm: "ops:view", nav: { group: "Newsroom", label: "Your paper", icon: "newspaper" } },
  { path: "/partner/news/editions", component: HubNewsEditions, module: "newsroom", perm: "ops:view", nav: { group: "Newsroom", label: "Editions", icon: "upload_file" } },
  { path: "/partner/news/breaking", component: HubNewsBreaking, module: "newsroom", perm: "ops:view", nav: { group: "Newsroom", label: "Breaking news", icon: "campaign" } },
  { path: "/partner/news/ads", component: HubNewsAds, module: "newsroom", perm: "ops:view", nav: { group: "Newsroom", label: "Ads", icon: "ad_units" } },
  { path: "/partner/news/analytics", component: HubNewsAnalytics, module: "newsroom", perm: "ops:view", nav: { group: "Newsroom", label: "Analytics", icon: "insights" } },
  { path: "/partner/news/plan", component: HubNewsPlan, module: "newsroom", perm: "money:view", nav: { group: "Newsroom", label: "Paper Pro", icon: "workspace_premium" } },
  { path: "/partner/reviews", component: HubReviews, module: "venue", anyModule: ["venue", "portfolio", "events"], perm: "ops:view", nav: { group: "Customers", label: "Reviews", icon: "reviews" } },

  // Travel partners: trips UniteFix assigns, prices it asks for, and the checked fleet.
  { path: "/partner/travel", component: HubTravelTrips, module: "travel", perm: "ops:view", nav: { group: "Travel", label: "Trips", icon: "directions_car" } },
  { path: "/partner/travel/fleet", component: HubTravelFleet, module: "travel", perm: "ops:view", nav: { group: "Travel", label: "Fleet & services", icon: "badge" } },

  // Phase 7 — selling products in the UniteFix store.
  { path: "/partner/store/listings", component: HubStoreListings, module: "marketplace", perm: "ops:view", nav: { group: "Store", label: "Listings", icon: "storefront" } },
  { path: "/partner/store/orders", component: HubStoreOrders, module: "marketplace", perm: "ops:view", nav: { group: "Store", label: "Orders", icon: "local_shipping" } },
  { path: "/partner/store/reviews", component: HubStoreReviews, module: "marketplace", perm: "ops:view", nav: { group: "Store", label: "Reviews", icon: "reviews" } },

  // Phase 2 — parts from UniteFix, purchases and money.
  { path: "/partner/parts", component: HubPartsCatalogue, module: "parts", perm: "purchases:manage", nav: { group: "Parts", label: "Order parts", icon: "inventory_2" } },
  { path: "/partner/parts/orders", component: HubPartsOrders, module: "parts", perm: "purchases:manage", nav: { group: "Parts", label: "Parts orders", icon: "local_shipping" } },
  { path: "/partner/parts/consignment", component: HubPartsConsignment, module: "parts", perm: "sales:manage", nav: { group: "Parts", label: "Consignment stock", icon: "warehouse" } },
  { path: "/partner/parts/orders/:id", component: HubPartsOrderDetail, module: "parts", perm: "purchases:manage" },
  { path: "/partner/purchases", component: HubPurchases, module: "purchases", perm: "purchases:manage", nav: { group: "Purchases", label: "Purchases & ITC", icon: "receipt_long" } },
  { path: "/partner/money", component: HubMoney, module: "money", perm: "money:view", nav: { group: "Money", label: "Statement & settlements", icon: "account_balance_wallet" } },

  // Phase 3 — the business's own customers, sales and GST.
  { path: "/partner/customers", component: HubCustomers, module: "customers", perm: "customers:manage", nav: { group: "Customers", label: "Customers", icon: "people_alt" } },
  { path: "/partner/customers/:id", component: HubCustomerDetail, module: "customers", perm: "customers:manage" },
  { path: "/partner/sales/invoices", component: HubInvoices, module: "sales", perm: "sales:manage", nav: { group: "Sales", label: "Invoices", icon: "receipt" } },
  { path: "/partner/sales/invoices/new", component: HubInvoiceNew, module: "sales", perm: "sales:manage" },
  { path: "/partner/sales/invoices/:id", component: HubInvoiceDetail, module: "sales", perm: "sales:manage" },
  { path: "/partner/sales/quotations", component: HubQuotations, module: "sales", perm: "sales:manage", nav: { group: "Sales", label: "Quotations", icon: "request_quote" } },
  { path: "/partner/sales/payments", component: HubPayLinksPage, module: "sales", perm: "sales:manage", nav: { group: "Sales", label: "Online payments", icon: "link" } },
  { path: "/partner/sales/quotations/new", component: HubQuotationNew, module: "sales", perm: "sales:manage" },
  { path: "/partner/sales/quotations/:id/edit", component: HubQuotationRevise, module: "sales", perm: "sales:manage" },
  { path: "/partner/sales/quotations/:id", component: HubQuotationDetail, module: "sales", perm: "sales:manage" },
  { path: "/partner/gst", component: HubGstDesk, module: "gst", perm: "gst:manage", nav: { group: "GST desk", label: "Returns & registers", icon: "gavel" } },

  { path: "/partner/team", component: HubTeam, module: "team", nav: { group: "Business", label: "Team", icon: "group" } },
  { path: "/partner/documents", component: HubDocuments, module: "docs", pending: true, nav: { group: "Business", label: "Documents", icon: "folder" } },
  { path: "/partner/settings", component: HubSettings, module: "home", pending: true, nav: { group: "Business", label: "Business profile", icon: "store" } },
];
