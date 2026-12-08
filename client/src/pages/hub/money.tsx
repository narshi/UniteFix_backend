/**
 * Money — what UniteFix owes this business and what it owes UniteFix, never
 * netted on screen; the next settlement and how an offset would apply; every
 * settlement with its statement; UniteFix's fee invoices; the full statement.
 */

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { apiRequest, apiErrorMessage } from "@/lib/queryClient";
import { inr, openAuthedPdf } from "@/lib/hub";
import { HubPage, Panel, Chip, Empty, Stat } from "@/components/hub/ui";

type Money = {
  owedToYou: number; youOwe: number; nextPayout: number; offsetNext: number;
  credit: { limit: number; outstanding: number; available: number };
  lines: Array<{ id: string; source: "b2b" | "ftth"; entryType: string; amount: number; description: string | null; createdAt: string }>;
  settlements: Array<{ id: number; runCode: string; status: string; payout: number; offset: number; method: string | null; payoutReference: string | null; createdAt: string; paidAt: string | null }>;
  feeInvoices: Array<{ id: number; number: string; periodFrom: string | null; total: number; issuedAt: string }>;
};

const ENTRY: Record<string, string> = {
  order_invoice: "Parts order", payment_received: "Payment received", credit_note: "Credit note", refund: "Refund", adjustment: "Adjustment",
  settlement_paid: "Settlement", settlement_received: "Settlement received", fee_charge: "UniteFix fee", settlement_offset: "Offset against earnings",
  recharge_collected: "Recharge collected for you", platform_fee: "Convenience fee (customer)", lead_fee: "Lead fee",
  service_value: "Field job value", cash_collected: "Cash your technician collected",
  marketplace_sale: "Store sale", marketplace_commission: "Store commission (with GST)", tcs: "GST TCS (claim in GSTR-3B)", tds: "TDS u/s 194-O (see 26AS)",
  online_collection: "Paid online by your customer", gateway_fee: "Online collection fee (with GST)", store_penalty: "Store penalty", booking_commission: "Booking commission (with GST)",
};

type Payouts = {
  settings: { schedule: string; scheduleLabel: string; nextDue: string | null; onHold: boolean; holdReason: string | null };
  owed: number; bankReady: boolean; bankLast4: string | null; openRequest: { id: number; at: string } | null;
};

/** When UniteFix pays this partner (set by UniteFix), and asking to be paid now. */
function PayoutCard() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const { data: p } = useQuery<Payouts>({ queryKey: ["/api/hub/payouts"], queryFn: async () => (await apiRequest("GET", "/api/hub/payouts")).data });
  const ask = useMutation({
    mutationFn: async () => apiRequest("POST", "/api/hub/payouts/request", { note: note.trim() || undefined }),
    onSuccess: (r: any) => { toast({ title: r?.message ?? "Request sent" }); setNote(""); qc.invalidateQueries({ queryKey: ["/api/hub/payouts"] }); qc.invalidateQueries({ queryKey: ["/api/hub/money"] }); },
    onError: (e) => toast({ title: "Not sent", description: apiErrorMessage(e), variant: "destructive" }),
  });
  if (!p) return null;
  const blocked = p.settings.onHold ? `Payouts are on hold: ${p.settings.holdReason ?? "contact UniteFix"}.` : !p.bankReady ? "Your bank account is not verified yet." : p.owed <= 0 ? "Nothing is due to you right now." : p.openRequest ? "Your request is with UniteFix." : null;
  return (
    <Panel title="Payouts">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="text-white">{p.settings.scheduleLabel}</span>
        {p.settings.nextDue && <span className="text-[hsl(215,20%,65%)]">· next on {new Date(p.settings.nextDue).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</span>}
        {p.bankLast4 && <span className="text-[hsl(215,20%,65%)]">· to your account ending {p.bankLast4}</span>}
        {p.openRequest && <Chip tone="warn">Requested</Chip>}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Note for UniteFix (optional)" className="h-9 min-w-[220px] flex-1 rounded-md border border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.03)] px-3 text-sm text-white" disabled={!!blocked} />
        <Button disabled={!!blocked || ask.isPending} onClick={() => ask.mutate()}>Ask to be paid {inr(p.owed)} now</Button>
      </div>
      {blocked && <p className="mt-2 text-xs text-[hsl(215,20%,60%)]">{blocked}</p>}
    </Panel>
  );
}

