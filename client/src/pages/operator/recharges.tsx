/**
 * Recharge history — every recharge customers paid in the app, with the
 * operator's receipt (tax invoice / bill of supply, in its own series) to
 * download for each.
 *
 * Scoped server-side by the token's operatorId.
 */

import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LIVE } from "@/lib/live";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { downloadAdminFile } from "@/lib/admin-auth";
import { format } from "date-fns";
import { Download, Loader2, ReceiptText } from "lucide-react";
import { ListSearch, useListSearch } from "@/components/admin/ListSearch";

interface RechargeRow {
  id: number;
  planName: string;
  speedMbps: number;
  durationLabel: string;
  youReceive: number;
  customerPaid: number;
  status: "pending" | "success" | "failed" | "refunded";
  periodStart: string | null;
  periodEnd: string | null;
  fulfilledAt: string | null;
  paidAt: string | null;
  ispConnectionId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  receiptNumber: string | null;
}

const inr = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const monthKey = (iso: string) => format(new Date(iso), "yyyy-MM");

export default function OperatorRecharges() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [month, setMonth] = useState("all");
  const [busy, setBusy] = useState<number | null>(null);

  const { data, isLoading } = useQuery<{ data: RechargeRow[] }>({ queryKey: ["/api/ftth/admin/recharges"], ...LIVE });
  // Completed recharges: paid, or paid and later refunded (kept for the record).
  const completed = useMemo(() => (data?.data ?? []).filter(r => r.status === "success" || r.status === "refunded"), [data]);
  const months = useMemo(() => Array.from(new Set(completed.filter(r => r.paidAt).map(r => monthKey(r.paidAt!)))).sort().reverse(), [completed]);
  const inMonth = useMemo(() => month === "all" ? completed : completed.filter(r => r.paidAt && monthKey(r.paidAt) === month), [completed, month]);
  const search = useListSearch(inMonth, r => [r.customerName, r.ispConnectionId, r.customerPhone, r.planName, r.receiptNumber]);
  const rows = search.filtered;
  const totals = useMemo(() => rows.filter(r => r.status === "success").reduce((a, r) => ({ n: a.n + 1, paid: a.paid + r.customerPaid, you: a.you + r.youReceive }), { n: 0, paid: 0, you: 0 }), [rows]);

  const download = async (r: RechargeRow) => {
    setBusy(r.id);
    try {
      await downloadAdminFile(`/api/ftth/admin/recharges/${r.id}/receipt`, `receipt-${r.id}.pdf`);
      if (!r.receiptNumber) queryClient.invalidateQueries({ queryKey: ["/api/ftth/admin/recharges"] });
    } catch (e: any) {
      const msg = String(e?.message ?? "");
      let text = "Could not download the receipt. Try again.";
      try { text = JSON.parse(msg.slice(msg.indexOf("{"))).message ?? text; } catch { /* not JSON */ }
      toast({ title: "Receipt not available", description: text, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white">Recharge history</h1>
        <p className="text-sm text-[hsl(215,20%,65%)] mt-1">
          Every recharge your customers paid in the UniteFix app. Download the receipt for any recharge and share it with the customer —
          it is issued in your business name, in your own invoice series.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Recharges" value={String(totals.n)} />
        <Stat label="Customers paid" value={inr(totals.paid)} />
        <Stat label="You receive" value={inr(totals.you)} />
      </div>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle className="text-base">Completed recharges</CardTitle>
            <select
              aria-label="Month"
              value={month}
              onChange={e => setMonth(e.target.value)}
              className="rounded-lg bg-transparent border border-[rgba(255,255,255,0.12)] text-sm text-white px-3 py-1.5"
            >
              <option value="all" className="bg-[hsl(222,47%,11%)]">All months</option>
              {months.map(m => (
                <option key={m} value={m} className="bg-[hsl(222,47%,11%)]">{format(new Date(`${m}-01T00:00:00`), "MMMM yyyy")}</option>
              ))}
            </select>
          </div>
          <ListSearch value={search.q} onChange={search.setQ} placeholder="Customer, customer ID, phone, plan, receipt no…" className="mt-3 max-w-sm" />
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="text-sm text-[hsl(215,20%,55%)] flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</p>
          ) : rows.length === 0 ? (
            <p className="text-sm text-[hsl(215,20%,55%)]">
              {search.active ? `No recharge matches "${search.q}".` : completed.length ? "No recharges in this month." : "No recharges yet — they appear here as customers pay in the app."}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="recharge-history">
              {rows.map(r => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-[rgba(255,255,255,0.06)]">
                  <div className="min-w-0 flex-1">
                    <p className="text-white font-medium flex flex-wrap items-center gap-2">
                      {r.customerName || "Customer"}
                      <span className="text-[hsl(215,20%,65%)] font-normal text-sm">{r.ispConnectionId ?? "—"}</span>
                      {r.status === "refunded" && <Badge className="bg-red-500/15 text-red-300 border-red-500/30">Refunded</Badge>}
                      {r.status === "success" && !r.fulfilledAt && <Badge className="bg-amber-500/15 text-amber-300 border-amber-500/30">To apply</Badge>}
                    </p>
                    <p className="text-xs text-[hsl(215,20%,55%)] mt-0.5">
                      {r.planName} · {r.speedMbps} Mbps · {r.durationLabel}
                      {r.periodEnd ? ` · valid till ${format(new Date(r.periodEnd), "d MMM yyyy, h:mm a")}` : ""}
                    </p>
                    <p className="text-xs text-[hsl(215,20%,55%)] mt-0.5">
                      {r.paidAt ? `Paid ${format(new Date(r.paidAt), "d MMM yyyy, h:mm a")} · ` : ""}
                      Customer paid {inr(r.customerPaid)} · {inr(r.youReceive)} to you
                      {r.receiptNumber ? ` · Receipt ${r.receiptNumber}` : ""}
                    </p>
                  </div>
                  {r.status === "success" && (
                    <Button size="sm" variant="outline" disabled={busy === r.id} onClick={() => download(r)} aria-label={`Download receipt for recharge ${r.id}`}>
                      {busy === r.id ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <Download className="w-4 h-4 mr-1.5" />}
                      Receipt
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <p className="text-xs text-[hsl(215,20%,55%)] flex items-start gap-2">
        <ReceiptText className="w-4 h-4 shrink-0 mt-0.5" />
        The receipt covers the plan and add-ons — your supply to the customer. If you are registered under GST it is a tax invoice with
        the GST inside your plan price; otherwise a bill of supply. UniteFix's convenience fee is UniteFix's own charge and is not on it.
      </p>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-[rgba(255,255,255,0.06)] p-4">
      <p className="text-xs text-[hsl(215,20%,55%)]">{label}</p>
      <p className="text-xl font-semibold text-white mt-1">{value}</p>
    </div>
  );
}
