import React, { useState, useEffect, useCallback } from 'react';
import {
  Smartphone, Wifi, WifiOff, RefreshCw, Users, LogIn, LogOut,
  Clock, UserCheck, Building2, AlertCircle, CheckCircle2, Activity,
  CalendarDays, Gauge
} from 'lucide-react';
import {
  PageShell, PageHero, FactGrid, FactCard, SectionCard,
  PrimaryButton, ToolbarButton, Chip, StatusPill, EmptyState
} from '@/components/ui/PageKit';
import { getAuthHeaders } from '@/lib/store';

interface MonitorGate {
  device: string;
  appVersion: string;
  platform: string;
  scannedToday: number;
  pending: number;
  lastSeen: number;
  lastSeenIso: string;
  heartbeat: boolean;
  online: boolean;
}

interface MonitorSchool {
  school: string;
  attended: number;
  departed: number;
  onCampus: number;
  totalMinutes: number;
  avgMinutes: number;
  lastEventTs: number;
  lastEventTime: string;
  gates: MonitorGate[];
}

interface MonitorTotals {
  schools: number;
  gates: number;
  onlineGates: number;
  attended: number;
  onCampus: number;
  departed: number;
  totalMinutes: number;
}

interface MonitorResponse {
  ok: boolean;
  date: string;
  generatedAt: string;
  totals: MonitorTotals;
  schools: MonitorSchool[];
  error?: string;
}

const POLL_MS = 15000;

const localDateKey = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const fmtHours = (minutes: number): string => {
  if (!Number.isFinite(minutes) || minutes <= 0) return '0 h';
  return `${(minutes / 60).toFixed(1)} h`;
};

const fmtDuration = (minutes: number): string => {
  if (!Number.isFinite(minutes) || minutes <= 0) return '—';
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
};

const fmtClock = (ms: number): string => {
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

const fmtAgo = (ms: number): string => {
  if (!ms) return 'never';
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 5000) return 'just now';
  if (diff < 60000) return `${Math.round(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.round(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.round(diff / 3600000)}h ago`;
  return `${Math.round(diff / 86400000)}d ago`;
};

