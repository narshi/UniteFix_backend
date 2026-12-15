/**
 * Partner Hub two-step login: the notice before the date, the setup screen after.
 *
 *  - Required now and not set up: a full-page setup screen instead of the Hub
 *    (the server refuses every other Hub call meanwhile: MFA_SETUP_REQUIRED).
 *  - Required from a date ahead (PARTNER_MFA_FROM, partners with payouts to a
 *    bank account or UPI): an amber banner with the date and "Set up now".
 *  - Otherwise, a partner without it: a quiet, dismissible "optional" note.
 *
 * Website logins only. The owner's UniteFix app signs in with the phone
 * number and is not affected.
 */

import { useEffect, useState, type ReactNode } from "react";
import { format } from "date-fns";
import { useQueryClient } from "@tanstack/react-query";
import { twoStepCall } from "@/lib/two-step";
import { signOut } from "@/lib/hub";
import { TwoStepSettings } from "@/components/security/TwoStepSettings";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface Status { enabled: boolean; required: boolean; requiredFrom?: string | null; isPartner?: boolean }
const DISMISS_KEY = "hub-two-step-optional-dismissed";

const Icon = ({ name, className = "" }: { name: string; className?: string }) => (
  <span className={`material-icons ${className}`} style={{ fontFamily: "Material Icons" }} aria-hidden="true">{name}</span>
);

const HOW = "After your password, you'll also enter a 6-digit code from an authenticator app on your phone (Google Authenticator or Microsoft Authenticator, both free). Someone who learns your password still can't get in, or change where your payouts go.";

export function useTwoStepStatus() {
  const [status, setStatus] = useState<Status | null>(null);
  const load = () => twoStepCall("/api/admin/auth/mfa/status", {}, "GET").then(r => { if (r.ok) setStatus(r.body.data); });
  useEffect(() => { load(); }, []);
  return { status, setStatus, reload: load };
}

/** The full-page setup step: shown instead of the Hub until two-step is on. */
export function TwoStepRequiredScreen({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  return (
    <div className="min-h-screen flex items-center justify-center bg-surface-0 noise-overlay p-6" data-testid="hub-two-step-required">
      <div className="glass-card border border-[rgba(255,255,255,0.08)] rounded-xl p-8 w-full max-w-lg">
        <Icon name="verified_user" className="text-4xl text-[hsl(217,91%,65%)]" />
        <h2 className="text-xl font-bold text-white mt-3">Set up two-step login to continue</h2>
        <p className="text-sm text-[hsl(215,20%,70%)] mt-2">{HOW}</p>
        <p className="text-sm text-[hsl(215,20%,70%)] mt-2">It takes about 2 minutes. Keep the backup codes somewhere safe: they get you in if you lose your phone.</p>
        <div className="mt-5">
          <TwoStepSettings onChanged={(s) => { if (s.enabled) { qc.invalidateQueries(); onDone(); } }} />
        </div>
        <p className="text-xs text-[hsl(215,20%,55%)] mt-5">Lost your phone or stuck? Call UniteFix support and we'll reset it for you.</p>
        <button onClick={signOut} className="mt-3 text-sm text-[hsl(210,20%,75%)] hover:text-white underline underline-offset-4">Sign out</button>
      </div>
    </div>
  );
}

/** The banner above the Hub's pages, before it is required. */
export function TwoStepBanner({ status, onChanged }: { status: Status | null; onChanged: (s: Status) => void }) {
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(() => typeof localStorage !== "undefined" && localStorage.getItem(DISMISS_KEY) === "1");
  if (!status || status.enabled || status.required) return null;
  const dated = !!status.requiredFrom;
  if (!dated && (!status.isPartner || dismissed)) return null;

  const dialog = (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>Two-step login</DialogTitle></DialogHeader>
        {open && <TwoStepSettings onChanged={onChanged} />}
      </DialogContent>
    </Dialog>
  );

  if (dated) {
    const day = format(new Date(status.requiredFrom!), "d MMMM yyyy");
    return (
      <div className="m-4 mb-0 rounded-xl border border-[hsla(38,92%,50%,0.35)] bg-[hsla(38,92%,50%,0.1)] p-4 flex flex-wrap items-center gap-3" data-testid="hub-two-step-banner">
        <Icon name="verified_user" className="text-[hsl(38,92%,60%)]" />
        <div className="flex-1 min-w-[240px] text-sm">
          <p className="text-white font-medium">From {day}, two-step login is required to sign in to the Partner Hub.</p>
          <p className="text-[hsl(215,20%,72%)]">Your payouts go to your bank account or UPI, so your login needs a second lock. Set it up now: it takes 2 minutes.</p>
        </div>
        <button onClick={() => setOpen(true)} className="px-3 py-1.5 rounded-lg bg-[hsl(38,92%,50%)] hover:bg-[hsl(38,92%,45%)] text-sm font-medium text-black">Set up now</button>
        {dialog}
      </div>
    );
  }
  return (
    <div className="m-4 mb-0 rounded-xl border border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.03)] p-3 flex flex-wrap items-center gap-3" data-testid="hub-two-step-optional">
      <Icon name="shield" className="text-[hsl(217,91%,65%)]" />
      <p className="flex-1 min-w-[240px] text-sm text-[hsl(215,20%,72%)]">Protect your Hub login with two-step login (optional, recommended).</p>
      <button onClick={() => setOpen(true)} className="text-sm text-[hsl(217,91%,70%)] hover:text-white">Set up</button>
      <button onClick={() => { localStorage.setItem(DISMISS_KEY, "1"); setDismissed(true); }} className="text-sm text-[hsl(215,20%,55%)] hover:text-white">Not now</button>
      {dialog}
    </div>
  );
}
