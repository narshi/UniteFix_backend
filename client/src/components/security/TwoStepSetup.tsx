/**
 * Setting up two-step login: scan the QR code (or type the key), enter the
 * first code, then save the backup codes. Used mid-login (mfaToken) and from
 * the account's Two-step login settings.
 */

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { twoStepCall } from "@/lib/two-step";

export function BackupCodes({ codes, onDone, doneLabel = "I've saved them" }: { codes: string[]; onDone: () => void; doneLabel?: string }) {
  const [saved, setSaved] = useState(false);
  const text = `UniteFix backup codes — each works once, instead of a code from the app.\n\n${codes.join("\n")}\n`;
  const download = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    a.download = "unitefix-backup-codes.txt";
    a.click();
    setSaved(true);
  };
  return (
    <div className="space-y-4">
      <p className="text-sm text-[hsl(215,20%,75%)]">
        <b className="text-white">Save these backup codes</b> somewhere safe (not on the same phone). If you lose your phone,
        each one signs you in once. They won't be shown again.
      </p>
      <div className="grid grid-cols-2 gap-2 font-mono text-sm bg-[rgba(255,255,255,0.04)] rounded-lg p-4 text-white">
        {codes.map(c => <span key={c}>{c}</span>)}
      </div>
      <div className="flex gap-2">
        <Button type="button" variant="outline" onClick={download}>Download</Button>
        <Button type="button" variant="outline" onClick={() => { navigator.clipboard?.writeText(text); setSaved(true); }}>Copy</Button>
      </div>
      <label className="flex items-center gap-2 text-sm text-[hsl(215,20%,75%)]">
        <input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} /> I've saved my backup codes
      </label>
      <Button type="button" className="w-full" disabled={!saved} onClick={onDone}>{doneLabel}</Button>
    </div>
  );
}

export function TwoStepSetup({ mfaToken, onEnabled }: { mfaToken?: string; onEnabled: (result: any) => void }) {
  const [qr, setQr] = useState<{ qr: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showKey, setShowKey] = useState(false);

  useEffect(() => {
    let live = true;
    twoStepCall("/api/admin/auth/mfa/setup", mfaToken ? { mfaToken } : {}).then(r => {
      if (!live) return;
      if (r.ok) setQr(r.body.data); else setError(r.body?.message ?? "Could not start setup.");
    });
    return () => { live = false; };
  }, [mfaToken]);

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    const r = await twoStepCall("/api/admin/auth/mfa/setup/confirm", { code, ...(mfaToken ? { mfaToken } : {}) });
    setBusy(false);
    if (r.ok) onEnabled(r.body); else setError(r.body?.message ?? "That code is not right.");
  };

  if (!qr) return <p className="text-sm text-[hsl(215,20%,65%)]">{error ?? "Preparing…"}</p>;
  return (
    <form onSubmit={confirm} className="space-y-4">
      <ol className="text-sm text-[hsl(215,20%,75%)] space-y-1 list-decimal pl-5">
        <li>Install an authenticator app on your phone: <b className="text-white">Google Authenticator</b> or <b className="text-white">Microsoft Authenticator</b> (free).</li>
        <li>In the app, tap <b className="text-white">+</b> → <b className="text-white">Scan a QR code</b>, and scan this:</li>
      </ol>
      <div className="flex justify-center">
        <img src={qr.qr} alt="QR code for your authenticator app" className="rounded-lg bg-white p-2 w-[220px] h-[220px]" />
      </div>
      <p className="text-xs text-center text-[hsl(215,20%,60%)]">
        Can't scan?{" "}
        <button type="button" className="underline" onClick={() => setShowKey(s => !s)}>Type the key instead</button>
        {showKey && <span className="block mt-1 font-mono text-white break-all select-all">{qr.secret.match(/.{1,4}/g)?.join(" ")}</span>}
      </p>
      <ol start={3} className="text-sm text-[hsl(215,20%,75%)] list-decimal pl-5">
        <li>Enter the 6-digit code the app shows for UniteFix:</li>
      </ol>
      <Input value={code} onChange={e => setCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))} inputMode="numeric"
        autoComplete="one-time-code" placeholder="123456" autoFocus
        className="text-center text-2xl tracking-[0.4em] h-14 bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
      {error && <p className="text-sm text-[hsl(347,77%,65%)]">{error}</p>}
      <Button type="submit" className="w-full h-11" disabled={busy || code.length !== 6}>{busy ? "Checking…" : "Turn on two-step login"}</Button>
    </form>
  );
}
