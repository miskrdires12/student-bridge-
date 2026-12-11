import React, { useMemo, useState } from 'react';
import { AlertOctagon, Archive, CheckCircle2, Eraser, XCircle } from 'lucide-react';
import { getStudents } from '@/lib/store';
import { archiveEverything, eraseEverything, type WipeResult } from '@/lib/ownerGuard';

/**
 * The erase switch, and the copy that has to exist before it can be pulled.
 *
 * Two buttons rather than one because the edge refuses to delete anything until an archive of every
 * record has landed in the bucket, and the operator standing at the terminal should see that happen —
 * with the row counts — before the live system is emptied. The owner passphrase is asked for at each
 * step, so a page left open does not hold the authority.
 */
export const DangerZonePanel: React.FC = () => {
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const [archived, setArchived] = useState<{ prefix: string; counts?: Record<string, number> } | null>(null);
  const [wiped, setWiped] = useState<WipeResult | null>(null);

  const recordCount = useMemo(() => getStudents().length, []);
  const armed = confirmText.trim().toUpperCase() === 'DELETE ALL';

  const runArchive = async () => {
    setBusy('archive');
    setNote(null);
    const result = await archiveEverything(confirmText);
    if (result.ok && result.archivePrefix) {
      setArchived({ prefix: result.archivePrefix, counts: result.counts });
      setNote({ kind: 'ok', text: result.message });
    } else {
      setNote({ kind: 'bad', text: result.message });
    }
    setBusy('');
  };

  const runWipe = async () => {
    if (!archived) return;
    setBusy('wipe');
    setNote(null);
    const result = await eraseEverything(confirmText, archived.prefix);
    if (result.ok) {
      setWiped(result);
      setNote({ kind: 'ok', text: result.message });
    } else {
      setNote({ kind: 'bad', text: result.message });
    }
    setBusy('');
  };

  return (
    <div className="rounded-2xl border border-rose-200 bg-white p-5 shadow-sm">
      <h2 className="flex items-center gap-2 text-sm font-black text-rose-700">
        <AlertOctagon size={15} />
        Delete everything
      </h2>
      <p className="mt-1 text-xs leading-relaxed text-slate-600">
        Empties the live system: every student record and every attendance event, in the row store, the
        backup database and the roster feed the terminals read. Operator accounts are kept, so the console
        can still be signed into. Photo files stay in the bucket, named by the archive.
      </p>
      <p className="mt-2 text-xs font-semibold text-slate-700">
        {recordCount.toLocaleString()} records are loaded on this station right now.
      </p>

      <ol className="mt-4 space-y-2 text-xs text-slate-600">
        <li className="flex items-start gap-2">
          <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-rose-100 text-[10px] font-black text-rose-700">1</span>
          <span>Every record is copied into your bucket under a dated archive folder. Nothing is deleted in this step.</span>
        </li>
        <li className="flex items-start gap-2">
          <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-rose-100 text-[10px] font-black text-rose-700">2</span>
          <span>The live system is erased, and only after the archive is confirmed present.</span>
        </li>
      </ol>

      <label className="mt-4 block">
        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Type DELETE ALL to arm this</span>
        <input
          value={confirmText}
          onChange={e => { setConfirmText(e.target.value); setArchived(null); setNote(null); }}
          placeholder="DELETE ALL"
          autoComplete="off"
          className="mt-1 w-full rounded-xl border border-rose-200 bg-[#FFF7F7] px-3 py-2 font-mono text-sm outline-none focus:border-rose-400"
        />
      </label>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          disabled={!armed || busy !== ''}
          onClick={runArchive}
          className="flex items-center gap-2 rounded-xl border border-slate-300 px-3.5 py-2 text-xs font-black uppercase tracking-wider text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
        >
          <Archive size={14} />
          {busy === 'archive' ? 'Archiving…' : 'Step 1 · Archive everything'}
        </button>
        <button
          disabled={!armed || !archived || busy !== '' || Boolean(wiped?.wiped)}
          onClick={runWipe}
          className="flex items-center gap-2 rounded-xl bg-rose-600 px-3.5 py-2 text-xs font-black uppercase tracking-wider text-white transition-colors hover:bg-rose-700 disabled:opacity-50"
        >
          <Eraser size={14} />
          {busy === 'wipe' ? 'Erasing…' : 'Step 2 · Delete everything'}
        </button>
      </div>

      {archived && !wiped?.wiped && (
        <p className="mt-3 rounded-xl bg-slate-50 px-3 py-2 font-mono text-[11px] text-slate-600">
          Archived at {archived.prefix} — {Object.entries(archived.counts || {}).map(([k, v]) => `${k}: ${v}`).join(' · ')}
        </p>
      )}

      {wiped?.wiped && (
        <p className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800">
          Erased. The archive is at {wiped.archivePrefix} and stays there until you delete it.
        </p>
      )}

      {note && (
        <div
          className={`mt-3 flex items-start gap-2 rounded-xl border px-3 py-2 text-xs font-medium ${
            note.kind === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {note.kind === 'ok' ? <CheckCircle2 size={14} className="mt-0.5 shrink-0" /> : <XCircle size={14} className="mt-0.5 shrink-0" />}
          <span>{note.text}</span>
        </div>
      )}
    </div>
  );
}

export default DangerZonePanel;
