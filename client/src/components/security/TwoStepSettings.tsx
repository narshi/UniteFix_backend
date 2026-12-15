/**
 * "Two-step login" for the signed-in person (staff sidebar and Partner Hub):
 * see whether it's on, turn it on, get new backup codes, turn it off.
 */

import { useEffect, useState } from "react";
import { format } from "date-fns";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { twoStepCall } from "@/lib/two-step";
import { TwoStepSetup, BackupCodes } from "./TwoStepSetup";

interface Status { enabled: boolean; enabledAt: string | null; backupCodesLeft: number; required: boolean; requiredFrom?: string | null; isPartner?: boolean }
type Mode = "view" | "setup" | "codes" | "renew" | "off";

/** `onChanged`: called after each status load, so a parent (the Hub) can react when two-step is switched on or off. */
export function TwoStepSettings({ onChanged }: { onChanged?: (s: Status) => void } = {}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [mode, setMode] = useState<Mode>("view");
  const [codes, setCodes] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => twoStepCall("/api/admin/auth/mfa/status", {}, "GET").then(r => { if (r.ok) { setStatus(r.body.data); onChanged?.(r.body.data); } else setError(r.body?.message ?? "Could not load."); });
  useEffect(() => { load(); }, []);

  const withCode = async (path: string, after: (body: any) => void) => {
    setBusy(true); setError(null);
    const r = await twoStepCall(path, { code });
    setBusy(false); setCode("");
    if (r.ok) after(r.body); else setError(r.body?.message ?? "That code is not right.");
  };

  if (!status) return <p className="text-sm text-[hsl(215,20%,65%)]">{error ?? "Loading…"}</p>;

  if (mode === "setup") return <TwoStepSetup onEnabled={(b) => { setCodes(b.backupCodes ?? []); setMode("codes"); }} />;
  if (mode === "codes") return <BackupCodes codes={codes} doneLabel="Done" onDone={() => { setMode("view"); load(); }} />;

  const codeForm = (label: string, path: string, after: (b: any) => void, danger = false) => (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); withCode(path, after); }}>
      <p className="text-sm text-[hsl(215,20%,75%)]">Enter the code from your authenticator app to confirm.</p>
      <Input value={code} onChange={e => setCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code"
        placeholder="123456" autoFocus className="text-center text-xl tracking-[0.4em] bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
      {error && <p className="text-sm text-[hsl(347,77%,65%)]">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" variant={danger ? "destructive" : "default"} disabled={busy || code.length !== 6}>{label}</Button>
        <Button type="button" variant="ghost" onClick={() => { setMode("view"); setError(null); setCode(""); }}>Cancel</Button>
      </div>
    </form>
  );
  if (mode === "renew") return codeForm("Make new backup codes", "/api/admin/auth/mfa/backup-codes", (b) => { setCodes(b.backupCodes ?? []); setMode("codes"); });
  if (mode === "off") return codeForm("Turn off two-step login", "/api/admin/auth/mfa/disable", () => { setMode("view"); load(); }, true);

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <ShieldCheck className={`w-6 h-6 shrink-0 ${status.enabled ? "text-[hsl(160,84%,55%)]" : "text-[hsl(215,20%,55%)]"}`} />
        <div className="text-sm text-[hsl(215,20%,75%)]">
          {status.enabled ? (
            <>
              <p className="text-white font-medium">Two-step login is on</p>
              <p>Since {status.enabledAt ? format(new Date(status.enabledAt), "d MMM yyyy") : "—"} · {status.backupCodesLeft} backup code{status.backupCodesLeft === 1 ? "" : "s"} left</p>
            </>
          ) : (
            <>
              <p className="text-white font-medium">Two-step login is off</p>
              <p>{status.required
                ? "It's required for your account. Turn it on now."
                : "Protect this login: after your password, you'll also enter a code from your phone. Someone who learns your password still can't get in."}</p>
            </>
          )}
        </div>
      </div>
      {error && <p className="text-sm text-[hsl(347,77%,65%)]">{error}</p>}
      {status.enabled ? (
        <div className="flex gap-2 flex-wrap">
          <Button variant="outline" onClick={() => setMode("renew")}>New backup codes</Button>
          {!status.required && <Button variant="ghost" className="text-[hsl(347,77%,65%)]" onClick={() => setMode("off")}>Turn off</Button>}
        </div>
      ) : (
        <Button onClick={() => setMode("setup")}>Turn on two-step login</Button>
      )}
      {status.enabled && status.required && (
        <p className="text-xs text-[hsl(215,20%,55%)]">Required for your account. New phone? Ask a super admin to reset it, then set it up again.</p>
      )}
    </div>
  );
}
