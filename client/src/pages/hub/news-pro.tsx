/**
 * Paper Pro pages in the Hub:
 *
 *   Analytics      who reads, when, where followers come from, what shared
 *                  links and breaking news did, how each ad performed
 *   Breaking news  write a short story; every follower gets a notification
 *                  (a daily limit UniteFix sets)
 *   Ads            ads the paper sold itself, shown to its readers
 *
 * Without Paper Pro each page says what it does and offers the free trial.
 */

import { useState } from "react";
import { Link } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, apiErrorMessage } from "@/lib/queryClient";
import { useHubMe, hubCan } from "@/lib/hub";
import { HubPage, Panel, Chip, Empty, Stat, Thead } from "@/components/hub/ui";

const muted = "text-[hsl(215,20%,62%)]";
const accent = "text-[hsl(174,72%,60%)]";
const NEWS_KEY = ["/api/hub/news"];
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const when = (d: string) => new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
const pct = (n: number | null | undefined) => (n == null ? "—" : `${n}%`);
const hourLabel = (h: number) => `${((h + 11) % 12) + 1} ${h < 12 ? "AM" : "PM"}`;

type Pro = { active: boolean; source: "trial" | "paid" | null; trialEndsAt: string | null; paidUntil: string | null; until: string | null; trialBlock: string | null; alertLimit: number; alertsToday: number };
type NewsState = { paper: { id: number; name: string; status: string } | null; pro: Pro | null; proSettings: { trialDays: number; alertDailyLimit: number; prices: Record<string, number> } };
const useNewsState = () => useQuery<NewsState>({ queryKey: NEWS_KEY, queryFn: async () => (await apiRequest("GET", "/api/hub/news")).data });

async function send(method: string, path: string, fields: Record<string, string | null | undefined>, file?: File | null) {
  const fd = new FormData();
  Object.entries(fields).forEach(([k, v]) => { if (v != null) fd.append(k, v); });
  if (file) fd.append("image", file);
  const res = await fetch(path, { method, headers: { Authorization: `Bearer ${localStorage.getItem("adminToken") ?? ""}` }, body: fd });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.message ?? `Not saved (${res.status})`);
  return body;
}

/** The Pro status line, and the free-trial button when the paper can still take it. */
export function ProStatus({ s, compact = false }: { s: NewsState; compact?: boolean }) {
  const { me } = useHubMe();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const pro = s.pro;
  if (!pro) return null;
  const canStart = !pro.active && !pro.trialBlock && hubCan(me, "settings:manage");
  const daysLeft = pro.until ? Math.max(0, Math.ceil((new Date(pro.until).getTime() - Date.now()) / 86_400_000)) : 0;
  const start = async () => {
    setBusy(true);
    try { const r: any = await apiRequest("POST", "/api/hub/news/trial", {}); toast({ title: "Paper Pro is on", description: r?.message }); qc.invalidateQueries({ queryKey: NEWS_KEY }); }
    catch (e) { toast({ title: "Trial not started", description: apiErrorMessage(e), variant: "destructive" }); }
    finally { setBusy(false); }
  };
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Chip tone={pro.active ? "good" : "muted"}>{pro.active ? (pro.source === "trial" ? "Paper Pro · free trial" : "Paper Pro") : "Free plan"}</Chip>
      <span className="text-sm text-white">
        {pro.active
          ? <>{pro.source === "trial" ? "Your free trial" : "Your plan"} runs until <b>{new Date(pro.until!).toLocaleDateString("en-IN", { dateStyle: "medium" })}</b> ({daysLeft} day{daysLeft === 1 ? "" : "s"} left).</>
          : canStart ? <>Try breaking news, your own ads and full analytics free for {s.proSettings.trialDays} days.</>
          : <>{pro.trialBlock ?? "Paper Pro is off."} {!compact && <>Choose a plan on <Link href="/partner/news/plan" className={`underline ${accent}`}>Paper Pro</Link>.</>}</>}
      </span>
      {canStart && <Button size="sm" onClick={start} disabled={busy}>{busy ? "Starting…" : `Start ${s.proSettings.trialDays}-day free trial`}</Button>}
    </div>
  );
}

