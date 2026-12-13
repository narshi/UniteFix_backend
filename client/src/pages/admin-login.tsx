import { useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { twoStepCall, storeSignIn } from "@/lib/two-step";
import { TwoStepSetup, BackupCodes } from "@/components/security/TwoStepSetup";

interface AdminLoginProps {
  onLoginSuccess?: () => void;
}

type Step = "password" | "code" | "setup" | "backup-codes";

const inputClass = "bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white placeholder:text-[hsl(215,20%,40%)] focus:bg-[rgba(255,255,255,0.05)] focus:ring-[hsla(217,91%,60%,0.3)] transition-all h-12";

export default function AdminLogin({ onLoginSuccess }: AdminLoginProps) {
  const [, setLocation] = useLocation();
  const [credentials, setCredentials] = useState({ username: "", password: "" });
  const [step, setStep] = useState<Step>("password");
  const [mfaToken, setMfaToken] = useState("");
  const [code, setCode] = useState("");
  const [useBackup, setUseBackup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A finished sign-in waiting for the backup codes to be saved. */
  const [pending, setPending] = useState<any>(null);
  const { toast } = useToast();

  const complete = (data: any) => {
    storeSignIn(data);
    toast({ title: "Login successful", description: `Welcome back, ${data.admin?.username ?? ""}!` });
    if (typeof data.backupCodesLeft === "number" && data.backupCodesLeft <= 3) {
      toast({ title: `${data.backupCodesLeft} backup code${data.backupCodesLeft === 1 ? "" : "s"} left`, description: "Make new ones: your name → Two-step login." });
    }
    window.dispatchEvent(new Event("authChanged"));
    onLoginSuccess?.();
    setLocation("/");
  };

  const fail = (r: { body: any }, fallback: string) => {
    const message = r.body?.message ?? fallback;
    setError(message);
    if (r.body?.code === "MFA_EXPIRED") { setStep("password"); setCode(""); }
  };

  const submitPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!credentials.username || !credentials.password) {
      setError("Please enter both username and password");
      return;
    }
    setBusy(true); setError(null);
    const r = await twoStepCall("/api/admin/auth/login", credentials).catch(() => null);
    setBusy(false);
    if (!r) { setError("Could not reach UniteFix. Check your connection."); return; }
    if (!r.ok) { fail(r, "Could not sign in."); return; }
    if (r.body?.mfaRequired) { setMfaToken(r.body.mfaToken); setStep("code"); return; }
    if (r.body?.mfaSetupRequired) { setMfaToken(r.body.mfaToken); setStep("setup"); return; }
    complete(r.body);
  };

  const submitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    const r = await twoStepCall("/api/admin/auth/mfa/verify", { mfaToken, code }).catch(() => null);
    setBusy(false);
    if (!r) { setError("Could not reach UniteFix. Check your connection."); return; }
    if (!r.ok) { fail(r, "That code is not right."); setCode(""); return; }
    complete(r.body);
  };

  const title = step === "password" ? "Sign in to access the command center"
    : step === "code" ? "Two-step login"
    : step === "setup" ? "Set up two-step login"
    : "Your backup codes";

  return (
    <div className="min-h-screen flex items-center justify-center bg-transparent relative overflow-hidden">
      {/* Background ambient effects */}
      <div className="absolute top-[-10%] left-[-10%] w-[40%] h-[40%] rounded-full bg-[hsla(217,91%,60%,0.15)] blur-[120px] pointer-events-none" />
      <div className="absolute bottom-[-10%] right-[-10%] w-[40%] h-[40%] rounded-full bg-[hsla(347,77%,50%,0.1)] blur-[120px] pointer-events-none" />

      <Card className="w-full max-w-md glass-card border-[rgba(255,255,255,0.08)] relative z-10 stagger-enter mx-4">
        <CardHeader className="space-y-1 border-b border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.01)] rounded-t-xl pb-6">
          <CardTitle className="text-3xl font-bold text-center text-transparent bg-clip-text bg-gradient-to-r from-white to-[hsl(210,20%,75%)] tracking-tight drop-shadow-[0_2px_10px_rgba(255,255,255,0.1)]">
            UniteFix Admin
          </CardTitle>
          <CardDescription className="text-center text-[hsl(215,20%,65%)]">{title}</CardDescription>
        </CardHeader>
        <CardContent className="pt-6">
          {step === "password" && (
            <form onSubmit={submitPassword} className="space-y-5">
              <div className="space-y-2">
                <Label htmlFor="username" className="text-[hsl(215,20%,75%)]">Username or Email</Label>
                <Input id="username" name="username" type="text" placeholder="Enter your username or email" autoComplete="username"
                  value={credentials.username} onChange={e => setCredentials({ ...credentials, username: e.target.value })} required className={inputClass} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="password" className="text-[hsl(215,20%,75%)]">Password</Label>
                <Input id="password" name="password" type="password" placeholder="Enter your password" autoComplete="current-password"
                  value={credentials.password} onChange={e => setCredentials({ ...credentials, password: e.target.value })} required className={inputClass} />
              </div>
              {error && <p className="text-sm text-[hsl(347,77%,65%)]" role="alert">{error}</p>}
              <Button type="submit" disabled={busy}
                className="w-full h-12 bg-[hsl(217,91%,60%)] hover:bg-[hsl(217,91%,55%)] text-white shadow-[0_4px_15px_hsla(217,91%,60%,0.4)] transition-all active:scale-95 text-lg font-medium mt-4">
                {busy ? "Authenticating..." : "Enter Command Center"}
              </Button>
            </form>
          )}

          {step === "code" && (
            <form onSubmit={submitCode} className="space-y-5">
              <p className="text-sm text-[hsl(215,20%,75%)]">
                {useBackup
                  ? "Enter one of your backup codes (like abcd-efgh). Each works once."
                  : "Open your authenticator app and enter the 6-digit code for UniteFix."}
              </p>
              {useBackup ? (
                <Input value={code} onChange={e => setCode(e.target.value.slice(0, 12))} placeholder="abcd-efgh" autoFocus
                  autoComplete="off" className={`${inputClass} text-center font-mono text-xl`} />
              ) : (
                <Input value={code} onChange={e => setCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))} inputMode="numeric"
                  autoComplete="one-time-code" placeholder="123456" autoFocus className={`${inputClass} text-center text-2xl tracking-[0.4em] h-14`} />
              )}
              {error && <p className="text-sm text-[hsl(347,77%,65%)]" role="alert">{error}</p>}
              <Button type="submit" className="w-full h-12 text-lg" disabled={busy || (useBackup ? code.trim().length < 8 : code.length !== 6)}>
                {busy ? "Checking…" : "Sign in"}
              </Button>
              <div className="flex justify-between text-sm">
                <button type="button" className="text-[hsl(217,91%,70%)] underline underline-offset-4" onClick={() => { setUseBackup(b => !b); setCode(""); setError(null); }}>
                  {useBackup ? "Use the app instead" : "Lost your phone? Use a backup code"}
                </button>
                <button type="button" className="text-[hsl(215,20%,60%)]" onClick={() => { setStep("password"); setCode(""); setError(null); }}>Back</button>
              </div>
            </form>
          )}

          {step === "setup" && (
            <div className="space-y-4">
              <p className="text-sm text-[hsl(215,20%,75%)]">
                Two-step login is now required for your account: after your password, you'll enter a code from your phone. It takes 2 minutes to set up.
              </p>
              <TwoStepSetup mfaToken={mfaToken} onEnabled={(body) => { setPending(body); setStep("backup-codes"); }} />
              <button type="button" className="text-sm text-[hsl(215,20%,60%)]" onClick={() => { setStep("password"); setError(null); }}>Back</button>
            </div>
          )}

          {step === "backup-codes" && pending && (
            <BackupCodes codes={pending.backupCodes ?? []} doneLabel="Continue to UniteFix" onDone={() => complete(pending)} />
          )}

          {step === "password" && (
            <p className="mt-5 text-center text-sm text-[hsl(215,20%,60%)]">
              Run a business and want to work with UniteFix?{" "}
              <a href="/apply" className="text-[hsl(217,91%,70%)] underline underline-offset-4 hover:text-white">Apply to become a partner</a>
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
