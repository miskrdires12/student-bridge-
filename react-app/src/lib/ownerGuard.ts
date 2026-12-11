import { getAuthHeaders } from '@/lib/store';

/**
 * Owner control, from the browser's side.
 *
 * Nothing in here decides whether an action is allowed — the edge does. What lives here is the shape of
 * the ask: the passphrase is typed into a dialog, sent over TLS, and exchanged for either a fifteen
 * minute download grant or a sixty second lockdown challenge. The passphrase itself is never written to
 * localStorage, never embedded in a URL, and never held longer than the tab that is asking.
 */

export type LockdownStatus = {
  ok: boolean;
  passphraseSet: boolean;
  frozen: boolean;
  frozenAt?: string | null;
  armedAt?: string | null;
  actor?: string | null;
  reason?: string;
  enrolledDevice?: string | null;
  enrolledAt?: string | null;
  linkedDevices?: string[];
  telegramReady?: boolean;
  heldAccounts?: { account: string; role?: string; heldAt?: string | null; note?: string }[];
  signNotices?: { account: string; role?: string; deviceId?: string; at?: number | null }[];
  wiped?: boolean;
  wipeMarker?: { wiped?: boolean; wipedAt?: string; stagedAt?: string; archivePrefix?: string; counts?: Record<string, number>; erased?: Record<string, number | string> } | null;
  pending?: { expiresAt: number } | null;
  error?: string;
  message?: string;
};

export type OwnerGateKind = 'download' | 'arm' | 'setup';

type GateRequest = {
  kind: OwnerGateKind;
  title: string;
  hint: string;
  resolve: (value: string | null) => void;
};

const GRANT_STORAGE_KEY = 'sb_download_grant';
// Re-ask a few seconds before the edge actually rejects the grant, so a long export does not fail
// halfway through because the window closed while it was running.
const GRANT_SAFETY_MS = 45 * 1000;

let gateRequest: GateRequest | null = null;
const gateListeners = new Set<() => void>();

let lockdownState: LockdownStatus | null = null;
const lockdownListeners = new Set<() => void>();

function notifyGate() {
  gateListeners.forEach(fn => fn());
}

function notifyLockdown() {
  lockdownListeners.forEach(fn => fn());
}

export function getGateRequest(): GateRequest | null {
  return gateRequest;
}

export function answerGate(value: string | null) {
  const pending = gateRequest;
  gateRequest = null;
  notifyGate();
  if (pending) pending.resolve(value);
}

export function subscribeGate(fn: () => void) {
  gateListeners.add(fn);
  return () => gateListeners.delete(fn);
}

export function getLockdownState(): LockdownStatus | null {
  return lockdownState;
}

export function subscribeLockdown(fn: () => void) {
  lockdownListeners.add(fn);
  return () => lockdownListeners.delete(fn);
}

export function setLockdownState(next: LockdownStatus | null) {
  lockdownState = next;
  notifyLockdown();
}

export function askOwnerPassphrase(kind: OwnerGateKind, title: string, hint: string): Promise<string | null> {
  return new Promise(resolve => {
    // One dialog at a time: a second request while one is open is the same human action queued twice.
    if (gateRequest) {
      resolve(null);
      return;
    }
    gateRequest = { kind, title, hint, resolve };
    notifyGate();
  });
}

