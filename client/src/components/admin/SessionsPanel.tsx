/**
 * Where an account is signed in: device, place, when signed in, last active —
 * and a way to sign one device (or all of them) out. App accounts by userId,
 * website logins (staff, Partner Hub, operators) by adminUserId.
 */

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow, format } from "date-fns";
import { Smartphone, Monitor, LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, apiErrorMessage } from "@/lib/queryClient";

export interface SessionRow {
  id: number; kind: "app" | "web"; role: string | null; platform: string | null;
  device: string; ip: string | null; location: string | null;
  signedInAt: string; lastActiveAt: string;
  active: boolean; endedAt: string | null; endedReason: string | null;
}

const REASON: Record<string, string> = {
  signed_out: "signed out", ended_by_staff: "ended by staff", ended_by_user: "ended by them",
  replaced: "replaced", expired: "expired",
};

export function SessionsPanel({ who, canEnd }: { who: { userId?: number; adminUserId?: number }; canEnd: boolean }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const qs = who.userId ? `userId=${who.userId}` : `adminUserId=${who.adminUserId}`;
  const key = [`/api/admin/security/sessions?${qs}`];
  const { data, isLoading, error } = useQuery<{ data: SessionRow[] }>({ queryKey: key });
  const rows = data?.data ?? [];
  const live = rows.filter(r => r.active);

  const done = (r: any) => { qc.invalidateQueries({ queryKey: key }); toast({ title: "Done", description: r?.message }); };
  const fail = (e: Error) => toast({ title: "Could not sign out", description: apiErrorMessage(e), variant: "destructive" });
  const endOne = useMutation({
    mutationFn: async (id: number) => apiRequest("POST", `/api/admin/security/sessions/${id}/end`, {}),
    onSuccess: done, onError: fail,
  });
  const endAll = useMutation({
    mutationFn: async () => apiRequest("POST", `/api/admin/security/sessions/end-all`, who),
    onSuccess: done, onError: fail,
  });

  if (isLoading) return <p className="text-sm text-[hsl(215,20%,65%)]">Loading…</p>;
  if (error) return <p className="text-sm text-[hsl(347,77%,65%)]">{apiErrorMessage(error)}</p>;
  if (!rows.length) return <p className="text-sm text-[hsl(215,20%,65%)]">No sign-ins recorded yet. Sign-ins are recorded from now on; an app already signed in appears at its next renewal (within 15 minutes of use).</p>;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-[hsl(215,20%,75%)]">{live.length} active sign-in{live.length === 1 ? "" : "s"}</p>
        {canEnd && live.length > 0 && (
          <Button size="sm" variant="destructive" disabled={endAll.isPending}
            onClick={() => { if (confirm("Sign this account out on every device?")) endAll.mutate(); }}>
            <LogOut className="w-3.5 h-3.5 mr-1.5" /> Sign out everywhere
          </Button>
        )}
      </div>
      <div className="divide-y divide-[rgba(255,255,255,0.06)] max-h-[420px] overflow-y-auto">
        {rows.map(r => (
          <div key={r.id} className={`flex items-center gap-3 py-2.5 ${r.active ? "" : "opacity-50"}`}>
            {r.kind === "app" ? <Smartphone className="w-4 h-4 text-[hsl(215,20%,65%)] shrink-0" /> : <Monitor className="w-4 h-4 text-[hsl(215,20%,65%)] shrink-0" />}
            <div className="flex-1 min-w-0">
              <p className="text-sm text-white truncate">
                {r.device}
                {r.location ? <span className="text-[hsl(215,20%,65%)]"> · {r.location}</span> : null}
              </p>
              <p className="text-xs text-[hsl(215,20%,55%)]" title={`IP ${r.ip ?? "unknown"}`}>
                signed in {format(new Date(r.signedInAt), "d MMM yyyy, h:mm a")} · last active {formatDistanceToNow(new Date(r.lastActiveAt), { addSuffix: true })}
                {r.ip ? ` · ${r.ip}` : ""}
              </p>
            </div>
            {r.active ? (
              canEnd ? (
                <Button size="sm" variant="outline" className="h-7 text-xs" disabled={endOne.isPending} onClick={() => endOne.mutate(r.id)}>
                  Sign out
                </Button>
              ) : <Badge className="bg-[hsla(160,84%,39%,0.15)] text-[hsl(160,84%,65%)] border-[hsla(160,84%,39%,0.3)]">active</Badge>
            ) : (
              <span className="text-xs text-[hsl(215,20%,55%)]">{REASON[r.endedReason ?? ""] ?? "ended"}</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
