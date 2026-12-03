/* Account-wide plan usage (5-hour rolling window + weekly window), read from
 * the same OAuth credential Claude Code itself uses.
 *
 * This calls Anthropic's internal `/api/oauth/usage` endpoint — the same one
 * the CLI's own `/status` output is built from. It's not part of the public
 * API, so treat failures as "unavailable" rather than fatal.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const CREDENTIALS_PATH = path.join(os.homedir(), '.claude', '.credentials.json');
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_SCOPE = 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';

function readCredentials() {
  const raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
  const oauth = raw.claudeAiOauth;
  if (!oauth || !oauth.accessToken) throw new Error('no Claude OAuth credentials found');
  return oauth;
}

function writeCredentials(oauth) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')); } catch {}
  raw.claudeAiOauth = { ...raw.claudeAiOauth, ...oauth };
  fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(raw, null, 2));
}

async function refreshAccessToken(oauth) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: oauth.refreshToken,
      client_id: CLIENT_ID,
      scope: OAUTH_SCOPE,
    }),
  });
  if (!res.ok) throw new Error(`token refresh failed: ${res.status}`);
  const body = await res.json();
  const next = {
    ...oauth,
    accessToken: body.access_token,
    refreshToken: body.refresh_token || oauth.refreshToken,
    expiresAt: Date.now() + body.expires_in * 1000,
    refreshTokenExpiresAt: body.refresh_token_expires_in
      ? Date.now() + body.refresh_token_expires_in * 1000
      : oauth.refreshTokenExpiresAt,
  };
  writeCredentials(next);
  return next;
}

// Refreshes ahead of expiry (60s of slack) so the usage call doesn't race it.
async function getValidOAuth() {
  let oauth = readCredentials();
  if (!oauth.expiresAt || oauth.expiresAt - Date.now() < 60_000) {
    oauth = await refreshAccessToken(oauth);
  }
  return oauth;
}

// Normalizes the per-window entries the endpoint returns (keyed by rate-limit
// window name) into a flat, UI-friendly shape. `utilization` here is already
// a 0-100 percent (not a fraction) and `resets_at` is an ISO timestamp string
// — confirmed against the live endpoint, which differs slightly from what the
// CLI binary's internal field names implied.
function normalize(oauth, raw) {
  const limits = Array.isArray(raw && raw.limits) ? raw.limits : [];
  const findLimit = (kind) => limits.find((l) => l.kind === kind) || null;

  const pick = (key, limitKind) => {
    const w = raw && raw[key];
    if (!w || typeof w.utilization !== 'number') return null;
    const l = limitKind ? findLimit(limitKind) : null;
    return {
      percent: w.utilization,
      resetsAt: w.resets_at ? Date.parse(w.resets_at) : null,
      severity: l ? l.severity : null,
    };
  };

  const spend = raw && raw.spend;
  return {
    subscriptionType: oauth.subscriptionType || null,
    rateLimitTier: oauth.rateLimitTier || null,
    fiveHour: pick('five_hour', 'session'),
    sevenDay: pick('seven_day', 'weekly_all'),
    sevenDayOpus: pick('seven_day_opus'),
    sevenDaySonnet: pick('seven_day_sonnet'),
    spend: spend && spend.enabled
      ? { percent: spend.percent, usedMinor: spend.used?.amount_minor, currency: spend.used?.currency }
      : null,
  };
}

// Two sources. The live one: every Claude reply in a session carries the
// plan's rate-limit headers, and the bridge mod passes them on
// (session.measure's `rateLimits`) — free, current while anything is
// working, and never rate-limited. The endpoint above is the fallback for
// when nothing has run yet (or the CLI has no mods); it started answering
// 429 to the app's polling (every tab, on every machine, each minute), so it
// is now called at most every 5 minutes, skipped while live figures are
// fresh, and left alone for as long as a 429 says.
let live = null;            // { fiveHour, sevenDay, at }
let cache = null;           // last good endpoint reading
let cacheAt = 0;
let backoffUntil = 0;
let lastError = null;
const CACHE_MS = 5 * 60_000;
const LIVE_FRESH_MS = 10 * 60_000;
const BACKOFF_429_MS = 15 * 60_000;
const BACKOFF_MS = 2 * 60_000;

function liveWindow(list, kind) {
  const r = list.find(x => x.kind === kind);
  if (!r) return null;
  return { percent: r.percentUsed, resetsAt: r.resetsAt ? Date.parse(r.resetsAt) || null : null, severity: null };
}

function setLive(list, now = Date.now()) {
  if (!Array.isArray(list) || !list.length) return;
  const fiveHour = liveWindow(list, 'five_hour');
  const sevenDay = liveWindow(list, 'seven_day');
  if (!fiveHour && !sevenDay) return;
  live = { fiveHour: fiveHour || (live && live.fiveHour), sevenDay: sevenDay || (live && live.sevenDay), at: now };
}

async function fetchEndpoint(now) {
  const oauth = await getValidOAuth();
  const res = await fetch(USAGE_URL, {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oauth.accessToken}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    const retry = Number(res.headers.get('retry-after'));
    backoffUntil = now + (res.status === 429 ? (retry > 0 ? retry * 1000 : BACKOFF_429_MS) : BACKOFF_MS);
    throw new Error(`usage fetch failed: ${res.status}`);
  }
  cache = normalize(oauth, await res.json());
  cacheAt = now;
}

async function getPlanUsage({ now = Date.now(), fetcher = fetchEndpoint } = {}) {
  const liveFresh = live && now - live.at < LIVE_FRESH_MS;
  if (!liveFresh && now - cacheAt > CACHE_MS && now >= backoffUntil) {
    try { await fetcher(now); lastError = null; } catch (err) {
      lastError = err;
      if (now >= backoffUntil) backoffUntil = now + BACKOFF_MS;
    }
  }
  if (!cache && !live) throw lastError || new Error('no usage reading yet');
  // The newer source wins for the two main windows; the endpoint alone has
  // the per-model splits and the limit severity, kept as they were.
  const base = cache || {
    subscriptionType: null, rateLimitTier: null, fiveHour: null, sevenDay: null,
    sevenDayOpus: null, sevenDaySonnet: null, spend: null,
  };
  const useLive = live && (!cache || live.at >= cacheAt);
  const merge = (fromLive, fromCache) => (fromLive ? { ...fromLive, severity: fromCache ? fromCache.severity : null } : fromCache);
  return {
    ...base,
    fiveHour: useLive ? merge(live.fiveHour, base.fiveHour) : base.fiveHour,
    sevenDay: useLive ? merge(live.sevenDay, base.sevenDay) : base.sevenDay,
    source: useLive ? 'live' : 'endpoint',
    asOf: useLive ? live.at : cacheAt,
  };
}

function _reset() {
  live = null; cache = null; cacheAt = 0; backoffUntil = 0; lastError = null;
}

module.exports = { getPlanUsage, setLive, normalize, _reset };
