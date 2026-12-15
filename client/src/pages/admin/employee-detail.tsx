/**
 * One employee, whole. Jobs, wallet, payouts and ratings in a single place.
 *
 * These lived in three screens before — the Employees list, a transactions
 * modal, and the Withdrawals page — with no way to answer "what has this person
 * actually done, and what are we holding for them?" without cross-referencing by
 * hand. Working out why one expert's payout hadn't arrived meant three tabs and
 * a database query.
 *
 * Money is gated separately from the rest: reaching the page needs
 * employees:view, but Wallet and Payouts additionally need payments:view /
 * withdrawals:view. When a section is withheld the page says so, because an
 * empty table that means "you may not see this" and one that means "there is
 * nothing here" are otherwise indistinguishable.
 */

import { useState } from "react";
import { useRoute, Link } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { apiRequest, apiErrorMessage } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ArrowLeft, Star, Lock, Wallet, Briefcase, Banknote, UserPlus, Building2, ShieldCheck, Smartphone, IdCard } from "lucide-react";
import { format, formatDistanceToNow } from "date-fns";

interface Detail {
  employee: {
    id: number; fullName: string | null; partnerId: string | null;
    username: string | null; phone: string | null; email: string | null;
    address: string | null; pinCode: string | null;
    documentVerificationStatus: string; isActive: boolean | null; isOnline: boolean | null;
    services: string[] | null; upiId: string | null;
    upiVerifiedAt: string | null; upiVerifiedName: string | null;
    hasPayoutDestination: boolean; payoutAutomationReady: boolean;
    totalServicesCompleted: number | null; createdAt: string;
  };
  stats: {
    jobsTotal: number; jobsCompleted: number;
    ratingCount: number; averageRating: number | null;
    balanceAvailable: string; balanceHold: string; totalEarned: string;
    nextReleaseDate: string | null; nextReleaseAmount: string | null;
  };
  jobs: Array<{
    id: number; serviceId: string | null; serviceType: string | null; status: string;
    totalAmount: string | null; bookingFee: string | null; createdAt: string;
    customerName: string | null; customerPhone: string | null; rating: number | null;
  }>;
  ratings: Array<{
    id: number; rating: number; review: string | null; createdAt: string;
    serviceId: string | null; serviceType: string | null; customerName: string | null;
  }>;
  wallet: Array<{
    id: number; transactionType: string; amount: string; description: string | null;
    balanceAvailableAfter: string | null; isReleased: boolean | null;
    releaseDate: string | null; createdAt: string;
  }> | null;
  withdrawals: Array<{
    id: number; amount: string; method: string; status: string;
    failureReason: string | null; createdAt: string;
  }> | null;
  visibility: { wallet: boolean; withdrawals: boolean };
  profile?: Profile;
  activity?: ActivityItem[];
}

interface Profile {
  joined: { via: string; label: string; at: string | null; by: string | null; method: string | null; inferred: boolean };
  expertSince: string | null; loginSince: string | null; deletedAt: string | null;
  partner: null | {
    id: number; partnerCode?: string | null; displayName?: string | null; legalName?: string | null;
    contactName?: string | null; contactPhone?: string | null; district?: string | null; status?: string | null;
    isOwner: boolean; how: "joining_code" | "owner" | "added"; since: string | null;
    commission: { type: string; value: string | number } | null;
  };
  verification: {
    status: string; at: string | null; by: string | null; remarks: string | null; recorded: boolean;
    documents: { aadhaar: boolean; pan: boolean; photo: boolean }; aadhaar: string | null; pan: string | null;
  };
  personal: {
    dateOfBirth: string | null; gender: string | null; experienceYears: number | null; qualifications: string | null;
    emergencyContact: unknown; skills: unknown; partnerType: string | null; businessName: string | null;
  };
  account: {
    expertActive: boolean; loginActive: boolean | null; online: boolean; phoneVerified: boolean | null; truecaller: boolean;
    lastSeenAt: string | null; lastLocationAt: string | null; signIns: number;
    devices: Array<{ platform: string | null; appVersion: string | null; place: string | null; signedInAt: string | null; lastSeenAt: string | null }>;
  };
  parts: null | { access: string; grantedAt: string | null; grantedBy: string | null; depositWaived: boolean; depositWaivedReason: string | null };
  work: { total: number; completed: number; cancelled: number; open: number; firstJobAt: string | null; lastJobAt: string | null; lastCompletedAt: string | null };
}
interface ActivityItem { at: string; kind: string; title: string; detail?: string | null; by?: string | null }

