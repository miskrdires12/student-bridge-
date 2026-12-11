import React, { useEffect, useState } from 'react';
import { AlertTriangle, BellRing, CheckCircle2, Lock, KeyRound, ShieldAlert, Smartphone, Unlock, XCircle } from 'lucide-react';
import {
  armLockdown,
  askOwnerPassphrase,
  fetchLockdownStatus,
  linkCurrentDevice,
  registerOwnerPassphrase,
  releaseHeldAccount,
  releaseLockdown,
  sealLegacyAccounts,
  unlinkOwnerDevice
} from '@/lib/ownerGuard';
import { getOrCreateDeviceId, getCurrentUser } from '@/lib/store';
import { DangerZonePanel } from '@/components/DangerZonePanel';

type Status = {
  passphraseSet: boolean;
  frozen: boolean;
  frozenAt?: string | null;
  actor?: string | null;
  reason?: string;
  enrolledDevice?: string | null;
  enrolledAt?: string | null;
  linkedDevices?: string[];
  telegramReady?: boolean;
  heldAccounts?: { account: string; role?: string; heldAt?: string | null; note?: string }[];
  signNotices?: { account: string; role?: string; deviceId?: string; at?: number | null }[];
  pending?: { expiresAt: number } | null;
};

/**
 * The only place in the console where a decision is made by a person instead of by the software: the
 * passphrase that owns the control plane, the terminal the shutdown is allowed to fire from, and the
 * switch itself. Everything here is answered by the edge; this page only asks the questions.
 */
