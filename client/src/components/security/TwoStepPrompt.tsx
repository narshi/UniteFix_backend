/**
 * Mounted once at the root of the dashboard and the Partner Hub. When a
 * sensitive action (payout approval, bank-change decision, database console)
 * answers "enter your code", apiRequest asks this dialog; on a right code the
 * action is retried automatically.
 */

import { useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { registerStepUpAsker, twoStepCall } from "@/lib/two-step";

export function TwoStepPrompt() {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  useEffect(() => {
    registerStepUpAsker(() => new Promise<boolean>(resolve => {
      resolver.current?.(false);
      resolver.current = resolve;
      setCode(""); setError(null); setOpen(true);
    }));
    return () => registerStepUpAsker(null);
  }, []);

  const finish = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOpen(false);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    const r = await twoStepCall("/api/admin/auth/mfa/step-up", { code }).catch(() => null);
    setBusy(false);
    if (r?.ok) finish(true);
    else { setError(r?.body?.message ?? "That code is not right."); setCode(""); }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) finish(false); }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Confirm it's you</DialogTitle>
          <DialogDescription>This action needs a code from your authenticator app. You won't be asked again for 10 minutes.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <Input value={code} onChange={e => setCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))} inputMode="numeric"
            autoComplete="one-time-code" placeholder="123456" autoFocus className="text-center text-2xl tracking-[0.4em] h-14" />
          {error && <p className="text-sm text-[hsl(347,77%,65%)]">{error}</p>}
          <Button type="submit" className="w-full" disabled={busy || code.length !== 6}>{busy ? "Checking…" : "Confirm"}</Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
