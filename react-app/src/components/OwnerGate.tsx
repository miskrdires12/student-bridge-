import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, Lock, ShieldAlert, Unlock } from 'lucide-react';
import {
  answerGate,
  confirmLockdown,
  fetchLockdownStatus,
  getGateRequest,
  getLockdownState,
  pendingChallenge,
  releaseLockdown,
  subscribeGate,
  subscribeLockdown
} from '@/lib/ownerGuard';
import { getCurrentUser } from '@/lib/store';

/**
 * The two moments where the console stops and asks the owner instead of deciding on its own: a file
 * leaving the system, and the shutdown being confirmed on the machine it was started from.
 */

const GATE_ACTION: Record<string, string> = {
  download: 'Unlock for 15 minutes',
  arm: 'Start lockdown',
  setup: 'Register'
};

export const OwnerGateHost: React.FC = () => {
  const gate = useSyncExternalStore(subscribeGate, getGateRequest, () => null);
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!gate) return;
    setValue('');
    const t = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(t);
  }, [gate?.title]);

  if (!gate) return null;

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-2xl">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-white">
            <ShieldAlert size={18} />
          </span>
          <div>
            <h2 className="text-base font-semibold text-slate-900">{gate.title}</h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-600">{gate.hint}</p>
          </div>
        </div>

        <form
          className="mt-5 space-y-3"
          onSubmit={e => {
            e.preventDefault();
            const typed = value.trim();
            if (!typed) return;
            // The dialog closes on submit and the caller carries the passphrase only as far as the one
            // request that needs it — nothing here is written to storage.
            setValue('');
            answerGate(typed);
          }}
        >
          <div>
            <label className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Owner passphrase</label>
            <input
              ref={inputRef}
              type="password"
              value={value}
              onChange={e => setValue(e.target.value)}
              autoComplete="off"
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-900"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => answerGate(null)}
              className="rounded-md px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!value.trim()}
              className="rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
            >
              {GATE_ACTION[gate.kind] || 'Confirm'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

// The passphrase dialog resolves before the edge answers, so a refusal needs somewhere to surface.
const OwnerGateNotice: React.FC = () => {
  const [message, setMessage] = useState('');

  useEffect(() => {
    const onError = (event: Event) => {
      const detail = (event as CustomEvent).detail || {};
      setMessage(String(detail.message || 'Refused.'));
      window.setTimeout(() => setMessage(''), 7000);
    };
    window.addEventListener('ownergate_error', onError as EventListener);
    return () => window.removeEventListener('ownergate_error', onError as EventListener);
  }, []);

  if (!message) return null;

  return (
    <div className="fixed bottom-5 left-1/2 z-[220] flex -translate-x-1/2 items-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white shadow-xl">
      <AlertTriangle size={15} className="text-amber-400" />
      {message}
    </div>
  );
};

/**
 * The confirmation half of the shutdown. It only ever appears on the enrolled machine, because the edge
 * refuses the confirm call from anywhere else — which is what makes the switch need a person sitting at
 * this keyboard and not only a passphrase typed somewhere else.
 */
const ChallengeDialog: React.FC = () => {
  const [challenge, setChallenge] = useState<{ challengeId: string; expiresAt: number; reason?: string } | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    const user = getCurrentUser();
    if (user?.role !== 'SUPER_ADMIN') return;

    let stopped = false;
    const poll = async () => {
      const found = await pendingChallenge();
      if (!stopped) setChallenge(found);
    };
    const onSignal = (event: Event) => {
      const detail = (event as CustomEvent).detail || {};
      if (detail?.challengeId) setChallenge(detail);
    };
    window.addEventListener('owner_challenge', onSignal as EventListener);
    poll();
    const timer = window.setInterval(poll, 4000);
    return () => {
      stopped = true;
      window.removeEventListener('owner_challenge', onSignal as EventListener);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!challenge) return;
    const tick = () => setRemaining(Math.max(0, Math.ceil((Number(challenge.expiresAt) - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [challenge?.challengeId]);

  if (!challenge) return null;

  return (
    <div className="fixed inset-0 z-[210] flex items-center justify-center bg-rose-950/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-xl border border-rose-200 bg-white p-6 shadow-2xl">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-rose-600 text-white">
            <Lock size={18} />
          </span>
          <div>
            <h2 className="text-base font-semibold text-slate-900">Confirm the shutdown</h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-600">
              This freezes every registration, edit and delete across all campuses. Records, photos and
              history stay exactly as they are.
            </p>
          </div>
        </div>

        {challenge.reason && (
          <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">Reason given: {challenge.reason}</p>
        )}

        <p className="mt-4 text-sm font-semibold text-rose-600">
          {remaining > 0 ? `This request expires in ${remaining}s.` : 'This request has expired.'}
        </p>
        {error && <p className="mt-2 text-xs font-medium text-rose-600">{error}</p>}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            onClick={() => setChallenge(null)}
            className="rounded-md px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100"
          >
            Dismiss
          </button>
          <button
            disabled={remaining <= 0}
            onClick={async () => {
              const result = await confirmLockdown(challenge.challengeId);
              if (result.ok) {
                setChallenge(null);
                await fetchLockdownStatus();
              } else {
                setError(result.message);
              }
            }}
            className="rounded-md bg-rose-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
          >
            Lock the system now
          </button>
        </div>
      </div>
    </div>
  );
};

const SystemLockBanner: React.FC = () => {
  const state = useSyncExternalStore(subscribeLockdown, getLockdownState, () => null);
  const [busy, setBusy] = useState(false);
  const user = getCurrentUser();

  useEffect(() => {
    fetchLockdownStatus();
    const timer = window.setInterval(() => fetchLockdownStatus(), 60000);
    const onData = () => fetchLockdownStatus();
    window.addEventListener('owner_state', onData as EventListener);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('owner_state', onData as EventListener);
    };
  }, []);

  if (!state?.frozen) return null;

  return (
    <div className="sticky top-0 z-[150] flex flex-wrap items-center gap-3 bg-rose-600 px-4 py-2.5 text-white shadow-lg">
      <Lock size={16} className="shrink-0" />
      <p className="text-sm font-semibold">
        System locked by owner{state.actor ? ` (${state.actor})` : ''}
        {state.frozenAt ? ` since ${new Date(state.frozenAt).toLocaleString()}` : ''}.
      </p>
      <p className="text-sm text-rose-50">Stations can read every record but cannot send, edit or delete.</p>
      {user?.role === 'SUPER_ADMIN' && (
        <button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await releaseLockdown();
            await fetchLockdownStatus();
            setBusy(false);
          }}
          className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-1.5 text-xs font-bold text-rose-700 disabled:opacity-50"
        >
          <Unlock size={14} />
          Release lockdown
        </button>
      )}
    </div>
  );
};

export const OwnerGuardRoot: React.FC = () => (
  <>
    <SystemLockBanner />
    <OwnerGateHost />
    <ChallengeDialog />
    <OwnerGateNotice />
  </>
);

export default OwnerGuardRoot;