type Tab = "activity" | "jobs" | "wallet" | "withdrawals" | "ratings";

export default function EmployeeDetailPage() {
  const [, params] = useRoute("/partners/:id");
  const id = Number(params?.id);
  const [tab, setTab] = useState<Tab>("activity");

  const { data, isLoading, isError } = useQuery<{ data: Detail }>({
    queryKey: [`/api/admin/servicemen/${id}/detail`],
    enabled: Number.isInteger(id),
  });

  if (isLoading) return <div className="p-8 text-[hsl(215,20%,65%)]">Loading…</div>;
  if (isError || !data) return <div className="p-8 text-[hsl(215,20%,65%)]">Could not load this employee.</div>;

  const { employee: e, stats, jobs, ratings, wallet, withdrawals, visibility, profile, activity } = data.data;

  const tabs: Array<{ key: Tab; label: string; count: number | null }> = [
    { key: "activity", label: "Activity", count: activity?.length ?? null },
    { key: "jobs", label: "Jobs", count: jobs.length },
    { key: "wallet", label: "Wallet", count: wallet?.length ?? null },
    { key: "withdrawals", label: "Payouts", count: withdrawals?.length ?? null },
    { key: "ratings", label: "Ratings", count: ratings.length },
  ];

  return (
    <div className="p-6 lg:p-8 space-y-6">
      <Link href="/partners">
        <a className="inline-flex items-center gap-1.5 text-sm text-[hsl(215,20%,65%)] hover:text-white">
          <ArrowLeft className="w-4 h-4" /> All employees
        </a>
      </Link>

      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold text-white tracking-tight">
              {e.fullName || e.username || `Employee #${e.id}`}
            </h1>
            <Badge
              className={
                e.documentVerificationStatus === "verified"
                  ? "bg-[hsla(160,84%,39%,0.15)] text-[hsl(160,84%,65%)] border-[hsla(160,84%,39%,0.3)]"
                  : e.documentVerificationStatus === "suspended"
                    ? "bg-[hsla(347,77%,50%,0.15)] text-[hsl(347,77%,65%)] border-[hsla(347,77%,50%,0.3)]"
                    : "bg-[hsla(38,92%,50%,0.15)] text-[hsl(38,92%,65%)] border-[hsla(38,92%,50%,0.3)]"
              }
            >
              {e.documentVerificationStatus}
            </Badge>
            {e.isOnline && (
              <Badge className="bg-[hsla(160,84%,39%,0.15)] text-[hsl(160,84%,65%)] border-[hsla(160,84%,39%,0.3)]">
                online
              </Badge>
            )}
          </div>
          <p className="text-sm text-[hsl(215,20%,65%)] mt-1">
            {e.partnerId ? `${e.partnerId} · ` : ""}{e.phone ?? "—"}
            {e.email ? ` · ${e.email}` : ""}
            {e.pinCode ? ` · PIN ${e.pinCode}` : ""}
          </p>
          {e.services?.length ? (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {e.services.map(s => (
                <Badge key={s} variant="outline" className="text-[10px] bg-[rgba(255,255,255,0.05)] border-[rgba(255,255,255,0.1)] text-[hsl(215,20%,75%)]">
                  {s}
                </Badge>
              ))}
            </div>
          ) : null}
        </div>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat icon={<Briefcase className="w-4 h-4" />} label="Jobs completed"
          value={`${stats.jobsCompleted} / ${stats.jobsTotal}`} />
        <Stat icon={<Star className="w-4 h-4" />} label="Rating"
          value={stats.averageRating !== null ? `${stats.averageRating} ★` : "Not rated yet"}
          sub={stats.ratingCount ? `${stats.ratingCount} review${stats.ratingCount === 1 ? "" : "s"}` : undefined}
          tone={stats.averageRating !== null && stats.averageRating < 3 ? "warn" : undefined} />
        <Stat icon={<Wallet className="w-4 h-4" />} label="Available to withdraw"
          value={`₹${stats.balanceAvailable}`} tone="good" />
        <Stat icon={<Banknote className="w-4 h-4" />} label="On hold"
          value={`₹${stats.balanceHold}`}
          // The same answer the expert app now gives them, so support and the
          // expert are never reading two different stories.
          sub={stats.nextReleaseDate
            ? `₹${stats.nextReleaseAmount} frees ${format(new Date(stats.nextReleaseDate), "d MMM")}`
            : undefined}
          tone={parseFloat(stats.balanceHold) > 0 ? "warn" : undefined} />
      </div>

      {profile && <About p={profile} />}

      {/* Payout readiness, because "why hasn't this person been paid" usually
          ends here rather than in the wallet. */}
      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base">Payout details</CardTitle></CardHeader>
        <CardContent className="text-sm space-y-1">
          <p className="text-white font-mono">{e.upiId || "No UPI ID saved"}</p>
          {!e.hasPayoutDestination ? (
            <p className="text-[hsl(38,92%,65%)]">
              No payout destination — they cannot request a payout at all.
            </p>
          ) : e.upiVerifiedAt ? (
            <p className="text-[hsl(160,84%,65%)]">
              Verified{e.upiVerifiedName ? ` — registered to ${e.upiVerifiedName}` : ""}
            </p>
          ) : (
            <p className="text-[hsl(38,92%,65%)]">
              Not verified — nobody has confirmed this UPI ID exists.
            </p>
          )}
          {e.upiId && <UpiVerifyButton employeeId={e.id} verified={!!e.upiVerifiedAt} />}
          {e.hasPayoutDestination && !e.payoutAutomationReady && (
            <p className="text-[hsl(215,20%,60%)]">
              Not registered with Cashfree yet — UniteFix registers them on their first approved payout.
            </p>
          )}
        </CardContent>
      </Card>

      <div className="flex flex-wrap gap-2">
        {tabs.map(t => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`px-4 py-2 rounded-lg text-sm transition-colors ${
              tab === t.key
                ? "bg-[hsla(217,91%,60%,0.15)] text-[hsl(217,91%,70%)] border border-[hsla(217,91%,60%,0.3)]"
                : "text-[hsl(215,20%,65%)] border border-[rgba(255,255,255,0.08)] hover:bg-[rgba(255,255,255,0.04)]"
            }`}
          >
            {t.label}{t.count !== null ? ` (${t.count})` : ""}
          </button>
        ))}
      </div>

      <Card>
        <CardContent className="pt-6">
          {tab === "activity" && <Activity items={activity ?? []} />}

          {tab === "jobs" && (
            jobs.length === 0 ? <Empty>No jobs assigned yet.</Empty> : (
              <ul className="divide-y divide-[rgba(255,255,255,0.05)]">
                {jobs.map(j => (
                  <li key={j.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                    <div className="min-w-0">
                      <p className="text-white">
                        {j.serviceId ?? `#${j.id}`}
                        <span className="text-[hsl(215,20%,60%)]"> · {j.serviceType ?? "Service"}</span>
                      </p>
                      <p className="text-xs text-[hsl(215,20%,55%)]">
                        {j.customerName ?? "—"} · {format(new Date(j.createdAt), "d MMM yyyy")}
                        {j.rating ? ` · ${j.rating}★` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-xs text-[hsl(215,20%,60%)]">{j.status}</span>
                      <span className="font-mono text-white">
                        ₹{j.totalAmount ?? j.bookingFee ?? "0"}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )
          )}

          {tab === "wallet" && (
            !visibility.wallet ? <Restricted need="Payments" /> :
              !wallet?.length ? <Empty>No wallet movements yet.</Empty> : (
                <ul className="divide-y divide-[rgba(255,255,255,0.05)]">
                  {wallet.map(w => {
                    // hold_credit is money earned but NOT yet withdrawable. Showing
                    // it as a plain credit is what let an expert believe he could
                    // withdraw it.
                    const held = w.transactionType === "hold_credit" && !w.isReleased;
                    return (
                      <li key={w.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                        <div className="min-w-0">
                          <p className="text-white">
                            {w.description || w.transactionType}
                            {held && (
                              <span className="ml-2 text-xs text-[hsl(38,92%,65%)]">
                                on hold{w.releaseDate ? ` till ${format(new Date(w.releaseDate), "d MMM")}` : ""}
                              </span>
                            )}
                          </p>
                          <p className="text-xs text-[hsl(215,20%,55%)]">
                            {w.transactionType} · {format(new Date(w.createdAt), "d MMM yyyy, HH:mm")}
                          </p>
                        </div>
                        <span className="font-mono text-white shrink-0">₹{w.amount}</span>
                      </li>
                    );
                  })}
                </ul>
              )
          )}

          {tab === "withdrawals" && (
            !visibility.withdrawals ? <Restricted need="Withdrawals" /> :
              !withdrawals?.length ? <Empty>No payout requests yet.</Empty> : (
                <ul className="divide-y divide-[rgba(255,255,255,0.05)]">
                  {withdrawals.map(w => (
                    <li key={w.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                      <div className="min-w-0">
                        <p className="text-white">₹{w.amount} via {w.method}</p>
                        <p className="text-xs text-[hsl(215,20%,55%)]">
                          {format(new Date(w.createdAt), "d MMM yyyy, HH:mm")}
                          {w.failureReason ? ` · ${w.failureReason}` : ""}
                        </p>
                      </div>
                      <Badge
                        className={
                          w.status === "completed"
                            ? "bg-[hsla(160,84%,39%,0.15)] text-[hsl(160,84%,65%)] border-[hsla(160,84%,39%,0.3)]"
                            : w.status === "failed" || w.status === "rejected"
                              ? "bg-[hsla(347,77%,50%,0.15)] text-[hsl(347,77%,65%)] border-[hsla(347,77%,50%,0.3)]"
                              : "bg-[hsla(38,92%,50%,0.15)] text-[hsl(38,92%,65%)] border-[hsla(38,92%,50%,0.3)]"
                        }
                      >
                        {w.status}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )
          )}

          {tab === "ratings" && (
            ratings.length === 0 ? <Empty>No customer ratings yet.</Empty> : (
              <ul className="divide-y divide-[rgba(255,255,255,0.05)]">
                {ratings.map(r => (
                  <li key={r.id} className="py-3 text-sm">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-white">
                        {"★".repeat(r.rating)}<span className="text-[hsl(215,20%,35%)]">{"★".repeat(5 - r.rating)}</span>
                      </span>
                      <span className="text-xs text-[hsl(215,20%,55%)]">
                        {format(new Date(r.createdAt), "d MMM yyyy")}
                      </span>
                    </div>
                    {r.review && <p className="text-[hsl(210,20%,85%)] mt-1">"{r.review}"</p>}
                    <p className="text-xs text-[hsl(215,20%,50%)] mt-1">
                      {r.customerName ?? "Customer"} · {r.serviceId ?? ""} {r.serviceType ?? ""}
                    </p>
                  </li>
                ))}
              </ul>
            )
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Stat({ icon, label, value, sub, tone }: {
  icon: React.ReactNode; label: string; value: string; sub?: string;
  tone?: "good" | "warn";
}) {
  const color = tone === "good" ? "text-[hsl(160,84%,60%)]"
    : tone === "warn" ? "text-[hsl(38,92%,60%)]" : "text-white";
  return (
    <div className="glass-card border border-[rgba(255,255,255,0.08)] rounded-xl p-4">
      <div className="flex items-center gap-1.5 text-[hsl(215,20%,55%)]">
        {icon}
        <p className="text-xs uppercase tracking-wider">{label}</p>
      </div>
      <p className={`text-xl font-bold mt-1 ${color}`}>{value}</p>
      {sub && <p className="text-xs text-[hsl(215,20%,55%)] mt-0.5">{sub}</p>}
    </div>
  );
}

const when = (d: string | null | undefined) => (d ? format(new Date(d), "d MMM yyyy, HH:mm") : "—");
const day = (d: string | null | undefined) => (d ? format(new Date(d), "d MMM yyyy") : "—");
const ago = (d: string | null | undefined) => (d ? formatDistanceToNow(new Date(d), { addSuffix: true }) : null);
const text = (v: unknown): string | null => {
  if (v === null || v === undefined || v === "") return null;
  if (Array.isArray(v)) return v.length ? v.map(x => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(", ") : null;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const parts = [o.name, o.relation ?? o.relationship, o.phone].filter(Boolean).map(String);
    return parts.length ? parts.join(" · ") : JSON.stringify(v);
  }
  return String(v);
};

/** Label and value, one line each; a value of null shows as "—". */
function Field({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div className="flex justify-between gap-3 py-1 text-sm" data-testid={testId}>
      <span className="text-[hsl(215,20%,55%)] shrink-0">{label}</span>
      <span className="text-right text-[hsl(210,20%,88%)] min-w-0 break-words">{children ?? "—"}</span>
    </div>
  );
}

function Panel({ icon, title, children, testId }: { icon: React.ReactNode; title: string; children: React.ReactNode; testId?: string }) {
  return (
    <Card data-testid={testId}>
      <CardHeader className="pb-2">
        <CardTitle className="text-base flex items-center gap-2">{icon}{title}</CardTitle>
      </CardHeader>
      <CardContent className="pt-0">{children}</CardContent>
    </Card>
  );
}

const yes = (b: boolean | null | undefined, y = "Yes", n = "No") => (b === null || b === undefined ? "—" : b ? y : n);

/** Who this expert is and how they got here. */
function About({ p }: { p: Profile }) {
  const v = p.verification;
  const a = p.account;
  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" data-testid="employee-about">
      <Panel icon={<UserPlus className="w-4 h-4 text-[hsl(217,91%,65%)]" />} title="How they joined" testId="about-joined">
        <p className="text-sm text-white">{p.joined.label}</p>
        {p.joined.method && <p className="text-xs text-[hsl(215,20%,60%)]">{p.joined.method}</p>}
        {p.joined.inferred && (
          <p className="text-xs text-[hsl(38,92%,65%)] mt-1">Worked out from the record: joining was not recorded before 15 Dec 2026.</p>
        )}
        <div className="mt-2">
          <Field label="Joined">{p.expertSince ? `${day(p.expertSince)} (${ago(p.expertSince)})` : "—"}</Field>
          {p.joined.by && <Field label="Added by">{p.joined.by}</Field>}
          {p.loginSince && p.loginSince !== p.expertSince && <Field label="Login created">{when(p.loginSince)}</Field>}
          {p.deletedAt && <Field label="Account deleted"><span className="text-[hsl(347,77%,65%)]">{when(p.deletedAt)}</span></Field>}
        </div>
      </Panel>

      <Panel icon={<Building2 className="w-4 h-4 text-[hsl(217,91%,65%)]" />} title="Partner" testId="about-partner">
        {!p.partner ? (
          <p className="text-sm text-[hsl(215,20%,60%)]">Independent: not part of any partner's team.</p>
        ) : (
          <>
            <p className="text-sm text-white">
              {p.partner.displayName ?? p.partner.legalName ?? `Partner #${p.partner.id}`}
              {p.partner.partnerCode ? <span className="text-[hsl(215,20%,60%)] font-mono"> · {p.partner.partnerCode}</span> : null}
            </p>
            <div className="mt-2">
              <Field label="Role">{p.partner.isOwner ? "Owner (works jobs too)" : "Technician"}</Field>
              <Field label="How">{p.partner.how === "joining_code" ? "Joined with a joining code" : p.partner.how === "owner" ? "Owner added themselves" : "Added by the partner"}</Field>
              <Field label="Since">{day(p.partner.since)}</Field>
              {p.partner.commission && <Field label="Partner's commission">{p.partner.commission.type === "percent" ? `${Number(p.partner.commission.value)}%` : `₹${Number(p.partner.commission.value).toLocaleString("en-IN")}`} per job</Field>}
              <Field label="Partner contact">{[p.partner.contactName, p.partner.contactPhone].filter(Boolean).join(" · ") || null}</Field>
              {p.partner.district && <Field label="District">{p.partner.district}</Field>}
              {p.partner.status && <Field label="Partner status">{p.partner.status}</Field>}
            </div>
          </>
        )}
      </Panel>

      <Panel icon={<ShieldCheck className="w-4 h-4 text-[hsl(217,91%,65%)]" />} title="Verification" testId="about-verification">
        <Field label="Status">{v.status}</Field>
        <Field label="Decided">{v.at ? when(v.at) : null}</Field>
        <Field label="By" testId="about-verified-by">{v.by}</Field>
        {!v.recorded && v.status !== "pending" && (
          <p className="text-xs text-[hsl(38,92%,65%)] py-1">Who decided was not recorded: before 15 Dec 2026 only the verification page saved it.</p>
        )}
        {v.remarks && <Field label="Remarks">"{v.remarks}"</Field>}
        <Field label="Aadhaar">{v.aadhaar ?? null}{v.documents.aadhaar ? " · document uploaded" : " · no document"}</Field>
        <Field label="PAN">{v.pan ?? null}{v.documents.pan ? " · document uploaded" : " · no document"}</Field>
        <Field label="Photo">{v.documents.photo ? "Uploaded" : "None"}</Field>
      </Panel>

      <Panel icon={<Smartphone className="w-4 h-4 text-[hsl(217,91%,65%)]" />} title="Sign-ins and devices" testId="about-account">
        <Field label="Expert profile">{yes(a.expertActive, "Active", "Inactive")}{a.online ? " · online now" : ""}</Field>
        <Field label="Login">{yes(a.loginActive, "Active", "Blocked")}</Field>
        <Field label="Phone">{yes(a.phoneVerified, "Verified", "Not verified")}{a.truecaller ? " · Truecaller" : ""}</Field>
        <Field label="Last seen">{a.lastSeenAt ? `${when(a.lastSeenAt)} (${ago(a.lastSeenAt)})` : "Never signed in"}</Field>
        <Field label="Last location">{a.lastLocationAt ? `${when(a.lastLocationAt)}` : null}</Field>
        <Field label="Sign-ins">{a.signIns}</Field>
        {a.devices.length > 0 && (
          <ul className="mt-2 space-y-1">
            {a.devices.map((d, i) => (
              <li key={i} className="text-xs text-[hsl(215,20%,70%)] bg-[rgba(255,255,255,0.03)] rounded px-2 py-1">
                {[d.platform, d.appVersion ? `app ${d.appVersion}` : null, d.place].filter(Boolean).join(" · ") || "Device"}
                <span className="text-[hsl(215,20%,50%)]"> · since {day(d.signedInAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel icon={<Briefcase className="w-4 h-4 text-[hsl(217,91%,65%)]" />} title="Work" testId="about-work">
        <Field label="Jobs">{p.work.total} total · {p.work.completed} done · {p.work.open} open · {p.work.cancelled} cancelled</Field>
        <Field label="First job">{day(p.work.firstJobAt)}</Field>
        <Field label="Latest job">{p.work.lastJobAt ? `${day(p.work.lastJobAt)} (${ago(p.work.lastJobAt)})` : null}</Field>
        <Field label="Last completed">{day(p.work.lastCompletedAt)}</Field>
        {p.parts && (
          <Field label="Parts access">
            {p.parts.access}{p.parts.grantedBy ? ` · by ${p.parts.grantedBy}` : ""}{p.parts.grantedAt ? ` · ${day(p.parts.grantedAt)}` : ""}
            {p.parts.depositWaived ? ` · deposit waived${p.parts.depositWaivedReason ? ` (${p.parts.depositWaivedReason})` : ""}` : ""}
          </Field>
        )}
      </Panel>

      <Panel icon={<IdCard className="w-4 h-4 text-[hsl(217,91%,65%)]" />} title="Personal" testId="about-personal">
        <Field label="Type">{p.personal.partnerType}{p.personal.businessName ? ` · ${p.personal.businessName}` : ""}</Field>
        <Field label="Date of birth">{p.personal.dateOfBirth ? day(p.personal.dateOfBirth) : null}</Field>
        <Field label="Gender">{p.personal.gender}</Field>
        <Field label="Experience">{p.personal.experienceYears != null ? `${p.personal.experienceYears} years` : null}</Field>
        <Field label="Qualifications">{text(p.personal.qualifications)}</Field>
        <Field label="Skills">{text(p.personal.skills)}</Field>
        <Field label="Emergency contact">{text(p.personal.emergencyContact)}</Field>
      </Panel>
    </div>
  );
}

const KIND_STYLE: Record<string, string> = {
  account: "bg-[hsl(217,91%,60%)]", verification: "bg-[hsl(160,84%,45%)]", partner: "bg-[hsl(270,70%,65%)]",
  job: "bg-[hsl(200,80%,55%)]", payout: "bg-[hsl(38,92%,55%)]", payout_details: "bg-[hsl(38,92%,55%)]",
  rating: "bg-[hsl(50,90%,55%)]", sign_in: "bg-[hsl(215,20%,45%)]", admin: "bg-[hsl(347,77%,60%)]",
};
const KIND_LABEL: Record<string, string> = {
  all: "All", account: "Account", verification: "Verification", partner: "Partner", job: "Jobs",
  payout: "Payouts", payout_details: "Bank / UPI", rating: "Ratings", sign_in: "Sign-ins", admin: "Staff actions",
};

/** Everything that happened on the account, newest first, filterable by kind. */
function Activity({ items }: { items: ActivityItem[] }) {
  const [kind, setKind] = useState("all");
  if (!items.length) return <Empty>No activity recorded yet.</Empty>;
  const kinds = ["all", ...Array.from(new Set(items.map(i => i.kind)))];
  const shown = kind === "all" ? items : items.filter(i => i.kind === kind);
  return (
    <div data-testid="employee-activity">
      <div className="flex flex-wrap gap-1.5 mb-4">
        {kinds.map(k => (
          <button key={k} onClick={() => setKind(k)}
            className={`px-2.5 py-1 rounded-full text-xs border ${kind === k ? "bg-[hsla(217,91%,60%,0.15)] text-[hsl(217,91%,70%)] border-[hsla(217,91%,60%,0.3)]" : "text-[hsl(215,20%,65%)] border-[rgba(255,255,255,0.08)] hover:bg-[rgba(255,255,255,0.04)]"}`}>
            {KIND_LABEL[k] ?? k}{k !== "all" ? ` (${items.filter(i => i.kind === k).length})` : ""}
          </button>
        ))}
      </div>
      <ol className="relative border-l border-[rgba(255,255,255,0.08)] ml-2">
        {shown.map((it, i) => (
          <li key={i} className="ml-4 pb-4" data-testid="activity-item">
            <span className={`absolute -left-[5px] mt-1.5 w-2.5 h-2.5 rounded-full ${KIND_STYLE[it.kind] ?? "bg-[hsl(215,20%,45%)]"}`} />
            <p className="text-sm text-white">{it.title}{it.by ? <span className="text-[hsl(215,20%,60%)]"> · by {it.by}</span> : null}</p>
            {it.detail && <p className="text-xs text-[hsl(215,20%,65%)]">{it.detail}</p>}
            <p className="text-xs text-[hsl(215,20%,50%)]">{when(it.at)}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-[hsl(215,20%,55%)] py-4">{children}</p>;
}

/**
 * Withheld, not empty. Left as a blank table this reads like missing data and
 * sends someone hunting for a bug that isn't there.
 */
function Restricted({ need }: { need: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-[hsl(215,20%,60%)] py-4">
      <Lock className="w-4 h-4" />
      <span>Your role can't see this. It needs {need} access.</span>
    </div>
  );
}

/** Check the saved UPI ID with the payment provider now (for ids saved before verification was on). */
function UpiVerifyButton({ employeeId, verified }: { employeeId: number; verified: boolean }) {
  const qc = useQueryClient();
  const [state, setState] = useState<{ busy: boolean; ok?: boolean; text?: string }>({ busy: false });
  const run = async () => {
    setState({ busy: true });
    try {
      const r: any = await apiRequest("POST", `/api/admin/servicemen/${employeeId}/upi/verify`, {});
      setState({ busy: false, ok: r?.data?.status === "valid", text: r?.message });
      qc.invalidateQueries({ queryKey: [`/api/admin/servicemen/${employeeId}/detail`] });
    } catch (err) { setState({ busy: false, ok: false, text: apiErrorMessage(err) }); }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <Button size="sm" variant="outline" onClick={run} disabled={state.busy}>{state.busy ? "Checking…" : verified ? "Check again" : "Verify now"}</Button>
      {state.text && <span className={`text-xs ${state.ok ? "text-[hsl(160,84%,65%)]" : "text-[hsl(38,92%,65%)]"}`}>{state.text}</span>}
    </div>
  );
}
