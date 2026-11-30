/**
 * Partner earnings: what UniteFix takes from each kind of partner. Staff see
 * the rate for all partners on each revenue stream, every partner's own rate
 * and where it comes from, and change either — now or from a later date.
 * Orders, bookings and recharges already made keep the rate they were made at.
 */

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { queryClient, apiRequest, apiErrorMessage } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Search, Pencil, CalendarClock, History, Users, Layers, Undo2 } from "lucide-react";

type Kind = "percent" | "fixed";
type Rule = { kind: Kind; percent?: number | string | null; fixedPaise?: number | null; minPaise?: number | null; maxPaise?: number | null };
type Scheduled = { id: number; kind: string; effectiveFrom: string; description: string; note: string | null };
type Stream = {
  stream: string; label: string; group: string; base: string; unit: string; gst: string; note: string | null;
  kinds: Kind[]; floorCap: boolean; maxPercent: number; maxFixed: number; defaultPercentOnly: boolean;
  source: string; sourceLabel: string; rule: Rule; description: string; effectiveFrom: string | null; scheduled: Scheduled[]; ownRates: number;
};
type PartnerStream = { stream: string; source: string; sourceLabel: string; rule: Rule; description: string; effectiveFrom: string | null; scheduled: Scheduled[] };
type PartnerRow = { type: "partner" | "operator"; id: number; code: string; name: string; status: string; verticals: string[]; ftthOperatorId: number | null; streams: PartnerStream[] };
type HistoryRow = { id: number; stream: string; label: string; who: string; scope: string; description: string; effectiveFrom: string; upcoming: boolean; note: string | null; by: string | null; at: string };

const panel = "rounded-2xl border border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.03)]";
const field = "bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white";
const tab = (on: boolean) => `inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm ${on ? "bg-white/10 text-white" : "text-slate-400 hover:text-white"}`;
const SOURCE_TONE: Record<string, string> = {
  own: "bg-violet-500/20 text-violet-200", operator: "bg-amber-500/15 text-amber-200", listing: "bg-amber-500/15 text-amber-200",
  category: "bg-sky-500/15 text-sky-200", default: "bg-white/10 text-slate-300", built_in: "bg-white/10 text-slate-300",
};
const SOURCE_WORD: Record<string, string> = { own: "Own rate", operator: "Operator page", listing: "Listing", category: "Category", default: "Rate for all", built_in: "Rate for all" };
const day = (d: string) => new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const when = (d: string) => new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** Same arithmetic as the server (PartnerFees.amount). */
function amount(rule: Rule, basePaise: number, units = 1) {
  let v = rule.kind === "fixed" ? (rule.fixedPaise ?? 0) * units : Math.round(Math.max(0, basePaise) * Number(rule.percent ?? 0) / 100);
  if (rule.kind === "percent") {
    if (rule.minPaise != null) v = Math.max(v, rule.minPaise * units);
    if (rule.maxPaise != null) v = Math.min(v, rule.maxPaise * units);
  }
  return Math.max(0, Math.round(v));
}

type Target = { stream: Stream; scope: { businessPartnerId?: number; ftthOperatorId?: number; name: string } | null; current: Rule };

export default function PartnerEarningsPage() {
  const [view, setView] = useState<"rates" | "partners" | "history">("rates");
  const [edit, setEdit] = useState<Target | null>(null);
  const streams = useQuery<Stream[]>({ queryKey: ["/api/admin/partner-earnings"], queryFn: async () => (await apiRequest("GET", "/api/admin/partner-earnings")).data });
  const byKey = useMemo(() => new Map((streams.data ?? []).map(s => [s.stream, s])), [streams.data]);

  return (
    <div className="space-y-6 p-4 sm:p-6 lg:p-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold text-white">Partner earnings</h1>
        <p className="max-w-3xl text-sm text-slate-400">
          What UniteFix takes from each kind of partner. Every stream has a rate for all partners; any partner can have their own. A change starts now or on a date you choose, and is kept in the history. Orders, bookings and recharges already made keep the rate they were made at.
        </p>
        <p className="max-w-3xl text-xs text-slate-500">Which rate applies: the partner's own rate here, then a rate set on the operator's page or the partner's listing, then the store category's rate, then the rate for all partners.</p>
      </header>

      <nav className="flex flex-wrap gap-1" aria-label="Partner earnings views">
        <button type="button" className={tab(view === "rates")} onClick={() => setView("rates")}><Layers className="h-4 w-4" />Rates for all partners</button>
        <button type="button" className={tab(view === "partners")} onClick={() => setView("partners")}><Users className="h-4 w-4" />Partners</button>
        <button type="button" className={tab(view === "history")} onClick={() => setView("history")}><History className="h-4 w-4" />History</button>
      </nav>

      {streams.isLoading && <p className="text-sm text-slate-400">Loading…</p>}
      {streams.error && <p className="text-sm text-rose-300">{apiErrorMessage(streams.error)}</p>}
      {streams.data && view === "rates" && <RatesView streams={streams.data} onChange={setEdit} />}
      {streams.data && view === "partners" && <PartnersView byKey={byKey} onChange={setEdit} />}
      {view === "history" && <HistoryView streams={streams.data ?? []} />}

      <RateDialog target={edit} onClose={() => setEdit(null)} />
    </div>
  );
}