export const ApkMonitorPage: React.FC = () => {
  const [data, setData] = useState<MonitorResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [date, setDate] = useState<string>(localDateKey());
  const [lastFetch, setLastFetch] = useState<number>(0);

  const load = useCallback(async (showSpinner = false) => {
    if (showSpinner) setRefreshing(true);
    try {
      const res = await fetch(`/api/attendance/monitor?date=${encodeURIComponent(date)}`, {
        headers: getAuthHeaders(),
        cache: 'no-store'
      });
      const json: MonitorResponse = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `Monitor request failed (${res.status})`);
      }
      setData(json);
      setError(null);
      setLastFetch(Date.now());
    } catch (e: any) {
      setError(e?.message || 'Unable to reach the attendance monitor');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [date]);

  useEffect(() => {
    load();
    const timer = setInterval(() => load(), POLL_MS);
    const onOnline = () => load();
    window.addEventListener('online', onOnline);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', onOnline);
    };
  }, [load]);

  const totals = data?.totals ?? {
    schools: 0, gates: 0, onlineGates: 0, attended: 0, onCampus: 0, departed: 0, totalMinutes: 0
  };
  const schools = data?.schools ?? [];

  return (
    <PageShell className="mx-auto max-w-6xl">
      <PageHero
        icon={Smartphone}
        title="School APK Monitor"
        count={`${totals.onlineGates}/${totals.gates} gates live`}
        live={totals.onlineGates > 0 ? 'APKs reporting' : false}
        subtitle="Live view of every gate phone running the StudentBridge APK. Each device checks in every 15 seconds whenever it has internet, so attendance, hours present and connection health are always current."
        actions={
          <>
            <label className="inline-flex h-9 items-center gap-2 rounded-xl border border-[#E3E9DD] bg-white px-3 text-[11px] font-bold text-[#4B5B42]">
              <CalendarDays className="h-3.5 w-3.5 text-[#5C6B51]" />
              <input
                type="date"
                value={date}
                max={localDateKey()}
                onChange={(e) => setDate(e.target.value || localDateKey())}
                className="bg-transparent text-[11px] font-bold text-[#4B5B42] outline-none"
              />
            </label>
            <ToolbarButton icon={RefreshCw} onClick={() => load(true)} disabled={refreshing}>
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </ToolbarButton>
            <PrimaryButton icon={Activity} onClick={() => setDate(localDateKey())}>
              Today
            </PrimaryButton>
          </>
        }
      >
        <FactGrid cols={5}>
          <FactCard label="Gates online" value={`${totals.onlineGates}/${totals.gates}`} hint="heartbeat < 2 min" icon={Wifi} />
          <FactCard label="Schools reporting" value={totals.schools} hint="with attendance today" icon={Building2} />
          <FactCard label="Students attended" value={totals.attended.toLocaleString()} hint="unique students scanned in" icon={UserCheck} />
          <FactCard label="On campus now" value={totals.onCampus.toLocaleString()} hint="arrived, not departed" icon={LogIn} />
          <FactCard label="Hours present" value={fmtHours(totals.totalMinutes)} hint="completed + live elapsed" icon={Clock} />
        </FactGrid>
      </PageHero>

      <div className="flex flex-wrap items-center gap-2 px-0.5">
        <Chip tone="sky" className="gap-1">
          <RefreshCw className="h-3 w-3" /> Auto-refresh 15s
        </Chip>
        {lastFetch > 0 && (
          <span className="text-[11px] font-bold text-[#7C8B70]">
            Last updated {fmtAgo(lastFetch)} · {fmtClock(lastFetch)}
          </span>
        )}
        {error && (
          <StatusPill tone="danger" dot="bg-rose-500">
            <AlertCircle className="h-3 w-3" /> {error}
          </StatusPill>
        )}
        {!error && data && (
          <StatusPill tone="lime" dot="bg-emerald-500">
            <CheckCircle2 className="h-3 w-3" /> Connected to StudentBridge edge
          </StatusPill>
        )}
      </div>

      {loading && !data && (
        <SectionCard>
          <div className="flex items-center justify-center gap-2 py-10 text-xs font-bold text-[#7C8B70]">
            <RefreshCw className="h-4 w-4 animate-spin" /> Loading gate telemetry…
          </div>
        </SectionCard>
      )}

      {!loading && schools.length === 0 && (
        <SectionCard>
          <EmptyState
            icon={Smartphone}
            title="No APK activity for this day yet"
            hint="Open the StudentBridge APK on a gate phone with internet. It checks in every 15 seconds and uploads attendance automatically, and unsynced scans are pushed as soon as the phone regains signal."
          />
        </SectionCard>
      )}

      {schools.map((s) => {
        const onlineGates = s.gates.filter((g) => g.online).length;
        return (
          <SectionCard
            key={s.school}
            title={s.school}
            subtitle={`${s.gates.length} gate${s.gates.length === 1 ? '' : 's'} · last scan ${s.lastEventTime || '—'}`}
            icon={Building2}
            actions={
              <>
                <Chip tone={onlineGates > 0 ? 'lime' : 'amber'}>
                  {onlineGates > 0
                    ? <><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> {onlineGates} live</>
                    : <><WifiOff className="h-3 w-3" /> Offline</>}
                </Chip>
                <Chip tone="neutral">{s.attended.toLocaleString()} attended</Chip>
              </>
            }
          >
            <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-5">
              <div className="rounded-xl border border-[#EDF4E5] bg-[#FBFDF7] px-3 py-2">
                <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-[#7C8B70]">
                  <UserCheck className="h-3 w-3" /> Attended
                </div>
                <div className="mt-0.5 text-lg font-black tabular-nums text-[#0B1118]">{s.attended.toLocaleString()}</div>
              </div>
              <div className="rounded-xl border border-[#EDF4E5] bg-[#FBFDF7] px-3 py-2">
                <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-[#7C8B70]">
                  <LogIn className="h-3 w-3" /> On campus
                </div>
                <div className="mt-0.5 text-lg font-black tabular-nums text-[#0B1118]">{s.onCampus.toLocaleString()}</div>
              </div>
              <div className="rounded-xl border border-[#EDF4E5] bg-[#FBFDF7] px-3 py-2">
                <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-[#7C8B70]">
                  <LogOut className="h-3 w-3" /> Departed
                </div>
                <div className="mt-0.5 text-lg font-black tabular-nums text-[#0B1118]">{s.departed.toLocaleString()}</div>
              </div>
              <div className="rounded-xl border border-[#EDF4E5] bg-[#FBFDF7] px-3 py-2">
                <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-[#7C8B70]">
                  <Clock className="h-3 w-3" /> Hours present
                </div>
                <div className="mt-0.5 text-lg font-black tabular-nums text-[#0B1118]">{fmtHours(s.totalMinutes)}</div>
              </div>
              <div className="rounded-xl border border-[#EDF4E5] bg-[#FBFDF7] px-3 py-2">
                <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-[#7C8B70]">
                  <Gauge className="h-3 w-3" /> Avg stay
                </div>
                <div className="mt-0.5 text-lg font-black tabular-nums text-[#0B1118]">{fmtDuration(s.avgMinutes)}</div>
              </div>
            </div>

            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[560px] border-separate border-spacing-0 text-left text-xs">
                <thead>
                  <tr className="text-[10px] font-black uppercase tracking-wide text-[#7C8B70]">
                    <th className="border-b border-[#EDF4E5] px-2 py-2">Gate / Device</th>
                    <th className="border-b border-[#EDF4E5] px-2 py-2">Status</th>
                    <th className="border-b border-[#EDF4E5] px-2 py-2 text-right">Scanned today</th>
                    <th className="border-b border-[#EDF4E5] px-2 py-2 text-right">Unsynced</th>
                    <th className="border-b border-[#EDF4E5] px-2 py-2">APK</th>
                    <th className="border-b border-[#EDF4E5] px-2 py-2">Last check-in</th>
                  </tr>
                </thead>
                <tbody>
                  {s.gates.map((g) => (
                    <tr key={g.device} className="text-[#2B3A22]">
                      <td className="border-b border-[#F3F7EE] px-2 py-2 font-bold">{g.device}</td>
                      <td className="border-b border-[#F3F7EE] px-2 py-2">
                        {g.online ? (
                          <span className="inline-flex items-center gap-1 text-[10px] font-black text-emerald-600">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> LIVE
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px] font-black text-amber-600">
                            <span className="h-1.5 w-1.5 rounded-full bg-amber-500" /> OFFLINE
                          </span>
                        )}
                      </td>
                      <td className="border-b border-[#F3F7EE] px-2 py-2 text-right tabular-nums font-bold">{g.scannedToday.toLocaleString()}</td>
                      <td className="border-b border-[#F3F7EE] px-2 py-2 text-right tabular-nums">
                        <span className={g.pending > 0 ? 'font-black text-amber-600' : 'font-bold text-[#8A9680]'}>
                          {g.pending.toLocaleString()}
                        </span>
                      </td>
                      <td className="border-b border-[#F3F7EE] px-2 py-2 font-medium text-[#5C6B51]">
                        {g.appVersion ? `v${g.appVersion}` : g.heartbeat ? '—' : 'event only'}
                      </td>
                      <td className="border-b border-[#F3F7EE] px-2 py-2">
                        <div className="font-bold">{fmtAgo(g.lastSeen)}</div>
                        <div className="text-[10px] text-[#8A9680]">{fmtClock(g.lastSeen)}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-3 text-[10px] font-medium text-[#8A9680]">
              <span className="inline-flex items-center gap-1"><Users className="h-3 w-3" /> {s.attended} students · {fmtDuration(s.avgMinutes)} average stay</span>
              <span className="inline-flex items-center gap-1"><Clock className="h-3 w-3" /> live hours include students still on campus</span>
            </div>
          </SectionCard>
        );
      })}
    </PageShell>
  );
};