type BankInfo = {
  current: { beneficiaryName: string | null; last4: string; ifsc: string | null; status: string; verifiedAt: string | null } | null;
  requests: Array<{ id: number; status: "pending" | "approved" | "rejected" | "cancelled"; beneficiaryName: string; last4: string; ifsc: string; reason: string; checkStatus: string | null; decisionNote: string | null; createdAt: string; decidedAt: string | null }>;
  canRequest: boolean;
};

const field = "h-9 w-full rounded-md border border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.03)] px-3 text-sm text-white";

/**
 * Where settlements are paid, and asking UniteFix to change it. The account
 * only switches once UniteFix checks the proof — a stolen password cannot
 * redirect a payout.
 */
function BankCard() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { data: b } = useQuery<BankInfo>({ queryKey: ["/api/hub/bank"], queryFn: async () => (await apiRequest("GET", "/api/hub/bank")).data });
  const empty = { beneficiaryName: "", accountNumber: "", confirmAccountNumber: "", ifsc: "", reason: "" };
  const [form, setForm] = useState(empty);
  const [proof, setProof] = useState<File | null>(null);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["/api/hub/bank"] }); qc.invalidateQueries({ queryKey: ["/api/hub/payouts"] }); };

  const send = async () => {
    if (!proof) return;
    setSending(true);
    try {
      const fd = new FormData();
      Object.entries(form).forEach(([k, v]) => fd.append(k, v));
      fd.append("proof", proof);
      const res = await fetch("/api/hub/bank/change-requests", { method: "POST", headers: { Authorization: `Bearer ${localStorage.getItem("adminToken") ?? ""}` }, body: fd });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.message ?? `Request failed (${res.status})`);
      toast({ title: "Request sent", description: body?.message });
      setForm(empty); setProof(null); setOpen(false); refresh();
    } catch (e: any) {
      toast({ title: "Not sent", description: e?.message ?? "Try again.", variant: "destructive" });
    } finally { setSending(false); }
  };
  const cancel = useMutation({
    mutationFn: async (id: number) => apiRequest("POST", `/api/hub/bank/change-requests/${id}/cancel`),
    onSuccess: () => { toast({ title: "Request cancelled" }); refresh(); },
    onError: (e) => toast({ title: "Not cancelled", description: apiErrorMessage(e), variant: "destructive" }),
  });

  if (!b) return null;
  const pending = b.requests.find(r => r.status === "pending");
  const last = b.requests.find(r => r.status !== "pending");
  const digitsOk = /^\d{9,18}$/.test(form.accountNumber.replace(/\s+/g, ""));
  const same = form.accountNumber.replace(/\s+/g, "") === form.confirmAccountNumber.replace(/\s+/g, "");
  const ready = form.beneficiaryName.trim().length >= 3 && digitsOk && same && /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(form.ifsc.trim()) && form.reason.trim().length >= 5 && !!proof;

  return (
    <Panel title="Bank account">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {b.current ? (
          <>
            <span className="text-white">{b.current.beneficiaryName ?? "—"}</span>
            <span className="text-[hsl(215,20%,70%)]">A/c ending {b.current.last4} · {b.current.ifsc}</span>
            <Chip tone={b.current.status === "verified" ? "good" : b.current.status === "failed" ? "bad" : "warn"}>{b.current.status}</Chip>
          </>
        ) : <span className="text-[hsl(215,20%,65%)]">No bank account on file.</span>}
        {b.canRequest && !pending && !open && (
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => setOpen(true)}>Request a change</Button>
        )}
      </div>

      {pending && (
        <div className="mt-3 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone="warn">Change requested</Chip>
            <span className="text-white">to A/c ending {pending.last4} · {pending.ifsc}</span>
            <span className="text-xs text-[hsl(215,20%,60%)]">on {new Date(pending.createdAt).toLocaleDateString("en-IN")}</span>
            {b.canRequest && <Button size="sm" variant="ghost" className="ml-auto" disabled={cancel.isPending} onClick={() => cancel.mutate(pending.id)}>Cancel request</Button>}
          </div>
          <p className="mt-1 text-xs text-[hsl(215,20%,65%)]">UniteFix is checking your proof. Until it is approved, payouts keep going to your current account.</p>
        </div>
      )}
      {!pending && last && last.status !== "cancelled" && (
        <p className={`mt-2 text-xs ${last.status === "rejected" ? "text-rose-300" : "text-[hsl(215,20%,60%)]"}`}>
          Your last request (to A/c ending {last.last4}) was {last.status}{last.decidedAt ? ` on ${new Date(last.decidedAt).toLocaleDateString("en-IN")}` : ""}{last.status === "rejected" && last.decisionNote ? `: ${last.decisionNote}` : "."}
        </p>
      )}
      {!b.canRequest && <p className="mt-2 text-xs text-[hsl(215,20%,60%)]">Only the business owner can ask to change the bank account.</p>}

      {open && (
        <div className="mt-3 space-y-2" data-testid="bank-change-form">
          <p className="text-xs text-[hsl(215,20%,65%)]">The new account should be in your business's name. UniteFix checks it against the proof before switching your payouts.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <input aria-label="Account holder name" className={field} placeholder="Account holder name (as the bank has it)" value={form.beneficiaryName} onChange={e => setForm({ ...form, beneficiaryName: e.target.value })} />
            <input aria-label="IFSC" className={field} placeholder="IFSC, e.g. SBIN0001234" value={form.ifsc} onChange={e => setForm({ ...form, ifsc: e.target.value.toUpperCase() })} maxLength={11} />
            <input aria-label="New account number" className={field} placeholder="New account number" inputMode="numeric" value={form.accountNumber} onChange={e => setForm({ ...form, accountNumber: e.target.value })} />
            <input aria-label="Confirm account number" className={field} placeholder="Type the account number again" inputMode="numeric" value={form.confirmAccountNumber} onChange={e => setForm({ ...form, confirmAccountNumber: e.target.value })} onPaste={e => e.preventDefault()} />
          </div>
          {form.confirmAccountNumber && !same && <p className="text-xs text-rose-300">The account numbers do not match.</p>}
          <input aria-label="Reason" className={field} placeholder="Why it is changing (e.g. moved to our new current account)" value={form.reason} maxLength={500} onChange={e => setForm({ ...form, reason: e.target.value })} />
          <label className="block text-xs text-[hsl(215,20%,70%)]">
            Proof of the new account — cancelled cheque, passbook front page or a recent bank statement (PDF or photo, up to 8 MB)
            <input aria-label="Proof" type="file" accept="application/pdf,image/*" className="mt-1 block text-sm text-white" onChange={e => setProof(e.target.files?.[0] ?? null)} />
          </label>
          <div className="flex gap-2">
            <Button disabled={!ready || sending} onClick={send}>{sending ? "Sending…" : "Send request"}</Button>
            <Button variant="ghost" onClick={() => { setOpen(false); setForm(empty); setProof(null); }}>Cancel</Button>
          </div>
        </div>
      )}
    </Panel>
  );
}