function RatesView({ streams, onChange }: { streams: Stream[]; onChange: (t: Target) => void }) {
  const { toast } = useToast();
  const groups = Array.from(new Set(streams.map(s => s.group)));
  const cancel = async (id: number) => {
    try { const r: any = await apiRequest("DELETE", `/api/admin/partner-earnings/rates/${id}`); toast({ title: r?.message ?? "Cancelled" }); refreshAll(); }
    catch (e) { toast({ title: "Not cancelled", description: apiErrorMessage(e), variant: "destructive" }); }
  };
  return (
    <div className="space-y-6">
      {groups.map(g => (
        <section key={g} className="space-y-2">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{g}</h2>
          <div className="grid gap-3 lg:grid-cols-2">
            {streams.filter(s => s.group === g).map(s => (
              <div key={s.stream} className={`${panel} space-y-3 p-4`}>
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <h3 className="font-semibold text-white">{s.label}</h3>
                    <p className="text-lg font-semibold text-sky-200">{s.description}</p>
                    <p className="text-xs text-slate-400">{s.gst}{s.effectiveFrom ? ` · since ${day(s.effectiveFrom)}` : s.source === "built_in" ? " · from Settings" : ""}</p>
                  </div>
                  <Button size="sm" onClick={() => onChange({ stream: s, scope: null, current: s.rule })}><Pencil className="mr-1 h-4 w-4" />Change</Button>
                </div>
                {s.note && <p className="text-xs text-slate-400">{s.note}</p>}
                {s.scheduled.map(c => (
                  <div key={c.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
                    <CalendarClock className="h-4 w-4" />From {day(c.effectiveFrom)}: <b className="font-semibold">{c.description}</b>
                    <button type="button" className="ml-auto underline decoration-dotted" onClick={() => cancel(c.id)}>Cancel this change</button>
                  </div>
                ))}
                <p className="text-xs text-slate-500">{s.ownRates ? `${s.ownRates} partner${s.ownRates > 1 ? "s have" : " has"} an own rate (see Partners).` : "No partner has an own rate."}</p>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function PartnersView({ byKey, onChange }: { byKey: Map<string, Stream>; onChange: (t: Target) => void }) {
  const { toast } = useToast();
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [only, setOnly] = useState("");
  const rows = useQuery<PartnerRow[]>({
    queryKey: ["/api/admin/partner-earnings/partners", search, only],
    queryFn: async () => (await apiRequest("GET", `/api/admin/partner-earnings/partners?search=${encodeURIComponent(search)}${only ? `&stream=${only}` : ""}`)).data,
  });
  const backToAll = async (p: PartnerRow, st: PartnerStream) => {
    try {
      const r: any = await apiRequest("POST", "/api/admin/partner-earnings/rates", { stream: st.stream, ...(p.type === "operator" ? { ftthOperatorId: p.id } : { businessPartnerId: p.id }), kind: "inherit" });
      toast({ title: r?.message ?? "Done" }); refreshAll();
    } catch (e) { toast({ title: "Not changed", description: apiErrorMessage(e), variant: "destructive" }); }
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <form className="relative" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
          <Input id="pe-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Partner name or code" className={`${field} w-64 pl-8`} />
        </form>
        <select id="pe-stream" value={only} onChange={(e) => setOnly(e.target.value)} className={`h-9 rounded-md border px-2 text-sm ${field}`} aria-label="Revenue stream">
          <option value="" className="bg-slate-900">Every stream</option>
          {Array.from(byKey.values()).map(s => <option key={s.stream} value={s.stream} className="bg-slate-900">{s.label}</option>)}
        </select>
        <span className="text-xs text-slate-500">{rows.data ? `${rows.data.length} partner${rows.data.length === 1 ? "" : "s"}` : ""}</span>
      </div>
      {rows.isLoading && <p className="text-sm text-slate-400">Loading…</p>}
      {rows.data?.length === 0 && <div className={`${panel} p-8 text-center text-sm text-slate-400`}>No partners here.</div>}
      <div className="space-y-2">
        {rows.data?.map(p => (
          <div key={`${p.type}-${p.id}`} className={`${panel} p-4`}>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="font-semibold text-white">{p.name}</span>
              <span className="font-mono text-xs text-slate-500">{p.code}</span>
              <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs capitalize text-slate-300">{p.status?.replace(/_/g, " ")}</span>
              {p.type === "operator" && <span className="text-xs text-slate-500">broadband operator, no Hub account</span>}
            </div>
            <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
              {p.streams.map(st => {
                const meta = byKey.get(st.stream);
                if (!meta) return null;
                const own = st.source === "own";
                return (
                  <div key={st.stream} className="min-w-0 rounded-xl border border-white/5 bg-black/10 p-3 text-sm">
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-slate-400">{meta.label}</span>
                      <span className={`ml-auto rounded-full px-2 py-0.5 text-[11px] ${SOURCE_TONE[st.source] ?? SOURCE_TONE.default}`} title={st.sourceLabel}>{SOURCE_WORD[st.source] ?? st.source}</span>
                    </div>
                    <p className={`mt-1 font-medium ${own ? "text-violet-100" : "text-slate-200"}`}>{st.description}</p>
                    {!own && !/^Rate for all partners( (from Settings))?$/.test(st.sourceLabel) && <p className="text-[11px] text-slate-500">{st.sourceLabel}</p>}
                    {st.scheduled.map(c => <p key={c.id} className="mt-1 text-[11px] text-amber-200"><CalendarClock className="mr-1 inline h-3 w-3" />From {day(c.effectiveFrom)}: {c.description}</p>)}
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => onChange({ stream: meta, scope: { ...(p.type === "operator" ? { ftthOperatorId: p.id } : { businessPartnerId: p.id }), name: p.name }, current: st.rule })}>
                        {own ? "Change own rate" : "Set own rate"}
                      </Button>
                      {own && <Button size="sm" variant="ghost" className="h-7 text-xs text-slate-300" onClick={() => backToAll(p, st)}><Undo2 className="mr-1 h-3.5 w-3.5" />Use rate for all</Button>}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function HistoryView({ streams }: { streams: Stream[] }) {
  const [only, setOnly] = useState("");
  const h = useQuery<HistoryRow[]>({ queryKey: ["/api/admin/partner-earnings/history", only], queryFn: async () => (await apiRequest("GET", `/api/admin/partner-earnings/history${only ? `?stream=${only}` : ""}`)).data });
  return (
    <div className="space-y-3">
      <select id="pe-hstream" value={only} onChange={(e) => setOnly(e.target.value)} className={`h-9 rounded-md border px-2 text-sm ${field}`} aria-label="Revenue stream">
        <option value="" className="bg-slate-900">Every stream</option>
        {streams.map(s => <option key={s.stream} value={s.stream} className="bg-slate-900">{s.label}</option>)}
      </select>
      {h.data?.length === 0 && <div className={`${panel} p-8 text-center text-sm text-slate-400`}>No changes yet. Rates in force come from Settings and the operator and listing pages.</div>}
      {!!h.data?.length && (
        <div className={`${panel} overflow-x-auto`}>
          <table className="w-full min-w-[760px] text-sm">
            <thead className="text-left text-xs uppercase tracking-wider text-slate-500">
              <tr><th className="p-3">Changed</th><th className="p-3">Stream</th><th className="p-3">For</th><th className="p-3">New rate</th><th className="p-3">From</th><th className="p-3">By</th></tr>
            </thead>
            <tbody className="divide-y divide-white/5 text-slate-300">
              {h.data.map(r => (
                <tr key={r.id}>
                  <td className="p-3 whitespace-nowrap text-slate-400">{when(r.at)}</td>
                  <td className="p-3">{r.label}</td>
                  <td className="p-3">{r.who}</td>
                  <td className="p-3">{r.description}{r.note ? <div className="text-xs text-slate-500">“{r.note}”</div> : null}</td>
                  <td className="p-3 whitespace-nowrap">{day(r.effectiveFrom)}{r.upcoming && <span className="ml-2 rounded-full bg-amber-500/15 px-2 text-xs text-amber-200">upcoming</span>}</td>
                  <td className="p-3 text-slate-400">{r.by ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function refreshAll() {
  queryClient.invalidateQueries({ queryKey: ["/api/admin/partner-earnings"] });
  queryClient.invalidateQueries({ queryKey: ["/api/admin/partner-earnings/partners"] });
  queryClient.invalidateQueries({ queryKey: ["/api/admin/partner-earnings/history"] });
}

function RateDialog({ target, onClose }: { target: Target | null; onClose: () => void }) {
  const { toast } = useToast();
  const [f, setF] = useState<{ kind: Kind; percent: string; fixed: string; min: string; max: string; start: "now" | "date"; date: string; note: string; sample: string; key: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const s = target?.stream;
  const forAll = !!target && !target.scope;
  const kinds: Kind[] = s ? (forAll && s.defaultPercentOnly ? ["percent"] : s.kinds) : [];
  const key = target ? `${s!.stream}:${target.scope?.businessPartnerId ?? ""}:${target.scope?.ftthOperatorId ?? ""}` : "";

  if (target && (!f || f.key !== key)) {
    const c = target.current;
    const k: Kind = kinds.includes(c.kind) ? c.kind : kinds[0];
    setF({
      key, kind: k, percent: c.kind === "percent" ? String(Number(c.percent ?? 0)) : "", fixed: c.kind === "fixed" ? String((c.fixedPaise ?? 0) / 100) : "",
      min: c.minPaise != null ? String(c.minPaise / 100) : "", max: c.maxPaise != null ? String(c.maxPaise / 100) : "",
      start: "now", date: istToday(), note: "", sample: s!.stream.startsWith("ftth_") ? "600" : s!.stream === "store_collection" ? "1180" : "1000",
    });
  }
  if (!target || !s || !f || f.key !== key) return <Dialog open={false} onOpenChange={() => onClose()}><DialogContent /></Dialog>;

  const floorCap = s.floorCap && f.kind === "percent" && !(forAll && s.defaultPercentOnly);
  const num = (v: string) => (v.trim() === "" ? null : Number(v));
  const rule: Rule = f.kind === "percent"
    ? { kind: "percent", percent: Number(f.percent || 0), minPaise: floorCap && num(f.min) != null ? Math.round(num(f.min)! * 100) : null, maxPaise: floorCap && num(f.max) != null ? Math.round(num(f.max)! * 100) : null }
    : { kind: "fixed", fixedPaise: Math.round(Number(f.fixed || 0) * 100) };
  const sampleP = Math.round(Number(f.sample || 0) * 100);
  const now = amount(target.current, sampleP), next = amount(rule, sampleP);
  const valid = f.kind === "percent" ? f.percent.trim() !== "" && Number(f.percent) >= 0 && Number(f.percent) <= s.maxPercent : f.fixed.trim() !== "" && Number(f.fixed) >= 0 && Number(f.fixed) <= s.maxFixed;
  const nudge = (d: number) => setF({ ...f, percent: String(Math.max(0, Math.round((Number(f.percent || 0) + d) * 100) / 100)) });
  const nudgeFixed = (d: number) => setF({ ...f, fixed: String(Math.max(0, Number(f.fixed || 0) + d)) });

  const save = async () => {
    setSaving(true);
    try {
      const r: any = await apiRequest("POST", "/api/admin/partner-earnings/rates", {
        stream: s.stream, ...(target.scope?.businessPartnerId ? { businessPartnerId: target.scope.businessPartnerId } : {}), ...(target.scope?.ftthOperatorId ? { ftthOperatorId: target.scope.ftthOperatorId } : {}),
        kind: f.kind, percent: f.kind === "percent" ? Number(f.percent) : null, fixedRupees: f.kind === "fixed" ? Number(f.fixed) : null,
        minRupees: floorCap ? num(f.min) : null, maxRupees: floorCap ? num(f.max) : null,
        effectiveFrom: f.start === "date" ? f.date : null, note: f.note.trim() || null,
      });
      toast({ title: "Saved", description: r?.message });
      refreshAll(); onClose();
    } catch (e) { toast({ title: "Not saved", description: apiErrorMessage(e), variant: "destructive" }); }
    finally { setSaving(false); }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="glass-panel max-w-lg border-[rgba(255,255,255,0.1)] text-white">
        <DialogHeader>
          <DialogTitle>{s.label}: {target.scope ? target.scope.name : "all partners"}</DialogTitle>
          <DialogDescription className="text-slate-400">Taken from {s.base}, {s.gst.toLowerCase()}. {target.scope ? "This partner's own rate wins over the rate for all." : "Partners with an own rate keep theirs."}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          {kinds.length > 1 && (
            <div className="flex gap-2">
              {kinds.map(k => <Button key={k} type="button" size="sm" variant={f.kind === k ? "default" : "outline"} onClick={() => setF({ ...f, kind: k })}>{k === "percent" ? "Percentage" : "Fixed amount"}</Button>)}
            </div>
          )}
          {f.kind === "percent" ? (
            <div className="space-y-1">
              <Label htmlFor="pe-pct" className="text-slate-300">Percentage of {s.base}</Label>
              <div className="flex items-center gap-2">
                <Input id="pe-pct" inputMode="decimal" className={`${field} w-28`} value={f.percent} onChange={(e) => setF({ ...f, percent: e.target.value.replace(/[^\d.]/g, "") })} />
                <span className="text-slate-400">%</span>
                <Button type="button" size="sm" variant="outline" onClick={() => nudge(-0.5)}>−0.5</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => nudge(0.5)}>+0.5</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => nudge(1)}>+1</Button>
              </div>
              <p className="text-xs text-slate-500">0 to {s.maxPercent}%.</p>
            </div>
          ) : (
            <div className="space-y-1">
              <Label htmlFor="pe-fixed" className="text-slate-300">Amount per {s.unit} (₹)</Label>
              <div className="flex items-center gap-2">
                <Input id="pe-fixed" inputMode="decimal" className={`${field} w-32`} value={f.fixed} onChange={(e) => setF({ ...f, fixed: e.target.value.replace(/[^\d.]/g, "") })} />
                <Button type="button" size="sm" variant="outline" onClick={() => nudgeFixed(-5)}>−₹5</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => nudgeFixed(5)}>+₹5</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => nudgeFixed(50)}>+₹50</Button>
              </div>
              <p className="text-xs text-slate-500">Up to ₹{s.maxFixed.toLocaleString("en-IN")}.</p>
            </div>
          )}
          {floorCap && (
            <div className="grid grid-cols-2 gap-3">
              <div><Label htmlFor="pe-min" className="text-slate-300">At least (₹ per {s.unit})</Label><Input id="pe-min" inputMode="decimal" placeholder="No floor" className={field} value={f.min} onChange={(e) => setF({ ...f, min: e.target.value.replace(/[^\d.]/g, "") })} /></div>
              <div><Label htmlFor="pe-max" className="text-slate-300">At most (₹ per {s.unit})</Label><Input id="pe-max" inputMode="decimal" placeholder="No cap" className={field} value={f.max} onChange={(e) => setF({ ...f, max: e.target.value.replace(/[^\d.]/g, "") })} /></div>
            </div>
          )}
          <div className="space-y-1">
            <Label className="text-slate-300">Starts</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" variant={f.start === "now" ? "default" : "outline"} onClick={() => setF({ ...f, start: "now" })}>Now</Button>
              <Button type="button" size="sm" variant={f.start === "date" ? "default" : "outline"} onClick={() => setF({ ...f, start: "date" })}>On a date</Button>
              {f.start === "date" && <Input id="pe-date" type="date" min={istToday()} className={`${field} w-44`} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />}
            </div>
            <p className="text-xs text-slate-500">Never backdated: what was already placed keeps its rate.</p>
          </div>
          <div><Label htmlFor="pe-note" className="text-slate-300">Why (kept in the history)</Label><Input id="pe-note" className={field} placeholder="e.g. Agreed with the partner on 30 Nov" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></div>
          <div className="rounded-xl border border-white/10 bg-black/20 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="pe-sample" className="text-slate-300">On {s.base} of ₹</Label>
              <Input id="pe-sample" inputMode="decimal" className={`${field} h-8 w-28`} value={f.sample} onChange={(e) => setF({ ...f, sample: e.target.value.replace(/[^\d.]/g, "") })} />
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2 tabular-nums">
              <div><p className="text-xs text-slate-500">UniteFix gets now</p><p className="text-base font-semibold">{rupees(now)}</p></div>
              <div><p className="text-xs text-slate-500">With this rate</p><p className={`text-base font-semibold ${next > now ? "text-emerald-300" : next < now ? "text-amber-300" : ""}`}>{rupees(next)}{next !== now ? ` (${next > now ? "+" : "−"}${rupees(Math.abs(next - now))})` : ""}</p></div>
            </div>
            <p className="mt-1 text-[11px] text-slate-500">{s.gst}.{s.stream === "store_commission" ? " Per item; fixed amounts, floors and caps count per unit." : ""}</p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Back</Button>
          <Button disabled={!valid || saving} onClick={save}>{saving ? "Saving…" : f.start === "date" ? `Schedule from ${f.date}` : "Save rate"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