export const OwnerControlPage: React.FC = () => {
  const [status, setStatus] = useState<Status | null>(null);
  const [note, setNote] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const [busy, setBusy] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [confirmPhrase, setConfirmPhrase] = useState('');
  const [currentPhrase, setCurrentPhrase] = useState('');
  const [reason, setReason] = useState('');
  const deviceId = getOrCreateDeviceId();

  const load = React.useCallback(async () => {
    const next = await fetchLockdownStatus();
    if (next && next.ok) setStatus(next as Status);
  }, []);

  useEffect(() => {
    load();
    const onState = () => load();
    window.addEventListener('owner_state', onState as EventListener);
    return () => window.removeEventListener('owner_state', onState as EventListener);
  }, [load]);

  const phraseRegistered = Boolean(status?.passphraseSet);
  const enrolledHere = Boolean(status?.enrolledDevice) && status?.enrolledDevice === deviceId;
  const linkedDevices = Array.from(new Set([
    ...(status?.linkedDevices || []),
    ...(status?.enrolledDevice ? [status.enrolledDevice] : [])
  ]));

  const savePassphrase = async () => {
    if (passphrase !== confirmPhrase) {
      setNote({ kind: 'bad', text: 'The two entries do not match.' });
      return;
    }
    setBusy('passphrase');
    const result = await registerOwnerPassphrase(passphrase, currentPhrase || undefined);
    setNote({ kind: result.ok ? 'ok' : 'bad', text: result.message });
    if (result.ok) {
      setPassphrase('');
      setConfirmPhrase('');
      setCurrentPhrase('');
    }
    setBusy('');
    load();
  };

  const startLockdown = async () => {
    const typed = await askOwnerPassphrase(
      'arm',
      'Confirm you want to freeze the system',
      'Stations keep every record they already hold and can still read, but no registration, edit or delete is accepted until you lift it. Needs a second confirmation on this machine.'
    );
    if (!typed) return;
    setBusy('arm');
    const result = await armLockdown(typed, reason);
    setNote({ kind: result.ok ? 'ok' : 'bad', text: result.message });
    setBusy('');
    load();
  };

  // "Linked with my phone": the switch may be fired from any device the owner has linked with the
  // passphrase that is already in force, so the system can be shut down from a pocket and not only from
  // one desk. The primary enrolled terminal is always on the list and cannot be removed from this card.
  const linkThisDevice = async () => {
    const typed = await askOwnerPassphrase(
      'arm',
      'Link this device to the shutdown switch',
      'The passphrase proves this is you. A linked device can start a lockdown and lift one.'
    );
    if (!typed) return;
    setBusy('link');
    const result = await linkCurrentDevice(typed);
    setNote({ kind: result.ok ? 'ok' : 'bad', text: result.message });
    setBusy('');
    load();
  };

  const unlinkDevice = async (target: string) => {
    const typed = await askOwnerPassphrase('arm', `Take ${target} off the switch`, 'Removing a device needs the passphrase too.');
    if (!typed) return;
    setBusy('unlink');
    const result = await unlinkOwnerDevice(typed, target);
    setNote({ kind: result.ok ? 'ok' : 'bad', text: result.message });
    setBusy('');
    load();
  };

  const releaseHold = async (account: string) => {
    setBusy('unhold');
    const result = await releaseHeldAccount(account);
    setNote({ kind: result.ok ? 'ok' : 'bad', text: result.message });
    setBusy('');
    load();
  };

  const liftLockdown = async () => {    setBusy('release');
    const result = await releaseLockdown();
    setNote({ kind: result.ok ? 'ok' : 'bad', text: result.message });
    setBusy('');
    load();
  };

  const sealAccounts = async () => {
    setBusy('seal');
    const result = await sealLegacyAccounts();
    setNote({ kind: result.ok ? 'ok' : 'bad', text: result.message });
    setBusy('');
  };

  const state = !status
    ? { label: 'Unknown', tone: 'text-slate-500', Icon: AlertTriangle }
    : status.frozen
      ? { label: 'Locked — stations can read, not send', tone: 'text-rose-600', Icon: Lock }
      : status.pending
        ? { label: 'Awaiting confirmation on this machine', tone: 'text-amber-600', Icon: AlertTriangle }
        : { label: 'Open', tone: 'text-emerald-600', Icon: Unlock };

  if (getCurrentUser()?.role !== 'SUPER_ADMIN') {
    return (
      <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm font-semibold text-rose-800">
        <p className="flex items-center gap-2">
          <ShieldAlert size={16} />
          This page belongs to the owner account alone.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-black tracking-tight text-black">Owner Control</h1>
        <p className="mt-1 text-sm text-slate-600">
          God-mode for this deployment lives here and nowhere else. The passphrase is never stored in the
          browser and never sent anywhere except over TLS to the edge, which keeps only a one-way digest.
        </p>
      </div>

      {note && (
        <div
          className={`flex items-start gap-2 rounded-xl border px-4 py-3 text-sm font-medium ${
            note.kind === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {note.kind === 'ok' ? <CheckCircle2 size={16} className="mt-0.5 shrink-0" /> : <XCircle size={16} className="mt-0.5 shrink-0" />}
          <span>{note.text}</span>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-2xl border border-[#DBEDC9] bg-white p-5 shadow-sm">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">System state</p>
          <p className={`mt-2 flex items-center gap-2 text-sm font-black ${state.tone}`}>
            <state.Icon size={16} />
            {state.label}
          </p>
          {status?.frozen && (
            <p className="mt-2 text-xs text-slate-600">
              Locked by {status.actor || 'owner'}
              {status.frozenAt ? ` on ${new Date(status.frozenAt).toLocaleString()}` : ''}
              {status.reason ? ` — ${status.reason}` : ''}.
            </p>
          )}
          <p className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Passphrase</p>
          <p className={`text-sm font-bold ${phraseRegistered ? 'text-emerald-700' : 'text-amber-700'}`}>
            {phraseRegistered ? 'Registered' : 'Not registered yet'}
          </p>
        </div>

        <div className="rounded-2xl border border-[#DBEDC9] bg-white p-5 shadow-sm">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Enrolled terminal</p>
          <p className="mt-2 flex items-center gap-2 font-mono text-sm font-bold text-slate-900">
            <Smartphone size={15} className="text-[#85E510]" />
            {status?.enrolledDevice || 'none'}
          </p>
          <p className="mt-2 text-xs text-slate-600">
            {status?.enrolledDevice
              ? enrolledHere
                ? 'This machine is on the list. The shutdown can be armed and confirmed from here.'
                : 'This machine is not on the list — arming the lockdown from here is refused until it is linked.'
              : 'Register the passphrase from the machine that should be allowed to fire the switch.'}
          </p>
          {status?.enrolledAt && (
            <p className="mt-2 text-[11px] text-slate-400">Enrolled {new Date(status.enrolledAt).toLocaleString()}</p>
          )}
          {linkedDevices.length > 0 && (
            <ul className="mt-3 space-y-1.5">
              {linkedDevices.map(device => (
                <li key={device} className="flex items-center justify-between gap-2 font-mono text-[11px] text-slate-700">
                  <span className="truncate">
                    {device}
                    {device === deviceId ? ' · this machine' : ''}
                  </span>
                  {device !== status?.enrolledDevice && (
                    <button
                      disabled={busy !== ''}
                      onClick={() => unlinkDevice(device)}
                      className="shrink-0 font-sans font-bold text-rose-600 hover:underline disabled:opacity-50"
                    >
                      remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <button
            disabled={busy !== ''}
            onClick={linkThisDevice}
            className="mt-3 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs font-black uppercase tracking-wider text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
          >
            {busy === 'link' ? 'Working…' : 'Link this device to the switch'}
          </button>
        </div>

        <div className="rounded-2xl border border-[#DBEDC9] bg-white p-5 shadow-sm">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Now needs the owner</p>
          <ul className="mt-2 space-y-1 text-xs leading-relaxed text-slate-600">
            <li>Every file leaving the system — exports, CSV, photo pulls, backups.</li>
            <li>Operator accounts, terminal unbinds, station settings.</li>
            <li>Database purge, storage sweeps, audit log reads and clears.</li>
            <li>Starting or releasing the lockdown.</li>
          </ul>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-2xl border border-[#DBEDC9] bg-white p-5 shadow-sm">
          <h2 className="flex items-center gap-2 text-sm font-black text-black">
            <KeyRound size={15} className="text-[#4D8A07]" />
            {phraseRegistered ? 'Change the owner passphrase' : 'Register the owner passphrase'}
          </h2>
          <p className="mt-1 text-xs text-slate-600">
            Must be done from the console session of the owner account, on the machine that should hold the
            switch. That machine becomes the enrolled terminal.
          </p>

          {phraseRegistered && (
            <label className="mt-4 block">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Current passphrase</span>
              <input
                type="password"
                value={currentPhrase}
                onChange={e => setCurrentPhrase(e.target.value)}
                autoComplete="off"
                className="mt-1 w-full rounded-xl border border-[#CBD5E1] bg-[#F8FAF9] px-3 py-2 text-sm outline-none focus:border-[#85E510]"
              />
            </label>
          )}

          <label className="mt-3 block">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">New passphrase — 10 characters or more</span>
            <input
              type="password"
              value={passphrase}
              onChange={e => setPassphrase(e.target.value)}
              autoComplete="off"
              className="mt-1 w-full rounded-xl border border-[#CBD5E1] bg-[#F8FAF9] px-3 py-2 text-sm outline-none focus:border-[#85E510]"
            />
          </label>
          <label className="mt-3 block">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Repeat it</span>
            <input
              type="password"
              value={confirmPhrase}
              onChange={e => setConfirmPhrase(e.target.value)}
              autoComplete="off"
              className="mt-1 w-full rounded-xl border border-[#CBD5E1] bg-[#F8FAF9] px-3 py-2 text-sm outline-none focus:border-[#85E510]"
            />
          </label>

          <button
            disabled={busy !== '' || passphrase.length < 10 || confirmPhrase.length < 10}
            onClick={savePassphrase}
            className="mt-4 w-full rounded-xl bg-[#85E510] py-2.5 text-xs font-black uppercase tracking-wider text-black transition-colors hover:bg-[#76CF0C] disabled:opacity-50"
          >
            {busy === 'passphrase' ? 'Working…' : phraseRegistered ? 'Update passphrase' : 'Register passphrase and enrol this terminal'}
          </button>
        </div>

        <div className="rounded-2xl border border-rose-200 bg-white p-5 shadow-sm">
          <h2 className="flex items-center gap-2 text-sm font-black text-rose-700">
            <ShieldAlert size={15} />
            Shutdown switch
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-slate-600">
            Freezes every write across all campuses. Records, photos and history stay exactly as they are, and
            stations can still read. Firing it takes the passphrase and a tap on the confirmation that appears
            on this machine within 60 seconds.
          </p>

          <label className="mt-4 block">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Reason for the stations</span>
            <input
              value={reason}
              onChange={e => setReason(e.target.value)}
              placeholder="e.g. suspected tampering"
              className="mt-1 w-full rounded-xl border border-[#CBD5E1] bg-[#F8FAF9] px-3 py-2 text-sm outline-none focus:border-rose-400"
            />
          </label>

          {status?.frozen ? (
            <button
              disabled={busy !== ''}
              onClick={liftLockdown}
              className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-slate-900 py-2.5 text-xs font-black uppercase tracking-wider text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
            >
              <Unlock size={14} />
              {busy === 'release' ? 'Working…' : 'Release the lockdown'}
            </button>
          ) : (
            <button
              disabled={busy !== ''}
              onClick={startLockdown}
              className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-rose-600 py-2.5 text-xs font-black uppercase tracking-wider text-white transition-colors hover:bg-rose-700 disabled:opacity-50"
            >
              <Lock size={14} />
              {busy === 'arm' ? 'Working…' : 'Start lockdown'}
            </button>
          )}

          <div className="mt-5 border-t border-slate-100 pt-4">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Legacy exposure</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">
              The accounts file that used to sit at a public bucket URL is no longer read by anything. This
              overwrites the copy that is still out there with an empty list.
            </p>
            <button
              disabled={busy !== ''}
              onClick={sealAccounts}
              className="mt-3 rounded-xl border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {busy === 'seal' ? 'Working…' : 'Empty the public accounts file'}
            </button>
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-[#DBEDC9] bg-white p-5 shadow-sm">
        <h2 className="flex items-center gap-2 text-sm font-black text-black">
          <BellRing size={15} className="text-[#4D8A07]" />
          Sign-in notices
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-600">
          {status?.telegramReady
            ? 'Every console sign-in is pushed to your Telegram chat with Let it stand / Hold this account. A hold takes effect within seconds and the account cannot sign back in until you release it here.'
            : 'Nothing is pushed to Telegram yet. Every sign-in is still written to the audit trail, and the hold switch below works as soon as the bot is wired up: put TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (your numeric chat id) and TELEGRAM_WEBHOOK_SECRET as Pages secrets, then point the bot webhook at /api/telegram/webhook with that same secret header.'}
        </p>

        {(status?.heldAccounts?.length || 0) > 0 && (
          <div className="mt-4">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Held out of the system</p>
            <ul className="mt-2 space-y-1.5">
              {status!.heldAccounts!.map(held => (
                <li key={held.account} className="flex items-center justify-between gap-2 text-[11px] text-slate-700">
                  <span className="truncate">
                    <span className="font-mono font-bold">{held.account}</span>
                    {held.role ? ` · ${held.role}` : ''}
                    {held.heldAt ? ` · held ${new Date(held.heldAt).toLocaleString()}` : ''}
                  </span>
                  <button
                    disabled={busy !== ''}
                    onClick={() => releaseHold(held.account)}
                    className="shrink-0 rounded-lg border border-slate-300 px-2.5 py-1 font-bold uppercase tracking-wide text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    {busy === 'unhold' ? 'Working…' : 'release'}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {(status?.signNotices?.length || 0) > 0 && (
          <div className="mt-4">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Waiting on your tap</p>
            <ul className="mt-2 space-y-1">
              {status!.signNotices!.map(notice => (
                <li key={`${notice.account}-${notice.at}`} className="truncate text-[11px] text-slate-600">
                  <span className="font-mono font-bold text-slate-800">{notice.account}</span>
                  {notice.role ? ` · ${notice.role}` : ''}
                  {notice.deviceId ? ` · ${notice.deviceId}` : ''}
                  {notice.at ? ` · ${new Date(notice.at).toLocaleString()}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-[#DBEDC9] bg-[#FBFDF7] p-5">
        <h2 className="text-sm font-black text-black">What the passphrase does not cover</h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-600">
          The Android registration app talks to the send and roster endpoints with a device header and no
          secret, because it was built before this control existed and cannot be rebuilt from here. Those
          paths stay open at device level, and a lockdown freezes them like everything else. The roster pull
          that the app uses is readable by anyone who already knows the URL, so treat the school list itself
          as reachable by that route.
        </p>
      </div>

      <DangerZonePanel />
    </div>
  );
};

export default OwnerControlPage;
