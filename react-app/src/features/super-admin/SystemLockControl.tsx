import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Lock, LockOpen, LoaderCircle, ShieldCheck } from 'lucide-react';
import { getAuthHeaders } from '@/lib/store';
import { SectionCard } from '@/components/ui/PageKit';

interface SystemLockStatus {
  available: boolean;
  configured?: boolean;
  locked?: boolean;
  ownerAccess?: boolean;
  updatedAt?: string | null;
  reason?: string;
  updatedBy?: string | null;
}

async function readJson(response: Response): Promise<any> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.message || body.error || `Request failed (${response.status})`);
  }
  return body;
}

export const SystemLockControl: React.FC = () => {
  const [status, setStatus] = useState<SystemLockStatus | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const headers = getAuthHeaders();
    const overview = await readJson(await fetch('/api/system/status', { headers, cache: 'no-store' }));
    if (!overview.configured) {
      setStatus({ available: true, configured: false, ownerAccess: false });
      return;
    }
    if (!overview.ownerAccess) {
      setStatus({ available: true, configured: true, ownerAccess: false });
      return;
    }
    const control = await readJson(await fetch('/api/system/lock', { headers, cache: 'no-store' }));
    setStatus({ ...overview, ...control, available: true });
    setReason(control.reason || '');
    setError(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        if (!cancelled) await refresh();
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'Could not load system lock status.');
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [refresh]);

  const toggleLock = async () => {
    if (!status?.ownerAccess || status.locked === undefined) return;
    const nextLocked = !status.locked;
    const prompt = nextLocked
      ? 'Lock the system for every other account now?'
      : 'Unlock the system and restore access for other accounts?';
    if (!window.confirm(prompt)) return;

    setBusy(true);
    setError(null);
    try {
      await readJson(await fetch('/api/system/lock', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ locked: nextLocked, reason: nextLocked ? reason.trim() : '' }),
      }));
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not change system lock state.');
    } finally {
      setBusy(false);
    }
  };

  if (status?.configured && !status.ownerAccess) return null;

  if (error && !status?.ownerAccess) {
    return (
      <SectionCard icon={AlertTriangle} title="System lock unavailable" subtitle="The owner control could not confirm the current state.">
        <p role="alert" className="text-xs font-semibold text-rose-700">{error}</p>
      </SectionCard>
    );
  }

  if (!status) {
    return (
      <SectionCard icon={LoaderCircle} title="Loading system lock" subtitle="Checking the server lock state…">
        <div className="h-8 animate-pulse rounded-xl bg-[#F3F7EE]" />
      </SectionCard>
    );
  }

  if (!status.configured) {
    return (
      <SectionCard icon={AlertTriangle} title="Owner control needs setup" subtitle="Set SYSTEM_OWNER_EMAIL in the Cloudflare Pages environment before enabling this control.">
        <p className="text-xs font-medium text-[#5C6B51]">The lock is intentionally unavailable until one owner account is configured server-side.</p>
      </SectionCard>
    );
  }

  if (!status.ownerAccess) return null;

  const locked = Boolean(status.locked);
  return (
    <SectionCard
      icon={locked ? Lock : ShieldCheck}
      title="Global system lock"
      subtitle="Only the configured system owner can lock or unlock access. The server enforces this for every API request."
      actions={
        <span className={`rounded-full px-2.5 py-1 text-[10px] font-black uppercase tracking-wide ${locked ? 'bg-rose-100 text-rose-700' : 'bg-[#EAF7DA] text-[#2F5E04]'}`}>
          {locked ? 'Locked' : 'Unlocked'}
        </span>
      }
    >
      <div className="space-y-3">
        {locked && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-800">
            Other accounts are blocked from signing in and using the server until you unlock the system.
          </div>
        )}
        {!locked && (
          <label className="block space-y-1.5">
            <span className="text-[10px] font-bold uppercase tracking-[0.12em] text-[#7C8B70]">Optional lock note</span>
            <input
              value={reason}
              onChange={(event) => setReason(event.target.value.slice(0, 280))}
              maxLength={280}
              placeholder="For example: scheduled maintenance"
              className="w-full rounded-xl border border-[#E3EFD7] bg-white px-3 py-2 text-xs font-semibold text-[#0B1118] focus:border-[#9EE617] focus:outline-none"
            />
          </label>
        )}
        {error && <p role="alert" className="text-xs font-semibold text-rose-700">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[10px] font-medium text-[#7C8B70]">
            {status.updatedAt ? `Last changed ${new Date(status.updatedAt).toLocaleString()}` : 'No previous lock changes'}
          </p>
          <button
            type="button"
            onClick={() => void toggleLock()}
            disabled={busy}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-black shadow-sm transition disabled:cursor-not-allowed disabled:opacity-60 ${locked ? 'bg-[#85E510] text-[#062404] hover:bg-[#9EE617]' : 'bg-rose-600 text-white hover:bg-rose-700'}`}
          >
            {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : locked ? <LockOpen className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
            {busy ? 'Saving…' : locked ? 'Unlock system' : 'Lock system'}
          </button>
        </div>
      </div>
    </SectionCard>
  );
};

export default SystemLockControl;