export default function HubMoney() {
  const { toast } = useToast();
  const { data: m, isLoading } = useQuery<Money>({ queryKey: ["/api/hub/money"], queryFn: async () => (await apiRequest("GET", "/api/hub/money")).data });
  const pdf = (url: string) => openAuthedPdf(url).catch(e => toast({ title: "Could not open", description: apiErrorMessage(e), variant: "destructive" }));

  if (isLoading || !m) return <HubPage title="Money"><p className="text-sm text-[hsl(215,20%,65%)]">Loading…</p></HubPage>;

  return (
    <HubPage title="Money" subtitle="Two balances, shown separately. At settlement, anything you owe for parts is taken from what UniteFix owes you — on its own line — and the rest is paid to your bank.">
      <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
        <Stat label="UniteFix owes you" value={inr(m.owedToYou)} />
        <Stat label="You owe UniteFix" value={inr(m.youOwe)} hint={m.credit.limit > 0 ? `${inr(m.credit.available)} of ${inr(m.credit.limit)} credit free` : "Prepaid account"} />
        <Stat label="Next settlement" value={inr(m.nextPayout)} hint={m.offsetNext > 0 ? `after ${inr(m.offsetNext)} offset` : "paid weekly"} />
        <Stat label="Settlements so far" value={m.settlements.filter(s => s.status === "paid").length} />
      </div>

      <PayoutCard />

      <BankCard />

      <Panel title="Settlements">
        {m.settlements.length === 0 ? <Empty icon="account_balance" title="No settlements yet" /> : (
          <ul className="divide-y divide-[rgba(255,255,255,0.06)] text-sm">
            {m.settlements.map(s => (
              <li key={s.id} className="flex flex-wrap items-center gap-3 py-2">
                <span className="font-mono text-white">{s.runCode}</span>
                <Chip tone={s.status === "paid" ? "good" : s.status === "failed" ? "bad" : s.status === "cancelled" ? "muted" : "warn"}>{s.status}</Chip>
                <span className="text-[hsl(215,20%,70%)]">{inr(s.payout)} paid{s.offset > 0 ? ` · ${inr(s.offset)} offset` : ""}{s.payoutReference ? ` · ref ${s.payoutReference}` : ""}</span>
                <span className="ml-auto text-xs text-[hsl(215,20%,55%)]">{new Date(s.paidAt ?? s.createdAt).toLocaleDateString("en-IN")}</span>
                <Button size="sm" variant="ghost" onClick={() => pdf(`/api/hub/settlements/${s.id}/pdf`)}>Statement</Button>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="UniteFix fee invoices">
        {m.feeInvoices.length === 0 ? <p className="text-sm text-[hsl(215,20%,60%)]">Issued at the start of each month for the month before, when there are fees.</p> : (
          <ul className="divide-y divide-[rgba(255,255,255,0.06)] text-sm">
            {m.feeInvoices.map(d => (
              <li key={d.id} className="flex items-center gap-3 py-2"><span className="font-mono text-white">{d.number}</span><span className="text-[hsl(215,20%,70%)]">{d.periodFrom?.slice(0, 7)}</span><span className="ml-auto tabular-nums text-white">{inr(d.total)}</span><Button size="sm" variant="ghost" onClick={() => pdf(`/api/hub/tax-documents/${d.id}/pdf`)}>PDF</Button></li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="Statement">
        {m.lines.length === 0 ? <Empty icon="list_alt" title="No entries yet" /> : (
          <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-sm">
            <thead><tr className="text-left text-[11px] uppercase tracking-wider text-[hsl(215,20%,55%)]"><th className="py-2">Date</th><th>Account</th><th>Entry</th><th className="text-right">Amount</th></tr></thead>
            <tbody className="divide-y divide-[rgba(255,255,255,0.06)]">{m.lines.map(l => (
              <tr key={l.id}>
                <td className="py-2 text-[hsl(215,20%,70%)] whitespace-nowrap">{new Date(l.createdAt).toLocaleDateString("en-IN")}</td>
                <td><Chip tone={l.source === "ftth" ? "info" : "muted"}>{l.source === "ftth" ? "Broadband" : "Parts & fees"}</Chip></td>
                <td className="text-white">{ENTRY[l.entryType] ?? l.entryType}<span className="block text-xs text-[hsl(215,20%,55%)]">{l.description}</span></td>
                {/* Statement convention: positive = you owe UniteFix. Shown from your side. */}
                <td className={`text-right tabular-nums ${l.amount > 0 ? "text-rose-300" : l.amount < 0 ? "text-emerald-300" : "text-[hsl(215,20%,60%)]"}`}>{l.amount > 0 ? "−" : l.amount < 0 ? "+" : ""}{inr(Math.abs(l.amount))}</td>
              </tr>
            ))}</tbody></table></div>
        )}
        <p className="mt-2 text-xs text-[hsl(215,20%,55%)]">+ is money coming to you; − is money you owe.</p>
      </Panel>
    </HubPage>
  );
}
