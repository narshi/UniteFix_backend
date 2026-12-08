/**
 * A partner's requests to change their payout bank account. Staff match the
 * new account against the proof, then approve (the account switches) or
 * reject (the partner sees the reason; payouts stay where they were).
 */

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, apiErrorMessage } from "@/lib/queryClient";

type Req = {
  id: number; status: "pending" | "approved" | "rejected" | "cancelled"; beneficiaryName: string; accountNumber: string; last4: string; ifsc: string;
  reason: string; checkStatus: string | null; checkNameAtBank: string | null; proofUrl: string; proofFileName: string | null;
  previousLast4: string | null; previousIfsc: string | null; decisionNote: string | null; createdAt: string; decidedAt: string | null;
};

const TONE: Record<string, string> = {
  pending: "bg-amber-100 text-amber-900 hover:bg-amber-100", approved: "bg-emerald-100 text-emerald-900 hover:bg-emerald-100",
  rejected: "bg-rose-100 text-rose-900 hover:bg-rose-100", cancelled: "",
};
const CHECK: Record<string, string> = {
  verified: "Bank confirmed the account", failed: "Bank did NOT confirm the account", manual: "Not checked automatically — match the proof",
};

export function BankChangeRequests({ partnerId }: { partnerId: number }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const key = [`/api/admin/hub/partners/${partnerId}/bank-change-requests`];
  const { data } = useQuery<Req[]>({ queryKey: key, queryFn: async () => (await apiRequest("GET", key[0])).data });
  const decide = useMutation({
    mutationFn: async (v: { id: number; decision: "approve" | "reject" }) => apiRequest("POST", `${key[0]}/${v.id}/${v.decision}`, { note }),
    onSuccess: (r: any) => {
      toast({ title: r?.message ?? "Done" }); setNote("");
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ["/api/admin/business-partners"] });
      qc.invalidateQueries({ predicate: q => String(q.queryKey[0] ?? "").startsWith("/api/admin/hub/partners") });
    },
    onError: (e) => toast({ title: "Not done", description: apiErrorMessage(e), variant: "destructive" }),
  });

  if (!data?.length) return null;
  const open = data.find(r => r.status === "pending");
  const past = data.filter(r => r.status !== "pending");

  return (
    <div className="space-y-2" data-testid="bank-change-requests">
      {open && (
        <div className="rounded-md border border-amber-300 bg-amber-50/60 p-3 space-y-2 text-sm dark:bg-amber-500/10">
          <div className="flex flex-wrap items-center gap-2"><b>Bank change requested</b><span className="text-xs text-muted-foreground">{new Date(open.createdAt).toLocaleString("en-IN")}</span></div>
          <div className="grid gap-1 sm:grid-cols-2">
            <div><span className="text-muted-foreground">From:</span> ····{open.previousLast4 ?? "—"} · {open.previousIfsc ?? "—"}</div>
            <div><span className="text-muted-foreground">To:</span> <span className="font-mono">{open.accountNumber}</span> · {open.ifsc}</div>
            <div><span className="text-muted-foreground">Account holder:</span> {open.beneficiaryName}</div>
            <div className={open.checkStatus === "failed" ? "text-rose-700" : open.checkStatus === "verified" ? "text-emerald-700" : ""}>
              {CHECK[open.checkStatus ?? "manual"] ?? open.checkStatus}{open.checkNameAtBank ? ` (name at bank: ${open.checkNameAtBank})` : ""}
            </div>
          </div>
          <div><span className="text-muted-foreground">Reason:</span> {open.reason}</div>
          <a href={open.proofUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2 text-xs">Open proof{open.proofFileName ? ` (${open.proofFileName})` : ""}</a>
          <p className="text-xs text-muted-foreground">Match the holder's name, account number and IFSC on the proof. If in doubt, call the partner on their registered number before approving.</p>
          <div className="flex flex-wrap gap-2">
            <Input className="h-8 flex-1 min-w-[240px]" placeholder="How you checked it / why you reject it" value={note} onChange={e => setNote(e.target.value)} />
            <Button size="sm" disabled={note.trim().length < 3 || decide.isPending}
              onClick={() => { if (window.confirm(`Switch ${open.beneficiaryName}'s payouts to the account ending ${open.last4}?`)) decide.mutate({ id: open.id, decision: "approve" }); }}>Approve change</Button>
            <Button size="sm" variant="ghost" disabled={note.trim().length < 3 || decide.isPending} onClick={() => decide.mutate({ id: open.id, decision: "reject" })}>Reject</Button>
          </div>
        </div>
      )}
      {past.length > 0 && (
        <ul className="text-xs text-muted-foreground space-y-1">
          {past.map(r => (
            <li key={r.id} className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" className={TONE[r.status]}>{r.status}</Badge>
              ····{r.previousLast4 ?? "—"} → ····{r.last4} · {r.ifsc} · {new Date(r.decidedAt ?? r.createdAt).toLocaleDateString("en-IN")}
              {r.decisionNote ? ` · ${r.decisionNote}` : ""}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
