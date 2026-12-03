import { writable } from 'svelte/store';

export type UsageWindow = {
  percent: number;
  resetsAt: number | null;
  severity: string | null;
};

export type PlanUsage = {
  subscriptionType: string | null;
  rateLimitTier: string | null;
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  sevenDayOpus: UsageWindow | null;
  sevenDaySonnet: UsageWindow | null;
  spend: { percent: number; usedMinor: number; currency: string } | null;
  // 'live': from Claude's own replies in a session (via the bridge mod);
  // 'endpoint': from the usage endpoint. asOf: when that reading was taken.
  source?: 'live' | 'endpoint';
  asOf?: number;
};

export const planUsage = writable<PlanUsage | null>(null);
// Set once a fetch fails, so the UI can hide the widget rather than show stale data.
export const planUsageError = writable<string | null>(null);

// Polls this server only, which answers from what it already has.
const POLL_MS = 30_000;

// A reading taken before its window reset is out of date: the window is empty.
function rolled(w: UsageWindow | null): UsageWindow | null {
  if (w && w.resetsAt && w.resetsAt < Date.now()) return { ...w, percent: 0, resetsAt: null };
  return w;
}

async function refresh() {
  try {
    const res = await fetch('/api/plan-usage');
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `HTTP ${res.status}`);
    const u: PlanUsage = await res.json();
    planUsage.set({ ...u, fiveHour: rolled(u.fiveHour), sevenDay: rolled(u.sevenDay) });
    planUsageError.set(null);
  } catch (err) {
    planUsageError.set(err instanceof Error ? err.message : String(err));
  }
}

refresh();
setInterval(refresh, POLL_MS);