async function postJson(path: string, body: Record<string, unknown>): Promise<{ status: number; data: any }> {
  const res = await fetch(path, {
    method: 'POST',
    headers: getAuthHeaders() as Record<string, string>,
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * The owner route refuses a station, but a frozen system has to be visible where it hurts: the machine
 * trying to send. So the public health payload, which carries only the freeze flag, is the fallback read.
 */
async function readFrozenFromHealth(): Promise<LockdownStatus | null> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    const data = await res.json().catch(() => null);
    const writes = data?.writes;
    if (!writes || typeof writes.frozen !== 'boolean') return null;
    return { ok: true, passphraseSet: true, frozen: writes.frozen, frozenAt: writes.frozenAt || null, actor: writes.lockedBy || null };
  } catch (err) {
    return null;
  }
}

export async function fetchLockdownStatus(): Promise<LockdownStatus | null> {
  try {
    const res = await fetch('/api/system/lockdown', { headers: getAuthHeaders() as Record<string, string>, cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      setLockdownState(data as LockdownStatus);
      return data as LockdownStatus;
    }
    if (res.status === 401 || res.status === 403) {
      const station = await readFrozenFromHealth();
      if (station) setLockdownState(station);
      return station;
    }
    const denied: LockdownStatus = { ok: false, passphraseSet: false, frozen: Boolean(lockdownState?.frozen), error: data.error, message: data.message };
    setLockdownState(denied);
    return denied;
  } catch (err) {
    console.warn('owner status unavailable:', err);
    return lockdownState;
  }
}

function readStoredGrant(): string | null {
  try {
    const raw = sessionStorage.getItem(GRANT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const expiresAt = Number(parsed.expiresAt || 0);
    if (!parsed.grant || expiresAt - Date.now() < GRANT_SAFETY_MS) return null;
    return String(parsed.grant);
  } catch (err) {
    return null;
  }
}

function storeGrant(grant: string, expiresIn: number) {
  try {
    sessionStorage.setItem(GRANT_STORAGE_KEY, JSON.stringify({ grant, expiresAt: Date.now() + expiresIn * 1000 }));
  } catch (err) {}
}

/**
 * A download is free while the system is open; the passphrase is what the owner charges for carrying data
 * out during a freeze. So this asks the edge which of the two it is before it interrupts anyone. An
 * unreadable answer is treated as frozen — the edge refuses the file either way, and a dialog is cheaper
 * than a station that believes it can always export.
 *
 * Returns the query parameter to append ('' when nothing is owed) or null when the human closed the dialog,
 * which means the caller must not proceed.
 */
async function systemIsFrozen(): Promise<boolean> {
  try {
    const res = await fetch('/api/system/status', { cache: 'no-store' });
    const data = await res.json().catch(() => null);
    if (!data || typeof data.locked !== 'boolean') return true;
    return data.locked === true;
  } catch (err) {
    return true;
  }
}

export async function ensureDownloadGrant(): Promise<string | null> {
  if (!(await systemIsFrozen())) return '';

  const cached = readStoredGrant();
  if (cached) return `grant=${encodeURIComponent(cached)}`;

  const passphrase = await askOwnerPassphrase(
    'download',
    'Owner passphrase required',
    'Nothing leaves this system without it. The window stays open for 15 minutes.'
  );
  if (!passphrase) return null;

  const { status, data } = await postJson('/api/owner/download-key', { passphrase });
  if (!data?.ok || !data?.grant) {
    const message = data?.message || 'The passphrase was not accepted.';
    window.dispatchEvent(new CustomEvent('ownergate_error', { detail: { message } }));
    if (status !== 401) throw new Error(message);
    return null;
  }
  storeGrant(String(data.grant), Number(data.expiresIn || 900));
  return `grant=${encodeURIComponent(String(data.grant))}`;
}

export async function registerOwnerPassphrase(passphrase: string, currentPassphrase?: string): Promise<{ ok: boolean; message: string }> {
  const { status, data } = await postJson('/api/system/lockdown/setup', { passphrase, currentPassphrase });
  if (status === 401) return { ok: false, message: 'Sign in as the owner first — this must be done from the console session.' };
  return { ok: Boolean(data?.ok), message: data?.message || data?.error || 'Could not reach the system.' };
}

export async function armLockdown(passphrase: string, reason: string): Promise<{ ok: boolean; challengeId?: string; expiresAt?: string; message: string }> {
  const { status, data } = await postJson('/api/system/lockdown/arm', { passphrase, reason });
  if (status === 401) return { ok: false, message: 'Sign in as the owner first.' };
  return {
    ok: Boolean(data?.ok),
    challengeId: data?.challengeId,
    expiresAt: data?.expiresAt,
    message: data?.message || data?.error || 'The system refused the request.'
  };
}

export async function pendingChallenge(): Promise<{ challengeId: string; expiresAt: number; reason?: string } | null> {
  try {
    const res = await fetch('/api/system/lockdown/challenge', { headers: getAuthHeaders() as Record<string, string>, cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    return data?.pending || null;
  } catch (err) {
    return null;
  }
}

export async function confirmLockdown(challengeId: string): Promise<{ ok: boolean; message: string }> {
  const { status, data } = await postJson('/api/system/lockdown/confirm', { challengeId });
  if (status === 401) return { ok: false, message: 'Sign in as the owner first.' };
  return { ok: Boolean(data?.ok), message: data?.message || data?.error || 'Confirmation failed.' };
}

export async function releaseLockdown(): Promise<{ ok: boolean; message: string }> {
  const { data } = await postJson('/api/system/lockdown/release', {});
  return { ok: Boolean(data?.ok), message: data?.message || data?.error || 'Release failed.' };
}

export async function sealLegacyAccounts(): Promise<{ ok: boolean; message: string }> {
  const { data } = await postJson('/api/system/lockdown/seal', {});
  return { ok: Boolean(data?.ok), message: data?.message || 'Could not reach the bucket.' };
}

export async function linkCurrentDevice(passphrase: string): Promise<{ ok: boolean; devices: string[]; message: string }> {
  const { status, data } = await postJson('/api/system/lockdown/link', { passphrase });
  if (status === 401) return { ok: false, devices: [], message: 'Sign in as the owner first.' };
  return { ok: Boolean(data?.ok), devices: (data?.devices || []) as string[], message: data?.message || data?.error || 'The system refused the request.' };
}

export async function unlinkOwnerDevice(passphrase: string, deviceId: string): Promise<{ ok: boolean; message: string }> {
  const { data } = await postJson('/api/system/lockdown/unlink', { passphrase, deviceId });
  return { ok: Boolean(data?.ok), message: data?.message || data?.error || 'The system refused the request.' };
}

export type WipeResult = {
  ok: boolean;
  archived?: boolean;
  wiped?: boolean;
  archivePrefix?: string;
  counts?: Record<string, number>;
  erased?: Record<string, number | string>;
  message: string;
};

/**
 * The reset switch, in the two halves the edge insists on: archive everything into the bucket first,
 * then erase. The passphrase is asked for at each half, so a screen left open cannot finish the job.
 */
export async function archiveEverything(confirmText: string): Promise<WipeResult> {
  const passphrase = await askOwnerPassphrase(
    'setup',
    'Owner passphrase required',
    'This is the erase switch. The first step copies every record into your bucket archive; nothing is deleted yet.'
  );
  if (!passphrase) return { ok: false, message: 'Cancelled.' };
  const { data } = await postJson('/api/system/delete-all', { passphrase, confirmText });
  return {
    ok: Boolean(data?.ok),
    archived: Boolean(data?.archived),
    archivePrefix: data?.archivePrefix,
    counts: data?.counts,
    message: data?.message || data?.error || 'The system refused the request.'
  };
}

export async function eraseEverything(confirmText: string, archivePrefix: string): Promise<WipeResult> {
  const passphrase = await askOwnerPassphrase(
    'setup',
    'Owner passphrase required',
    'This deletes every record from the live system. The archive in your bucket stays unless you delete it yourself.'
  );
  if (!passphrase) return { ok: false, message: 'Cancelled.' };
  const { data } = await postJson('/api/system/delete-all', { passphrase, confirmText, wipe: true, archivePrefix });
  return {
    ok: Boolean(data?.ok),
    wiped: Boolean(data?.wiped),
    archivePrefix: data?.archivePrefix,
    erased: data?.erased,
    message: data?.message || data?.error || 'The system refused the request.'
  };
}

export async function undoWipe(confirmText: string): Promise<WipeResult> {
  const passphrase = await askOwnerPassphrase('setup', 'Owner passphrase required', 'Lifts the wipe marker.');
  if (!passphrase) return { ok: false, message: 'Cancelled.' };
  const { data } = await postJson('/api/system/delete-all', { passphrase, confirmText, undo: true });
  return { ok: Boolean(data?.ok), wiped: Boolean(data?.wiped), message: data?.message || 'Could not reach the system.' };
}

/**
 * Backs an account out of the hold the owner put it under from the phone. The passphrase is asked for
 * because releasing is a privilege decision, and this card is the only way back when the phone is not
 * at hand.
 */
export async function releaseHeldAccount(account: string): Promise<{ ok: boolean; message: string }> {
  const passphrase = await askOwnerPassphrase(
    'arm',
    'Release this account',
    `${account} was held by a tap on the owner phone. Releasing it needs the passphrase — until then it cannot sign in.`
  );
  if (!passphrase) return { ok: false, message: 'Cancelled.' };
  const { data } = await postJson('/api/system/lockdown/release-hold', { passphrase, account });
  return { ok: Boolean(data?.ok), message: data?.message || data?.error || 'The system refused the request.' };
}