function NeedsPro({ title, what, s }: { title: string; what: string; s: NewsState }) {
  return (
    <HubPage title={title}>
      <Panel>
        <div className="space-y-3">
          <p className="text-white">{what}</p>
          <ProStatus s={s} />
          <p className={`text-sm ${muted}`}>Paper Pro: breaking news, your own ads, full analytics and 30 days of editions. <Link href="/partner/news/plan" className={`underline ${accent}`}>See plans</Link></p>
        </div>
      </Panel>
    </HubPage>
  );
}

function Bars({ values, labels, height = 120, tone = "bg-[hsl(174,72%,50%)]" }: { values: number[]; labels: string[]; height?: number; tone?: string }) {
  const max = Math.max(1, ...values);
  return (
    <div className="overflow-x-auto">
      <div className="flex min-w-[520px] items-end gap-[3px]" style={{ height }} role="img" aria-label={labels.map((l, i) => `${l}: ${values[i]}`).join(", ")}>
        {values.map((v, i) => (
          <div key={i} className="group relative flex h-full flex-1 flex-col justify-end">
            <div className={`${tone} rounded-t-sm opacity-80 group-hover:opacity-100`} style={{ height: `${Math.max(v ? 3 : 0, (v / max) * 100)}%` }} />
            <span className="pointer-events-none absolute -top-6 left-1/2 hidden -translate-x-1/2 whitespace-nowrap rounded bg-black/80 px-1.5 py-0.5 text-[10px] text-white group-hover:block">{labels[i]}: {v}</span>
          </div>
        ))}
      </div>
      <div className={`mt-1 flex min-w-[520px] justify-between text-[10px] ${muted}`}><span>{labels[0]}</span><span>{labels[Math.floor(labels.length / 2)]}</span><span>{labels[labels.length - 1]}</span></div>
    </div>
  );
}

// ══════════════════════════════════════════════════════════════════════════
// Analytics
// ══════════════════════════════════════════════════════════════════════════

