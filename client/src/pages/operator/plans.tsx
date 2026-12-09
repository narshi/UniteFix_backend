/**
 * Plans — a GRID, not a form list.
 *
 * A real ISP arrives with 15-25 plans (5 speeds × 3-5 durations). Adding those
 * one modal at a time is how a feature gets abandoned during onboarding, so
 * speeds are rows, durations are columns, and each cell is an editable price.
 *
 * A BLANK CELL IS LEGITIMATE. Operators sell sparse matrices — 30 Mbps at 1 and
 * 6 months but not 3 — and the customer app honours that by only offering
 * durations that exist at the chosen speed. Nothing here contains a speed or
 * duration list: rows and columns are derived from the operator's own plans,
 * and both are free-text integer entry, so a new ISP types 40 and 200 without
 * anyone touching code.
 *
 * Prices are entered in RUPEES. Paise conversion happens once, at the API.
 */

import { useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { Sparkles, Check, Trash2 } from "lucide-react";
import PlanAddonsEditor from "@/components/operator/PlanAddonsEditor";
import { approxDays, durationKey, durationLabel, monthsForDays, perMonthPrice, MAX_PLAN_DAYS, type PlanDuration } from "@shared/ftth-duration";

type Dur = { durationMonths: number; durationDays: number | null };
const durOf = (p: PlanDuration): Dur => ({ durationMonths: p.durationMonths, durationDays: p.durationDays ?? null });
const daysDur = (d: number): Dur => ({ durationMonths: monthsForDays(d), durationDays: d });
const monthsDur = (m: number): Dur => ({ durationMonths: m, durationDays: null });
/** What the API takes for a duration: days for a days plan, months otherwise. */
const durBody = (d: Dur) => (d.durationDays ? { durationDays: d.durationDays } : { durationMonths: d.durationMonths });
/** "6", "6m", "6 months" → months; "30d", "30 days" → days. */
function parseDuration(raw: string): Dur | null {
  const m = raw.trim().toLowerCase().match(/^(\d+)\s*(d|days?|m|mo|months?)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!n) return null;
  return m[2]?.startsWith("d") ? daysDur(n) : monthsDur(n);
}

interface PlanRow {
  id: number;
  name: string;
  speedMbps: number;
  durationMonths: number;
  durationDays: number | null;
  price: number;
  discount: number;
  finalPrice: number;
  dataLimitGb: number | null;
  benefits: string[];
  isRecommended?: boolean;
  badgeText?: string | null;
  sortOrder: number;
  isActive: boolean;
}

export default function OperatorPlans() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [editing, setEditing] = useState<{ speed: number; duration: Dur; plan: PlanRow | null } | null>(null);
  const [form, setForm] = useState({
    name: "",
    price: "",
    discount: "",
    dataLimitGb: "",
    benefits: "",
    isRecommended: false,
    badgeText: "",
  });
  const [addSpeedOpen, setAddSpeedOpen] = useState(false);
  const [addDurationOpen, setAddDurationOpen] = useState(false);
  const [draftSpeed, setDraftSpeed] = useState("");
  const [draftDuration, setDraftDuration] = useState("");
  const [draftUnit, setDraftUnit] = useState<"days" | "months">("months");
  const [importOpen, setImportOpen] = useState(false);
  const [csv, setCsv] = useState("");

  // Rows/columns the operator has added but not yet priced. Kept in component
  // state because an empty row has nothing to persist yet.
  const [extraSpeeds, setExtraSpeeds] = useState<number[]>([]);
  const [extraDurations, setExtraDurations] = useState<Dur[]>([]);

  const { data, isLoading } = useQuery<{ data: PlanRow[] }>({ queryKey: ["/api/ftth/admin/plans"] });
  const plans = data?.data ?? [];

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/ftth/admin/plans"] });

  const speeds = useMemo(
    () => Array.from(new Set([...plans.map(p => p.speedMbps), ...extraSpeeds])).sort((a, b) => a - b),
    [plans, extraSpeeds],
  );
  // Columns: one per duration, days and months side by side, shortest first.
  const durations = useMemo(() => {
    const byKey = new Map<string, Dur>();
    for (const d of [...plans.map(durOf), ...extraDurations]) byKey.set(durationKey(d), d);
    return Array.from(byKey.values()).sort((a, b) => approxDays(a) - approxDays(b) || (a.durationDays ? -1 : 1));
  }, [plans, extraDurations]);

  const cell = (speed: number, duration: Dur) =>
    plans.find(p => p.speedMbps === speed && durationKey(p) === durationKey(duration)) ?? null;

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!editing) return;
      const body = {
        name: form.name.trim() || `${editing.speed} Mbps · ${durationLabel(editing.duration)}`,
        speedMbps: editing.speed,
        ...durBody(editing.duration),
        priceRupees: Number(form.price),
        discountRupees: form.discount.trim() ? Number(form.discount) : 0,
        dataLimitGb: form.dataLimitGb.trim() ? Number(form.dataLimitGb) : null,
        benefits: form.benefits.split(",").map(s => s.trim()).filter(Boolean),
        isRecommended: form.isRecommended,
        badgeText: form.badgeText.trim() || null,
      };
      return editing.plan
        ? apiRequest("PATCH", `/api/ftth/admin/plans/${editing.plan.id}`, body)
        : apiRequest("POST", "/api/ftth/admin/plans", body);
    },
    onSuccess: () => {
      refresh();
      setEditing(null);
      toast({ title: "Plan saved" });
    },
    onError: (e: Error) => toast({ title: "Could not save", description: e.message, variant: "destructive" }),
  });

  const toggleMutation = useMutation({
    mutationFn: async (vars: { id: number; isActive: boolean }) =>
      apiRequest("PATCH", `/api/ftth/admin/plans/${vars.id}`, { isActive: vars.isActive }),
    onSuccess: () => refresh(),
    onError: (e: Error) => toast({ title: "Could not update", description: e.message, variant: "destructive" }),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => apiRequest("DELETE", `/api/ftth/admin/plans/${id}`),
    onSuccess: (r: any) => { refresh(); toast({ title: "Plan deleted", description: r?.message }); },
    onError: (e: Error) => toast({ title: "Could not delete", description: e.message, variant: "destructive" }),
  });
  // "Change to days": the same plan (its id, add-ons and history) sold in days
  // from now on. Recharges already paid or in progress keep the duration they
  // were bought with; only new recharges get the days plan.
  const [converting, setConverting] = useState<PlanRow | null>(null);
  const [convertDays, setConvertDays] = useState("");
  const [convertPrice, setConvertPrice] = useState("");
  const renamedFor = (p: PlanRow, days: number) => {
    const label = durationLabel(daysDur(days));
    return /\d+\s*(months?|days?|mo)\b/i.test(p.name) ? p.name.replace(/\d+\s*(months?|days?|mo)\b/i, label) : p.name;
  };
  const openConvert = (p: PlanRow) => {
    setConverting(p);
    setConvertDays(String(Math.min(p.durationMonths * 30, MAX_PLAN_DAYS)));
    setConvertPrice(String(p.price));
  };
  const convertDaysN = Number(convertDays);
  const convertValid = Number.isInteger(convertDaysN) && convertDaysN >= 1 && convertDaysN <= MAX_PLAN_DAYS
    && convertPrice.trim() !== "" && Number(convertPrice) > 0;
  const convertMutation = useMutation({
    mutationFn: async () => {
      if (!converting) return;
      return apiRequest("PATCH", `/api/ftth/admin/plans/${converting.id}`, {
        durationDays: convertDaysN,
        priceRupees: Number(convertPrice),
        name: renamedFor(converting, convertDaysN),
      });
    },
    onSuccess: () => {
      refresh();
      toast({ title: "Changed to days", description: `${converting?.speedMbps} Mbps is now sold for ${convertDaysN} days.` });
      setConverting(null);
    },
    onError: (e: Error) => toast({ title: "Could not change", description: e.message, variant: "destructive" }),
  });

  const confirmDelete = (p: PlanRow) => {
    if (window.confirm(`Delete "${p.name}" (${p.speedMbps} Mbps · ${durationLabel(p, true)})?\n\nIt disappears from the app immediately. Past recharges keep their record. This cannot be undone.`)) {
      deleteMutation.mutate(p.id);
    }
  };

  const importMutation = useMutation({
    mutationFn: async () => {
      // name, speed, months, price, discount, dataLimitGb — the shape most
      // operators already have in a spreadsheet.
      const rows = csv.split("\n").map(l => l.trim()).filter(Boolean);
      const parsed = rows
        .filter(l => !/^name\s*,/i.test(l))
        .map((line, i) => {
          const [name, speed, duration, price, discount, limit] = line.split(",").map(s => s?.trim() ?? "");
          if (!speed || !duration || !price) throw new Error(`Row ${i + 1}: speed, duration and price are required`);
          const dur = parseDuration(duration);
          if (!dur) throw new Error(`Row ${i + 1}: duration "${duration}" — write months as 6, or days as 30d`);
          const annual = approxDays(dur) >= 360;
          return {
            name: name || `${speed} Mbps · ${durationLabel(dur)}`,
            speedMbps: Number(speed),
            ...durBody(dur),
            priceRupees: Number(price),
            discountRupees: discount ? Number(discount) : 0,
            dataLimitGb: limit ? Number(limit) : null,
            isRecommended: annual,
            badgeText: annual ? "Best Value • 1 Year" : null,
          };
        });
      if (!parsed.length) throw new Error("Nothing to import");
      return apiRequest("POST", "/api/ftth/admin/plans/bulk", { plans: parsed });
    },
    onSuccess: (r: any) => {
      refresh();
      setImportOpen(false);
      setCsv("");
      toast({ title: "Import complete", description: r?.message });
    },
    onError: (e: Error) => toast({ title: "Import failed", description: e.message, variant: "destructive" }),
  });

  const openCell = (speed: number, duration: Dur) => {
    const plan = cell(speed, duration);
    setEditing({ speed, duration, plan });
    setForm({
      name: plan?.name ?? "",
      price: plan ? String(plan.price) : "",
      discount: plan && plan.discount > 0 ? String(plan.discount) : "",
      dataLimitGb: plan?.dataLimitGb != null ? String(plan.dataLimitGb) : "",
      benefits: (plan?.benefits ?? []).join(", "),
      isRecommended: plan?.isRecommended ?? (approxDays(duration) >= 360),
      badgeText: plan?.badgeText ?? (approxDays(duration) >= 360 ? "Best Value • Save Big" : ""),
    });
  };

  return (
    <div className="p-6 lg:p-8 space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Plans</h1>
          <p className="text-sm text-[hsl(215,20%,65%)] mt-1">
            Your speeds and prices. A blank cell means you don't sell that combination — customers
            will only be offered what's filled in.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setAddSpeedOpen(true)}>Add speed</Button>
          <Button variant="outline" onClick={() => setAddDurationOpen(true)}>Add duration</Button>
          <Button variant="outline" onClick={() => setImportOpen(true)}>Import CSV</Button>
        </div>
      </header>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Price grid (₹)</CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="text-sm text-[hsl(215,20%,55%)]">Loading…</p>
          ) : speeds.length === 0 || durations.length === 0 ? (
            <div className="text-sm text-[hsl(215,20%,65%)] space-y-3 py-4">
              <p>No plans yet. Start by adding a speed and a duration — for example 40 Mbps and 6 months.</p>
              <div className="flex gap-2">
                <Button onClick={() => setAddSpeedOpen(true)}>Add your first speed</Button>
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[rgba(255,255,255,0.08)]">
                    <th className="p-3 text-left text-xs uppercase tracking-wider text-[hsl(215,20%,55%)]">Speed</th>
                    {durations.map(d => (
                      <th key={durationKey(d)} className="p-3 text-left text-xs uppercase tracking-wider text-[hsl(215,20%,55%)]">
                        {durationLabel(d)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {speeds.map(s => (
                    <tr key={s} className="border-b border-[rgba(255,255,255,0.04)]">
                      <td className="p-3 font-semibold text-white whitespace-nowrap">{s} Mbps</td>
                      {durations.map(d => {
                        const plan = cell(s, d);
                        return (
                          <td key={durationKey(d)} className="p-2">
                            <button
                              onClick={() => openCell(s, d)}
                              className={`w-full text-left px-3 py-2.5 rounded-lg border transition-all ${
                                plan
                                  ? plan.isActive
                                    ? plan.isRecommended
                                      ? "border-emerald-500/50 bg-emerald-500/10 text-white hover:bg-emerald-500/20 shadow-sm"
                                      : "border-[hsla(160,84%,39%,0.3)] bg-[hsla(160,84%,39%,0.08)] text-white hover:bg-[hsla(160,84%,39%,0.15)]"
                                    : "border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.02)] text-[hsl(215,20%,50%)] hover:bg-[rgba(255,255,255,0.05)]"
                                  : "border-dashed border-[rgba(255,255,255,0.12)] text-[hsl(215,20%,40%)] hover:bg-[rgba(255,255,255,0.03)]"
                              }`}
                            >
                              {plan ? (
                                <div className="space-y-1">
                                  <div className="flex items-center justify-between gap-1.5">
                                    <span className="font-semibold text-white">₹{plan.finalPrice}</span>
                                    {plan.isRecommended && (
                                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                                        <Sparkles className="w-2.5 h-2.5" /> Best Value
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5 text-xs text-[hsl(215,20%,60%)]">
                                    {plan.discount > 0 && (
                                      <span className="line-through text-[hsl(215,20%,50%)]">₹{plan.price}</span>
                                    )}
                                    <span className="text-[11px]">₹{perMonthPrice(plan.finalPrice, plan)}/{plan.durationDays ? "30 days" : "mo"}</span>
                                    {!plan.isActive && <span className="ml-auto text-[10px] uppercase text-amber-400">hidden</span>}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-xs text-[hsl(215,20%,40%)]">— not sold —</span>
                              )}
                            </button>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {plans.length > 0 && (
        <Card>
          <CardHeader><CardTitle className="text-base">All plans</CardTitle></CardHeader>
          <CardContent>
            <ul className="space-y-2">
              {plans.map(p => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-lg border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.01)] hover:bg-[rgba(255,255,255,0.02)] transition-colors">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-white font-medium">{p.name}</p>
                      {p.isRecommended && (
                        <Badge className="bg-emerald-500/20 text-emerald-300 border-emerald-500/40 text-[11px] gap-1 py-0 px-2 font-semibold">
                          <Sparkles className="w-3 h-3 text-emerald-400" />
                          {p.badgeText || "Recommended"}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-[hsl(215,20%,55%)] mt-0.5">
                      {p.speedMbps} Mbps · {durationLabel(p)} · ₹{p.finalPrice}
                      <span className="text-emerald-400/80 font-medium"> (₹{perMonthPrice(p.finalPrice, p)}/{p.durationDays ? "30 days" : "mo"})</span>
                      {p.durationDays ? " · ends 11:59 PM on the last day" : ""}
                      {p.dataLimitGb != null ? ` · ${p.dataLimitGb} GB` : " · Unlimited"}
                      {p.benefits.length ? ` · ${p.benefits.join(", ")}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openCell(p.speedMbps, durOf(p))}
                    >
                      Edit
                    </Button>
                    {!p.durationDays && (
                      <Button size="sm" variant="outline" onClick={() => openConvert(p)}
                        title="Sell this plan in days instead of months">
                        Change to days
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={toggleMutation.isPending}
                      onClick={() => toggleMutation.mutate({ id: p.id, isActive: !p.isActive })}
                    >
                      {p.isActive ? "Hide" : "Show"}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-rose-400 hover:text-rose-300"
                      disabled={deleteMutation.isPending}
                      onClick={() => confirmDelete(p)}
                      title="Delete plan"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* Edit / create one cell */}
      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {editing?.speed} Mbps · {editing ? durationLabel(editing.duration) : ""}
            </DialogTitle>
            <DialogDescription>
              {editing?.duration.durationDays
                ? `Day 1 is the day the customer recharges, at any time; the plan ends at 11:59 PM on day ${editing.duration.durationDays}.`
                : "Set pricing and push recommendations for high-duration annual packs."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div>
              <Label htmlFor="plan-name">Plan name (shown to customers)</Label>
              <Input
                id="plan-name" value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={`${editing?.speed} Mbps Unlimited`}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="plan-price">Price (₹, incl. GST)</Label>
                <Input id="plan-price" inputMode="decimal" value={form.price}
                  onChange={(e) => setForm({ ...form, price: e.target.value })} placeholder="471" />
              </div>
              <div>
                <Label htmlFor="plan-discount">Discount (₹)</Label>
                <Input id="plan-discount" inputMode="decimal" value={form.discount}
                  onChange={(e) => setForm({ ...form, discount: e.target.value })} placeholder="0" />
              </div>
            </div>

            {/* Recommendation & Annual Push Controls */}
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3.5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <Label htmlFor="is-recommended" className="text-sm font-semibold text-emerald-300 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5" />
                    Recommend Plan (Best Value)
                  </Label>
                  <p className="text-xs text-[hsl(215,20%,65%)]">
                    Highlights this pack with green tick & push to 1-Year in the customer app.
                  </p>
                </div>
                <Switch
                  id="is-recommended"
                  checked={form.isRecommended}
                  onCheckedChange={(checked) => setForm({ ...form, isRecommended: checked })}
                />
              </div>

              {form.isRecommended && (
                <div>
                  <Label htmlFor="plan-badge" className="text-xs text-[hsl(215,20%,75%)]">
                    Custom Badge Text (optional)
                  </Label>
                  <Input
                    id="plan-badge"
                    value={form.badgeText}
                    onChange={(e) => setForm({ ...form, badgeText: e.target.value })}
                    placeholder="e.g. Best Value • Save ₹1,800 or 1 Year Super Saver"
                    className="mt-1 text-xs"
                  />
                </div>
              )}
            </div>

            <div>
              <Label htmlFor="plan-limit">Data limit (GB) — blank = unlimited</Label>
              <Input id="plan-limit" inputMode="numeric" value={form.dataLimitGb}
                onChange={(e) => setForm({ ...form, dataLimitGb: e.target.value })} placeholder="unlimited" />
            </div>
            <div>
              <Label htmlFor="plan-benefits">Benefits shown on the card (not billed)</Label>
              <Input id="plan-benefits" value={form.benefits}
                onChange={(e) => setForm({ ...form, benefits: e.target.value })}
                placeholder="Unlimited data, Free installation" />
              <p className="mt-1 text-xs text-[hsl(215,20%,55%)]">
                Selling points only. Anything you actually charge for goes in billed add-ons below.
              </p>
            </div>

            {/* Billed extras. Only once the plan exists — an add-on has to hang
                off a plan id, and there isn't one until this is saved. */}
            {editing?.plan ? (
              <PlanAddonsEditor planId={editing.plan.id} planPrice={editing.plan.finalPrice} />
            ) : (
              <p className="rounded-lg border border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.02)] p-3 text-xs text-[hsl(215,20%,55%)]">
                Save this plan first, then reopen it to add billed extras such as telephone
                rental or an OTT pack.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
            <Button onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending || !form.price.trim()}>
              {saveMutation.isPending ? "Saving…" : "Save plan"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add a speed row */}
      <Dialog open={addSpeedOpen} onOpenChange={setAddSpeedOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add a speed</DialogTitle>
            <DialogDescription>Any speed you sell. There's no fixed list.</DialogDescription>
          </DialogHeader>
          <Input inputMode="numeric" value={draftSpeed} onChange={(e) => setDraftSpeed(e.target.value)} placeholder="40" />
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddSpeedOpen(false)}>Cancel</Button>
            <Button
              disabled={!Number(draftSpeed)}
              onClick={() => {
                setExtraSpeeds(prev => [...prev, Number(draftSpeed)]);
                if (durations.length === 0) setExtraDurations([monthsDur(1)]);
                setDraftSpeed("");
                setAddSpeedOpen(false);
              }}
            >
              Add row
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Change a months plan to days */}
      <Dialog open={converting !== null} onOpenChange={(o) => !o && setConverting(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Change to days</DialogTitle>
            <DialogDescription>
              {converting ? `${converting.name} (${converting.speedMbps} Mbps · ${durationLabel(converting)})` : ""} will be sold
              in days. Day 1 is the day the customer recharges; the plan ends at 11:59 PM on the last day.
              Customers who already recharged keep the end date they have.
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="convert-days">Days</Label>
              <Input id="convert-days" inputMode="numeric" value={convertDays}
                onChange={(e) => setConvertDays(e.target.value.replace(/\D/g, ""))} placeholder="30" />
            </div>
            <div>
              <Label htmlFor="convert-price">Price (₹)</Label>
              <Input id="convert-price" inputMode="decimal" value={convertPrice}
                onChange={(e) => setConvertPrice(e.target.value)} placeholder="499" />
            </div>
          </div>
          {converting && convertValid && (
            <p className="text-xs text-[hsl(215,20%,60%)]">
              Shown as “{renamedFor(converting, convertDaysN)}” · {converting.speedMbps} Mbps · {durationLabel(daysDur(convertDaysN))}
              {converting.discount > 0 ? ` · your ₹${converting.discount} discount stays` : ""}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConverting(null)}>Cancel</Button>
            <Button disabled={!convertValid || convertMutation.isPending} onClick={() => convertMutation.mutate()}>
              {convertMutation.isPending ? "Changing…" : "Change to days"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add a duration column */}
      <Dialog open={addDurationOpen} onOpenChange={setAddDurationOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add a duration</DialogTitle>
            <DialogDescription>
              In months (1, 3, 6, 12) or in days (28, 30, 90). A days plan starts on the day the customer
              recharges and ends at 11:59 PM on its last day, whatever time they paid.
            </DialogDescription>
          </DialogHeader>
          <div className="flex gap-2">
            <Input inputMode="numeric" value={draftDuration} onChange={(e) => setDraftDuration(e.target.value)}
              placeholder={draftUnit === "days" ? "30" : "6"} className="flex-1" aria-label="Duration" />
            <div className="flex rounded-lg border border-[rgba(255,255,255,0.12)] overflow-hidden" role="group" aria-label="Unit">
              {(["days", "months"] as const).map(u => (
                <button key={u} type="button" onClick={() => setDraftUnit(u)} aria-pressed={draftUnit === u}
                  className={`px-3 text-sm capitalize ${draftUnit === u ? "bg-[hsla(160,84%,39%,0.25)] text-white" : "text-[hsl(215,20%,65%)] hover:bg-[rgba(255,255,255,0.05)]"}`}>
                  {u}
                </button>
              ))}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddDurationOpen(false)}>Cancel</Button>
            <Button
              disabled={!Number.isInteger(Number(draftDuration)) || Number(draftDuration) < 1
                || Number(draftDuration) > (draftUnit === "days" ? MAX_PLAN_DAYS : 60)}
              onClick={() => {
                const n = Number(draftDuration);
                setExtraDurations(prev => [...prev, draftUnit === "days" ? daysDur(n) : monthsDur(n)]);
                setDraftDuration("");
                setAddDurationOpen(false);
              }}
            >
              Add column
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* CSV import */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Import your price list</DialogTitle>
            <DialogDescription>
              One plan per line: name, speed, duration, price, discount, data limit. Write the duration
              in months (6) or in days (30d). Re-importing updates matching plans rather than duplicating them.
            </DialogDescription>
          </DialogHeader>
          <textarea
            value={csv}
            onChange={(e) => setCsv(e.target.value)}
            rows={8}
            className="w-full rounded-lg bg-[rgba(255,255,255,0.03)] border border-[rgba(255,255,255,0.1)] p-3 text-sm text-white font-mono"
            placeholder={"40 Mbps Unlimited, 40, 30d, 471, 0,\n40 Mbps Unlimited, 40, 6, 2650, 150,\n100 Mbps + OTT, 100, 12, 8400, 400, 3300"}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setImportOpen(false)}>Cancel</Button>
            <Button onClick={() => importMutation.mutate()} disabled={importMutation.isPending || !csv.trim()}>
              {importMutation.isPending ? "Importing…" : "Import"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
