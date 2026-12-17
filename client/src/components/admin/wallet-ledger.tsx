/**
 * Wallet ledger — read-only, super admin only.
 *
 * The 6-hourly wallet check lists every wallet that disagrees with its ledger;
 * pick one (or type a partner id) to see its balances and every ledger row,
 * oldest first. Nothing here changes a balance.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAdminMe } from "@/lib/admin-auth";
import { BookOpen, RefreshCw } from "lucide-react";

interface Issue { code: string; severity: "critical" | "warning" | "info"; detail: string; diff?: string }
interface Report { partnerId: number; partnerName: string | null; balanceAvailable: string; balanceHold: string; issues: Issue[] }
interface V2Row {
  id: number; type: string; amount: string; sr: number | null;
  avail_before: string; avail_after: string; hold_before: string; hold_after: string;
  release_date: string | null; is_released: boolean | null; parent: number | null; description: string | null; created_at: string;
}
interface V1Row { id: number; type: string; amount: string; sr: number | null; balance_before: string; balance_after: string; description: string | null; created_at: string }

const rupees = (v: unknown) => {
  const n = Number(v ?? 0);
  return `${n < 0 ? "−" : ""}₹${Math.abs(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const day = (v: string | null) => (v ? new Date(v).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");
const sevClass: Record<Issue["severity"], string> = {
  critical: "bg-red-500/15 text-red-300 border-red-500/30",
  warning: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  info: "bg-sky-500/15 text-sky-300 border-sky-500/30",
};
const neg = (v: unknown) => (Number(v) < 0 ? "text-red-300" : "");

export function WalletLedger() {
  const { isSuperAdmin } = useAdminMe();
  const [typed, setTyped] = useState("");
  const [pid, setPid] = useState<number | null>(null);

  const recon = useQuery<any>({ queryKey: ["/api/admin/security/wallet-recon"], enabled: !!isSuperAdmin, retry: false });
  const ledger = useQuery<any>({
    queryKey: [`/api/admin/security/wallet-ledger?partnerId=${pid}`],
    enabled: !!isSuperAdmin && pid != null, retry: false,
  });

  if (!isSuperAdmin) return null;

  const r = recon.data?.data;
  const flagged: Report[] = r?.reports ?? [];
  const mine = flagged.find(x => x.partnerId === pid);
  const d = ledger.data?.data;
  const open = () => { const n = Number(typed.trim()); if (Number.isInteger(n) && n > 0) setPid(n); };

  return (
    <Card className="glass-card border-[rgba(255,255,255,0.08)] relative z-10 mb-6" data-testid="wallet-ledger">
      <CardHeader className="border-b border-[rgba(255,255,255,0.06)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle className="text-xl text-white flex items-center gap-2"><BookOpen className="w-5 h-5" /> Wallet ledger <span className="text-xs font-normal text-[hsl(215,20%,60%)]">read-only</span></CardTitle>
          <Button variant="outline" size="sm" onClick={() => { recon.refetch(); if (pid) ledger.refetch(); }} disabled={recon.isFetching}>
            <RefreshCw className={`w-4 h-4 mr-1 ${recon.isFetching ? "animate-spin" : ""}`} /> Re-check
          </Button>
        </div>
        {r && (
          <p className="text-sm text-[hsl(215,20%,65%)]">
            {r.walletsChecked} wallets checked · {r.clean} clean · {flagged.length} flagged
            {r.totalHoldDrift ? <> · unexplained held money {rupees(r.totalHoldDrift)}</> : null}
          </p>
        )}
        {recon.isError && <p className="text-sm text-red-300">Wallet check could not load.</p>}
      </CardHeader>
      <CardContent className="pt-4 space-y-4">
        {flagged.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {flagged.map(f => {
              const worst = f.issues.some(i => i.severity === "critical") ? "critical" : f.issues.some(i => i.severity === "warning") ? "warning" : "info";
              return (
                <button key={f.partnerId} onClick={() => { setPid(f.partnerId); setTyped(String(f.partnerId)); }}
                  className={`text-left rounded-lg border px-3 py-1.5 text-sm transition ${sevClass[worst]} ${pid === f.partnerId ? "ring-2 ring-white/40" : ""}`}>
                  #{f.partnerId} {f.partnerName?.trim() || "—"}
                  <span className="block text-[11px] opacity-80">{f.issues.map(i => i.code.replace(/_/g, " ").toLowerCase()).join(" · ")}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="flex gap-2 max-w-xs">
          <Input inputMode="numeric" placeholder="Partner id" value={typed}
            onChange={e => setTyped(e.target.value.replace(/\D/g, ""))} onKeyDown={e => e.key === "Enter" && open()} />
          <Button onClick={open} disabled={!typed}>Open</Button>
        </div>

        {pid != null && ledger.isLoading && <p className="text-sm text-[hsl(215,20%,65%)]">Loading…</p>}
        {pid != null && ledger.isError && <p className="text-sm text-red-300">{String((ledger.error as Error)?.message ?? "").startsWith("404") ? `No wallet for partner #${pid}.` : "Ledger could not load."}</p>}

        {d && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-6 text-sm">
              <div><div className="text-[hsl(215,20%,60%)]">Partner</div><div className="text-white font-medium">#{d.wallet.partner_id} {d.wallet.full_name?.trim() || "—"}</div></div>
              <div><div className="text-[hsl(215,20%,60%)]">Available</div><div className={`text-white font-medium ${neg(d.wallet.balance_available)}`}>{rupees(d.wallet.balance_available)}</div></div>
              <div><div className="text-[hsl(215,20%,60%)]">Held</div><div className="text-white font-medium">{rupees(d.wallet.balance_hold)}</div></div>
              <div><div className="text-[hsl(215,20%,60%)]">Total earned</div><div className="text-white font-medium">{rupees(d.wallet.total_earned)}</div></div>
            </div>

            {mine && (
              <ul className="space-y-1">
                {mine.issues.map((i, k) => (
                  <li key={k} className="text-sm flex gap-2 items-start">
                    <Badge variant="outline" className={sevClass[i.severity]}>{i.severity}</Badge>
                    <span className="text-[hsl(215,20%,80%)]">{i.detail}{i.diff ? ` (${i.diff})` : ""}</span>
                  </li>
                ))}
              </ul>
            )}
            {!mine && r && <p className="text-sm text-emerald-300">This wallet agrees with its ledger.</p>}

            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-[hsl(215,20%,60%)] text-left">
                  <tr className="border-b border-white/10">
                    <th className="py-2 pr-3">#</th><th className="pr-3">Date</th><th className="pr-3">Type</th><th className="pr-3 text-right">Amount</th>
                    <th className="pr-3">Booking</th><th className="pr-3 text-right">Available</th><th className="pr-3 text-right">Held</th>
                    <th className="pr-3">Release</th><th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  {d.v2.length === 0 && <tr><td colSpan={9} className="py-3 text-[hsl(215,20%,60%)]">No entries.</td></tr>}
                  {d.v2.map((t: V2Row) => (
                    <tr key={t.id} className="border-b border-white/5 align-top text-[hsl(215,20%,85%)]">
                      <td className="py-1.5 pr-3 text-[hsl(215,20%,55%)]">{t.id}</td>
                      <td className="pr-3 whitespace-nowrap">{day(t.created_at)}</td>
                      <td className="pr-3 whitespace-nowrap">{t.type.replace(/_/g, " ")}</td>
                      <td className="pr-3 text-right whitespace-nowrap">{rupees(t.amount)}</td>
                      <td className="pr-3">{t.sr ?? "—"}</td>
                      <td className="pr-3 text-right whitespace-nowrap"><span className={neg(t.avail_before)}>{rupees(t.avail_before)}</span> → <span className={neg(t.avail_after)}>{rupees(t.avail_after)}</span></td>
                      <td className="pr-3 text-right whitespace-nowrap">{rupees(t.hold_before)} → {rupees(t.hold_after)}</td>
                      <td className="pr-3 whitespace-nowrap">{t.type === "hold_credit" ? (t.is_released ? "released" : `due ${day(t.release_date)}`) : t.parent ? `of #${t.parent}` : ""}</td>
                      <td className="text-[hsl(215,20%,70%)]">{t.description ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {d.v1.length > 0 && (
              <details className="text-sm">
                <summary className="cursor-pointer text-[hsl(215,20%,65%)]">Older ledger (v1): {d.v1.length} entr{d.v1.length === 1 ? "y" : "ies"}. Earnings and top-ups; the partner's app does not show these.</summary>
                <table className="w-full mt-2">
                  <tbody>
                    {d.v1.map((t: V1Row) => (
                      <tr key={t.id} className="border-b border-white/5 text-[hsl(215,20%,80%)]">
                        <td className="py-1 pr-3 text-[hsl(215,20%,55%)]">{t.id}</td>
                        <td className="pr-3 whitespace-nowrap">{day(t.created_at)}</td>
                        <td className="pr-3">{t.type}</td>
                        <td className={`pr-3 text-right whitespace-nowrap ${neg(t.amount)}`}>{rupees(t.amount)}</td>
                        <td className="pr-3 text-right whitespace-nowrap">{rupees(t.balance_before)} → {rupees(t.balance_after)}</td>
                        <td className="text-[hsl(215,20%,70%)]">{t.description ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