export function HubNewsAnalytics() {
  const s = useNewsState();
  const [days, setDays] = useState(30);
  const a = useQuery<any>({ queryKey: ["/api/hub/news/analytics", days], queryFn: async () => (await apiRequest("GET", `/api/hub/news/analytics?days=${days}`)).data, enabled: !!s.data?.paper });
  if (!s.data) return <HubPage title="Analytics"><Panel><p className={muted}>Loading…</p></Panel></HubPage>;
  if (!s.data.paper) return <HubPage title="Analytics"><Empty icon="newspaper" title="Set up your paper first">Give it a name on <Link href="/partner/news" className={`underline ${accent}`}>Your paper</Link>.</Empty></HubPage>;
  const d = a.data;
  if (d && !d.pro) return (
    <HubPage title="Analytics">
      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Followers" value={d.basic.followers.toLocaleString("en-IN")} />
        <Stat label="Reads this week" value={d.basic.readsThisWeek.toLocaleString("en-IN")} />
        <Stat label="Shared-link opens this week" value={d.basic.linkViewsThisWeek.toLocaleString("en-IN")} />
      </div>
      <NeedsProPanel s={s.data} what="With Paper Pro: readers every day, the best hour to publish, where followers come from, how many people a shared link brings in, and how your breaking news and ads did." />
    </HubPage>
  );
  return (
    <HubPage title="Analytics" subtitle="Who reads your paper, when, and what brings them in." actions={
      <div className="flex gap-1">{[7, 30, 90].map(n => <button key={n} type="button" onClick={() => setDays(n)} className={`rounded-md px-3 py-1.5 text-sm ${days === n ? "bg-white/10 text-white" : `${muted} hover:text-white`}`}>{n} days</button>)}</div>
    }>
      {!d ? <Panel><p className={muted}>Loading…</p></Panel> : <>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Readers" value={d.totals.uniqueReaders.toLocaleString("en-IN")} hint={`different people, last ${d.days} days`} />
          <Stat label="Followers" value={d.totals.followers.toLocaleString("en-IN")} hint={`+${d.totals.newFollowers} in ${d.days} days`} />
          <Stat label="Shared-link opens" value={d.totals.linkOpens.toLocaleString("en-IN")} hint={d.totals.linkToFollow != null ? `${d.totals.followsFromLinks} followed (${d.totals.linkToFollow}%)` : "share your editions on WhatsApp"} />
          <Stat label="Best time to publish" value={d.totals.bestHour != null ? hourLabel(d.totals.bestHour) : "—"} hint="when most readers open" />
        </div>
        <Panel title="Readers each day">
          <Bars values={d.daily.map((x: any) => x.readers)} labels={d.daily.map((x: any) => fmtDay(x.day))} />
        </Panel>
        <div className="grid gap-3 lg:grid-cols-2">
          <Panel title="When readers open the paper">
            <Bars values={d.byHour} labels={d.byHour.map((_: number, h: number) => hourLabel(h))} height={100} tone="bg-[hsl(217,91%,60%)]" />
          </Panel>
          <Panel title="Where followers come from">
            <ul className="space-y-2 text-sm">
              {d.sources.length === 0 && <li className={muted}>No followers yet.</li>}
              {d.sources.map((x: any) => {
                const total = d.sources.reduce((t: number, y: any) => t + y.followers, 0) || 1;
                const name = x.source === "link" ? "A shared link" : x.source === "qr" ? "Your QR code" : "Found you in the app";
                return (
                  <li key={x.source}>
                    <div className="flex justify-between text-white"><span>{name}</span><span className="tabular-nums">{x.followers} ({Math.round(x.followers * 100 / total)}%)</span></div>
                    <div className="mt-1 h-1.5 rounded bg-white/10"><div className="h-full rounded bg-[hsl(174,72%,50%)]" style={{ width: `${(x.followers * 100) / total}%` }} /></div>
                  </li>
                );
              })}
              <li className={`pt-1 text-xs ${muted}`}>{d.totals.alertsMuted} follower{d.totals.alertsMuted === 1 ? " has" : "s have"} muted your breaking news.</li>
            </ul>
          </Panel>
        </div>
        <Panel title="Editions">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-sm">
              <Thead cols={["Date", "Edition", ["Readers", "right"], ["Shared-link opens", "right"]]} />
              <tbody className="divide-y divide-white/5">
                {d.editions.map((e: any) => <tr key={e.id}><td className="py-2 pr-3 text-white">{fmtDay(e.editionDate)}</td><td className={`py-2 pr-3 ${muted}`}>{e.title}</td><td className="py-2 pr-3 text-right tabular-nums text-white">{e.readers}</td><td className="py-2 text-right tabular-nums text-white">{e.linkViews}</td></tr>)}
              </tbody>
            </table>
          </div>
        </Panel>
        <div className="grid gap-3 lg:grid-cols-2">
          <Panel title={`Breaking news · ${pct(d.totals.alertOpenRate)} opened`}>
            {!d.alerts.length ? <p className={`text-sm ${muted}`}>None in this period.</p> : (
              <ul className="divide-y divide-white/5 text-sm">{d.alerts.map((x: any) => <li key={x.id} className="flex gap-3 py-2"><span className="min-w-0 flex-1 truncate text-white">{x.headline}</span><span className={`tabular-nums ${muted}`}>{x.opens}/{x.recipients} opened</span></li>)}</ul>
            )}
          </Panel>
          <Panel title="Ads">
            {!d.ads.length ? <p className={`text-sm ${muted}`}>No ads yet.</p> : (
              <ul className="divide-y divide-white/5 text-sm">{d.ads.map((x: any) => <li key={x.id} className="flex flex-wrap gap-3 py-2"><span className="min-w-0 flex-1 truncate text-white">{x.title}</span><span className={`tabular-nums ${muted}`}>{x.views} seen · {x.taps} taps · {x.calls} calls</span></li>)}</ul>
            )}
          </Panel>
        </div>
      </>}
    </HubPage>
  );
}

function NeedsProPanel({ s, what }: { s: NewsState; what: string }) {
  return <Panel><div className="space-y-3"><p className="text-white">{what}</p><ProStatus s={s} /></div></Panel>;
}

// ══════════════════════════════════════════════════════════════════════════
// Breaking news
// ══════════════════════════════════════════════════════════════════════════

type Alert = { id: number; headline: string; body: string | null; imageUrl: string | null; status: string; removedReason: string | null; recipients: number; opens: number; reports: number; createdAt: string };

export function HubNewsBreaking() {
  const { me } = useHubMe();
  const qc = useQueryClient();
  const { toast } = useToast();
  const s = useNewsState();
  const list = useQuery<Alert[]>({ queryKey: ["/api/hub/news/alerts"], queryFn: async () => (await apiRequest("GET", "/api/hub/news/alerts")).data });
  const [f, setF] = useState({ headline: "", body: "" });
  const [img, setImg] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const manage = hubCan(me, "ops:manage");
  if (!s.data) return <HubPage title="Breaking news"><Panel><p className={muted}>Loading…</p></Panel></HubPage>;
  if (!s.data.paper) return <HubPage title="Breaking news"><Empty icon="newspaper" title="Set up your paper first">Give it a name on <Link href="/partner/news" className={`underline ${accent}`}>Your paper</Link>.</Empty></HubPage>;
  if (!s.data.pro?.active) return <NeedsPro title="Breaking news" s={s.data} what="Post a short story the moment it happens: every follower gets a notification on their phone, and it opens your story with a button to read today's paper." />;
  const pro = s.data.pro;
  const left = Math.max(0, pro.alertLimit - pro.alertsToday);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["/api/hub/news/alerts"] }); qc.invalidateQueries({ queryKey: NEWS_KEY }); };
  const post = async () => {
    setBusy(true);
    try {
      const r = await send("POST", "/api/hub/news/alerts", { headline: f.headline.trim(), body: f.body.trim() || null }, img);
      toast({ title: "Sent", description: r?.message }); setF({ headline: "", body: "" }); setImg(null); refresh();
    } catch (e) { toast({ title: "Not sent", description: (e as Error).message, variant: "destructive" }); }
    finally { setBusy(false); }
  };
  const remove = async (id: number) => {
    try { const r: any = await apiRequest("DELETE", `/api/hub/news/alerts/${id}`); toast({ title: r?.message ?? "Removed" }); refresh(); }
    catch (e) { toast({ title: "Not removed", description: apiErrorMessage(e), variant: "destructive" }); }
  };
  return (
    <HubPage title="Breaking news" subtitle="A short story, sent to every follower's phone at once. Use it for news that cannot wait for tomorrow's paper.">
      <Panel><ProStatus s={s.data} compact /></Panel>
      {manage && (
        <Panel title={`Write · ${left} of ${pro.alertLimit} left today`}>
          <div className="space-y-3">
            <div><Label htmlFor="bn-h">Headline (the notification)</Label><Input id="bn-h" maxLength={120} value={f.headline} onChange={e => setF({ ...f, headline: e.target.value })} placeholder="Bridge on NH66 closed after heavy rain" /><p className={`mt-1 text-xs ${muted}`}>{f.headline.length}/120</p></div>
            <div><Label htmlFor="bn-b">The story (optional)</Label><Textarea id="bn-b" rows={4} maxLength={1200} value={f.body} onChange={e => setF({ ...f, body: e.target.value })} placeholder="What happened, where, and what readers should do. The full report goes in your paper." /></div>
            <div><Label htmlFor="bn-i">Photo (optional)</Label><Input id="bn-i" type="file" accept="image/jpeg,image/png,image/webp" onChange={e => setImg(e.target.files?.[0] ?? null)} /></div>
            <p className={`text-xs ${muted}`}>Post only verified news. Readers can report a story, and UniteFix takes down anything false or harmful.</p>
            <Button onClick={post} disabled={busy || left === 0 || f.headline.trim().length < 8}>{busy ? "Sending…" : left === 0 ? "No alerts left today" : "Send to followers"}</Button>
          </div>
        </Panel>
      )}
      <Panel title="Sent">
        {!list.data?.length ? <p className={`text-sm ${muted}`}>Nothing sent yet.</p> : (
          <ul className="divide-y divide-white/5">
            {list.data.map(a => (
              <li key={a.id} className="flex flex-wrap items-start gap-3 py-3 text-sm">
                {a.imageUrl && <img src={a.imageUrl} alt="" className="h-14 w-20 rounded object-cover" />}
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-white">{a.headline}</p>
                  <p className={`text-xs ${muted}`}>{when(a.createdAt)} · sent to {a.recipients} · opened by {a.opens}{a.reports ? ` · ${a.reports} report${a.reports === 1 ? "" : "s"}` : ""}</p>
                  {a.status === "removed" && <p className="text-xs text-rose-300">{a.removedReason}</p>}
                </div>
                {a.status === "live" && manage && <Button size="sm" variant="ghost" className="text-rose-300" onClick={() => remove(a.id)}>Remove</Button>}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </HubPage>
  );
}

// ══════════════════════════════════════════════════════════════════════════
// Ads
// ══════════════════════════════════════════════════════════════════════════

type Ad = { id: number; title: string; advertiser: string | null; imageUrl: string; linkUrl: string | null; phone: string | null; whatsapp: string | null; startsOn: string; endsOn: string; status: string; views: number; taps: number; calls: number };

export function HubNewsAds() {
  const { me } = useHubMe();
  const qc = useQueryClient();
  const { toast } = useToast();
  const s = useNewsState();
  const list = useQuery<Ad[]>({ queryKey: ["/api/hub/news/ads"], queryFn: async () => (await apiRequest("GET", "/api/hub/news/ads")).data });
  const blank = { title: "", advertiser: "", linkUrl: "", phone: "", whatsapp: "", startsOn: istToday(), endsOn: addDays(istToday(), 6) };
  const [f, setF] = useState(blank);
  const [img, setImg] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const manage = hubCan(me, "ops:manage");
  if (!s.data) return <HubPage title="Ads"><Panel><p className={muted}>Loading…</p></Panel></HubPage>;
  if (!s.data.paper) return <HubPage title="Ads"><Empty icon="newspaper" title="Set up your paper first">Give it a name on <Link href="/partner/news" className={`underline ${accent}`}>Your paper</Link>.</Empty></HubPage>;
  if (!s.data.pro?.active) return <NeedsPro title="Ads" s={s.data} what="Show the ads you sell to local businesses to your readers in the app: on your paper's page and with each edition. You keep all the money, and see how many readers saw, tapped and called." />;
  const refresh = () => qc.invalidateQueries({ queryKey: ["/api/hub/news/ads"] });
  const save = async () => {
    setBusy(true);
    try {
      const r = await send("POST", "/api/hub/news/ads", { ...f, advertiser: f.advertiser || null, linkUrl: f.linkUrl || null, phone: f.phone || null, whatsapp: f.whatsapp || null }, img);
      toast({ title: "Ad saved", description: r?.message }); setF(blank); setImg(null); refresh();
    } catch (e) { toast({ title: "Not saved", description: (e as Error).message, variant: "destructive" }); }
    finally { setBusy(false); }
  };
  const act = async (a: Ad, what: "pause" | "resume" | "remove") => {
    try {
      if (what === "remove") await apiRequest("DELETE", `/api/hub/news/ads/${a.id}`);
      else await send("PATCH", `/api/hub/news/ads/${a.id}`, { status: what === "pause" ? "paused" : "active" });
      refresh();
    } catch (e) { toast({ title: "Not changed", description: (e as Error).message ?? apiErrorMessage(e), variant: "destructive" }); }
  };
  const today = istToday();
  return (
    <HubPage title="Ads" subtitle="Ads you sold to local businesses, shown to your readers in the app — one at a time, so reading stays pleasant. You keep all the money.">
      <Panel><ProStatus s={s.data} compact /></Panel>
      {manage && (
        <Panel title="New ad">
          <div className="grid gap-3 md:grid-cols-2">
            <div><Label htmlFor="ad-t">Title readers see</Label><Input id="ad-t" maxLength={60} value={f.title} onChange={e => setF({ ...f, title: e.target.value })} placeholder="Deepavali sweets, 10% off" /></div>
            <div><Label htmlFor="ad-a">Advertiser</Label><Input id="ad-a" maxLength={80} value={f.advertiser} onChange={e => setF({ ...f, advertiser: e.target.value })} placeholder="Shri Durga Sweets" /></div>
            <div className="md:col-span-2"><Label htmlFor="ad-i">Ad picture (wide works best, about 1200 × 600)</Label><Input id="ad-i" type="file" accept="image/jpeg,image/png,image/webp" onChange={e => setImg(e.target.files?.[0] ?? null)} /></div>
            <div><Label htmlFor="ad-l">Link (https://, optional)</Label><Input id="ad-l" value={f.linkUrl} onChange={e => setF({ ...f, linkUrl: e.target.value })} placeholder="https://…" /></div>
            <div className="grid grid-cols-2 gap-2">
              <div><Label htmlFor="ad-p">Call</Label><Input id="ad-p" inputMode="tel" value={f.phone} onChange={e => setF({ ...f, phone: e.target.value.replace(/\D/g, "").slice(0, 10) })} placeholder="10 digits" /></div>
              <div><Label htmlFor="ad-w">WhatsApp</Label><Input id="ad-w" inputMode="tel" value={f.whatsapp} onChange={e => setF({ ...f, whatsapp: e.target.value.replace(/\D/g, "").slice(0, 10) })} placeholder="10 digits" /></div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div><Label htmlFor="ad-s">From</Label><Input id="ad-s" type="date" min={today} value={f.startsOn} onChange={e => setF({ ...f, startsOn: e.target.value })} /></div>
              <div><Label htmlFor="ad-e">Until</Label><Input id="ad-e" type="date" min={f.startsOn} value={f.endsOn} onChange={e => setF({ ...f, endsOn: e.target.value })} /></div>
            </div>
            <div className="flex items-end"><Button onClick={save} disabled={busy || f.title.trim().length < 3 || !img || (!f.linkUrl && !f.phone && !f.whatsapp)}>{busy ? "Saving…" : "Save ad"}</Button></div>
          </div>
          <p className={`mt-2 text-xs ${muted}`}>Give readers a way to respond: a link, a phone number or WhatsApp. UniteFix may take down ads that break the law or mislead readers.</p>
        </Panel>
      )}
      <Panel title="Your ads">
        {!list.data?.length ? <p className={`text-sm ${muted}`}>No ads yet.</p> : (
          <ul className="grid gap-3 md:grid-cols-2">
            {list.data.map(a => {
              const running = a.status === "active" && a.startsOn <= today && a.endsOn >= today;
              return (
                <li key={a.id} className="overflow-hidden rounded-lg border border-white/10">
                  <img src={a.imageUrl} alt={a.title} className="aspect-[2/1] w-full object-cover" />
                  <div className="space-y-1 p-3 text-sm">
                    <div className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate font-medium text-white">{a.title}</span><Chip tone={running ? "good" : a.status === "paused" ? "warn" : "muted"}>{running ? "Showing" : a.status === "paused" ? "Paused" : a.endsOn < today ? "Ended" : "Scheduled"}</Chip></div>
                    <p className={`text-xs ${muted}`}>{a.advertiser ? `${a.advertiser} · ` : ""}{fmtDay(a.startsOn)} – {fmtDay(a.endsOn)} · {a.views} seen · {a.taps} taps · {a.calls} calls</p>
                    {manage && <div className="flex gap-2 pt-1">
                      {a.status === "active" ? <Button size="sm" variant="outline" onClick={() => act(a, "pause")}>Pause</Button> : <Button size="sm" variant="outline" onClick={() => act(a, "resume")}>Resume</Button>}
                      <Button size="sm" variant="ghost" className="text-rose-300" onClick={() => act(a, "remove")}>Remove</Button>
                    </div>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </HubPage>
  );
}
