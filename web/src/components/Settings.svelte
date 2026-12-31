<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { config, saveConfig, type SyncRepo } from '../stores/config';
  import { theme, fontSize, type Theme } from '../stores/theme';
  import { showSettings, toast } from '../stores/ui';
  import { build } from '../stores/build';
  import { notificationsEnabled, soundEnabled, requestNotifications } from '../lib/notify';
  import { pushState, enablePush, disablePush, testPush } from '../lib/push';
  import { conn, type ConnStatus } from '../lib/connection';
  import { sessions } from '../stores/sessions';
  import Icon from './Icon.svelte';
  import PathPicker from './PathPicker.svelte';

  // Initialize local form state from the current config snapshot.
  let repoUrl = $state($config.repoUrl);
  let branch = $state($config.branch);
  let autoSync = $state($config.autoSync);
  let autoResume = $state($config.autoResume);

  async function togglePush() {
    const err = $pushState === 'on' ? (await disablePush(), null) : await enablePush();
    toast(err ? `push: ${err}` : $pushState === 'on' ? 'push notifications on for this device' : 'push notifications off for this device');
  }
  async function sendTestPush() {
    const err = await testPush();
    toast(err ? `push: ${err}` : 'test sent — it should arrive in a few seconds');
  }

  // ---- remote access through a Cloudflare Tunnel + Access (remoteAccess.js) ----
  let remoteHost = $state($config.remote?.hostname ?? '');
  let remoteTeam = $state($config.remote?.teamDomain ?? '');
  let remoteAud = $state($config.remote?.aud ?? '');
  const remoteFilled = $derived([remoteHost, remoteTeam, remoteAud].filter((v) => v.trim()).length);
  // Opened through the tunnel: changing these can lock this very page out.
  const viewingRemotely = location.hostname !== '127.0.0.1' && location.hostname !== 'localhost';

  // ---- workspace repo sync (clone/pull a fixed list of repos into a fixed
  // root folder, independent of any session's own cwd) ----
  let syncWorkDir = $state($config.syncWorkDir);
  let syncRepos = $state<SyncRepo[]>([...$config.syncRepos]);
  // ---- scanning a folder for checkouts ----
  // The repo list is a provisioning list — name, url, branch — and typing it out
  // by hand is worst exactly when it matters most: a fresh machine with the
  // projects already cloned. So offer to read them off the disk instead.
  type Found = { name: string; path: string; url: string; branch: string; noRemote: boolean };
  let scanPhase = $state<'idle' | 'scanning' | 'done'>('idle');
  let scanMessage = $state('');
  let scanFound = $state<Found[]>([]);
  let scanPicked = $state<Record<string, boolean>>({});

  // Already in the list, so it can be shown as such rather than offered again.
  function alreadyListed(r: Found) {
    return syncRepos.some((s) => s.url === r.url || s.name === r.name);
  }
  const scanAddable = $derived(scanFound.filter((r) => !r.noRemote && !alreadyListed(r)));
  const scanPickedCount = $derived(scanAddable.filter((r) => scanPicked[r.url]).length);

  function scanForRepos() {
    const dir = syncWorkDir.trim();
    if (!dir) { toast('set a workspace root folder first'); return; }
    scanPhase = 'scanning';
    scanMessage = '';
    scanFound = [];
    conn.send({ type: 'scanrepos', dir });
  }

  function addScanned() {
    const picked = scanAddable.filter((r) => scanPicked[r.url]);
    if (!picked.length) return;
    syncRepos = [
      ...syncRepos,
      ...picked.map((r) => ({ name: r.name, url: r.url, branch: r.branch || '' })),
    ];
    toast(`added ${picked.length} repo${picked.length === 1 ? '' : 's'} — Save to keep them`);
    scanPhase = 'idle';
  }

  let newRepoName = $state('');
  let newRepoUrl = $state('');
  let newRepoBranch = $state('');

  function addSyncRepo() {
    const name = newRepoName.trim();
    const url = newRepoUrl.trim();
    if (!name || !url) {
      toast('repo needs a name and a URL');
      return;
    }
    const branch = newRepoBranch.trim();
    syncRepos = [...syncRepos, branch ? { name, url, branch } : { name, url }];
    newRepoName = '';
    newRepoUrl = '';
    newRepoBranch = '';
  }

  function removeSyncRepo(index: number) {
    syncRepos = syncRepos.filter((_, i) => i !== index);
  }

  type SyncAllPhase = 'idle' | 'running' | 'ok' | 'error';
  let syncAllPhase = $state<SyncAllPhase>('idle');
  let syncAllLog = $state('');
  let syncAllMessage = $state('');
  // The one repo being synced, or null for the whole list.
  let syncOne = $state<string | null>(null);

  function runSyncAll(name: string | null = null) {
    // Persist whatever's currently in the form first, so a repo you just
    // added (but haven't hit "Save" for) is included in this run.
    saveConfig({ syncWorkDir: syncWorkDir.trim(), syncRepos });
    syncAllLog = '';
    syncAllMessage = '';
    syncOne = name;
    syncAllPhase = 'running';
    conn.send(name ? { type: 'syncall', name } : { type: 'syncall' });
  }

  function closeSyncAllPanel() {
    syncAllPhase = 'idle';
  }

  // ---- app self-update ----
  type UpdatePhase = 'idle' | 'confirm' | 'running' | 'ok' | 'error';
  let updatePhase = $state<UpdatePhase>('idle');
  let updateLog = $state('');
  let updateMessage = $state('');
  // Set when the server refused for lack of `force` — turns the failure panel
  // into a second confirmation rather than a dead end.
  let updateNeedsForce = $state(false);
  let updateBusy = $state<{ id: string; title: string }[]>([]);
  let connStatus = $state<ConnStatus>('connecting');
  let awaitingReconnect = $state(false);
  // A successful update does NOT always mean a restart. A packaged install
  // (.exe/.deb) can't rewrite itself, so its "update" is a check against the
  // release feed: it succeeds, changes nothing, and stays running. Treating
  // that as a restart left the panel spinning on "restarting…" for a reboot
  // that was never coming, with no way out but closing the app.
  let updateRestarting = $state(false);
  let updateUrl = $state('');
  let updateLatest = $state('');

  // Updating restarts the server, which kills every live pty. That costs two
  // different things, so the confirm dialog names them separately: a session
  // mid-turn can lose the reply Claude is still streaming, while a live-but-idle
  // one only loses its scrollback and comes back needing Resume.
  let liveSessions = $derived($sessions.filter((s) => s.status !== 'stopped'));
  let busySessions = $derived(liveSessions.filter((s) => s.busy));
  let idleSessions = $derived(liveSessions.filter((s) => !s.busy));

  let busyNote = $derived(
    busySessions.length === 1
      ? '1 session is working right now — restarting will cut it off mid-turn:'
      : `${busySessions.length} sessions are working right now — restarting will cut them off mid-turn:`
  );
  let idleNote = $derived(
    idleSessions.length === 0
      ? ''
      : `${idleSessions.length} ${busySessions.length ? 'other ' : ''}session${
          idleSessions.length === 1 ? ' is' : 's are'
        } running but idle — ${
          idleSessions.length === 1 ? "it'll" : "they'll"
        } come back as “stopped” and need Resume, and terminal scrollback is lost.`
  );

  function askUpdate() {
    updatePhase = 'confirm';
  }

  // ---- backup / restore ----
  // Two things travel together when you move machines: this app's session list,
  // and the Claude CLI's conversation history for each of those folders. The
  // history is the big part (hundreds of MB), so the size is shown up front.
  type BackupPhase = 'idle' | 'confirm' | 'running' | 'ok' | 'error';
  let backupPhase = $state<BackupPhase>('idle');
  let backupDest = $state('');
  let backupIncludeHistory = $state(true);
  let backupMessage = $state('');
  type AtRisk = { title: string; dirty: number; unpushed: number; noUpstream: boolean };
  let backupPlan = $state<{
    sessionCount: number; totalBytes: number;
    repoCount: number; plainCount: number; commonRoot: string; atRisk: AtRisk[];
  } | null>(null);

  type RestorePhase = 'idle' | 'confirm' | 'running' | 'ok' | 'error';
  let restorePhase = $state<RestorePhase>('idle');
  let restoreSrc = $state('');
  // The simple path: one folder, and the old root is read from the backup.
  let restoreWorkDir = $state('');
  // Escape hatch for a v1 backup (no recorded root) or an unusual layout.
  let restoreAdvanced = $state(false);
  let restoreFrom = $state('');
  let restoreTo = $state('');
  let restoreMessage = $state('');
  let restoreLog = $state<string[]>([]);
  let restoreLiveLog = $state('');
  let restorePreview = $state<{ message: string; log: string[] } | null>(null);

  function humanBytes(n: number) {
    if (!n) return '0';
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
    return n >= 1024 * 1024 * 1024
      ? (n / 1024 / 1024 / 1024).toFixed(1) + ' GB'
      : (n / 1024 / 1024).toFixed(0) + ' MB';
  }

  // The remap is only sent when both halves are filled in; a half-filled pair
  // would silently rewrite nothing and look like the feature is broken.
  function remapArg() {
    if (!restoreAdvanced) return undefined;
    const from = restoreFrom.trim();
    const to = restoreTo.trim();
    return from && to ? { [from]: to } : undefined;
  }

  // In simple mode the server derives the remap from the backup's recorded root
  // and clones every project into this folder. Mutually exclusive with remapArg.
  function workDirArg() {
    return restoreAdvanced ? undefined : (restoreWorkDir.trim() || undefined);
  }

  function askBackup() {
    backupMessage = '';
    backupPlan = null;
    backupPhase = 'confirm';
    conn.send({ type: 'backupplan' });
  }

  function confirmBackup() {
    if (!backupDest.trim()) { toast('pick a destination folder'); return; }
    backupMessage = '';
    backupPhase = 'running';
    conn.send({ type: 'backup', dest: backupDest.trim(), includeTranscripts: backupIncludeHistory });
  }

  function askRestore() {
    restoreMessage = '';
    restoreLog = [];
    restoreLiveLog = '';
    restorePreview = null;
    restorePhase = 'confirm';
  }

  function previewRestore() {
    if (!restoreSrc.trim()) { toast('pick the backup folder'); return; }
    if (!restoreAdvanced && !restoreWorkDir.trim()) { toast('pick the working folder'); return; }
    restorePreview = null;
    conn.send({
      type: 'restoreplan', src: restoreSrc.trim(),
      workDir: workDirArg(), remap: remapArg(),
    });
  }

  function confirmRestore() {
    if (!restoreSrc.trim()) { toast('pick the backup folder'); return; }
    if (!restoreAdvanced && !restoreWorkDir.trim()) { toast('pick the working folder'); return; }
    restoreMessage = '';
    restoreLiveLog = '';
    restorePhase = 'running';
    conn.send({
      type: 'restore', src: restoreSrc.trim(),
      workDir: workDirArg(), remap: remapArg(),
    });
  }

  function closeBackup() { backupPhase = 'idle'; }
  function closeRestore() { restorePhase = 'idle'; }

  // ---- path picker ----
  // One dialog serves all three fields; `picker` says which one asked, so the
  // chosen path goes back to the right place.
  type PickerKind = null | 'backupDest' | 'restoreSrc' | 'restoreWorkDir';
  let picker = $state<PickerKind>(null);

  const pickerConfig = {
    backupDest: {
      title: 'Where to save the backup',
      mode: 'folder' as const,
      fileExt: '',
      hint: 'Pick a folder and a dated .zip is written inside it. Type a path ending in .zip to name the file yourself.',
    },
    restoreSrc: {
      title: 'Choose the backup to restore',
      mode: 'either' as const,
      fileExt: '.zip',
      hint: 'Pick a .zip, or open the folder a backup was written to and use that.',
    },
    restoreWorkDir: {
      title: 'Working folder on this machine',
      mode: 'folder' as const,
      fileExt: '',
      hint: "Projects are recreated under here. It doesn't have to exist yet — type a path if you want a new one.",
    },
  };

  // Start browsing from whatever's already typed, so reopening the dialog doesn't
  // lose your place.
  function pickerStart(kind: Exclude<PickerKind, null>) {
    if (kind === 'backupDest') return backupDest.trim();
    if (kind === 'restoreSrc') return restoreSrc.trim();
    return restoreWorkDir.trim();
  }

  function onPicked(p: string) {
    if (picker === 'backupDest') backupDest = p;
    else if (picker === 'restoreSrc') { restoreSrc = p; restorePreview = null; }
    else if (picker === 'restoreWorkDir') { restoreWorkDir = p; restorePreview = null; }
    picker = null;
  }

  function cancelUpdate() {
    updatePhase = 'idle';
  }

  function updateBackdrop(e: MouseEvent) {
    if (e.target === e.currentTarget) cancelUpdate();
  }

  function confirmUpdate() {
    updateLog = '';
    updateMessage = '';
    updateNeedsForce = false;
    updateBusy = [];
    awaitingReconnect = false;
    updateRestarting = false;
    updateUrl = '';
    updateLatest = '';
    updatePhase = 'running';
    // `force` means "the user saw the busy warning and chose to go ahead". Sending
    // it only in that case lets the server catch a session that went busy while
    // this dialog was open. If the server disagrees with this view — it often
    // does, since the app usually hosts the very session doing the updating — it
    // answers with needsForce and the user re-confirms via forceUpdate().
    conn.send({ type: 'update', force: busySessions.length > 0 });
  }

  // "Yes, I've now seen exactly who is busy — do it anyway."
  function forceUpdate() {
    updateLog = '';
    updateMessage = '';
    updateNeedsForce = false;
    updateBusy = [];
    awaitingReconnect = false;
    updateRestarting = false;
    updateUrl = '';
    updateLatest = '';
    updatePhase = 'running';
    conn.send({ type: 'update', force: true });
  }

  function closeUpdatePanel() {
    updatePhase = 'idle';
  }

  // Once the server tells us the update succeeded, it's about to restart —
  // watch the existing reconnecting-WebSocket status for the drop-then-reconnect,
  // then hard-reload — the update just rebuilt the frontend bundle too, and this
  // tab is still running the OLD one in memory until the page actually reloads.
  $effect(() => {
    // Only when the server said it is restarting. Otherwise there is no socket
    // drop to wait for and this would spin forever.
    if (updatePhase !== 'ok' || !updateRestarting) return;
    if (connStatus !== 'connected') {
      awaitingReconnect = true;
    } else if (awaitingReconnect) {
      awaitingReconnect = false;
      toast('update successful — reloading…');
      setTimeout(() => location.reload(), 600);
    }
  });

  let unsubUpdateMsg: (() => void) | null = null;

  // ---- recent remote access (server/accessLog.js) ----
  type AccessEntry = {
    id: string; kind: 'connect' | 'refused'; start: number; end?: number; cut?: boolean;
    email?: string; ip: string; country: string; ua: string;
    reason?: string; count?: number; last?: number; path?: string;
  };
  let accessEntries = $state<AccessEntry[] | null>(null);
  function loadAccess() { conn.send({ type: 'accesslog' }); }

  function browserOf(ua: string): string {
    if (!ua) return 'unknown browser';
    const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows'
      : /Mac OS/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : '';
    const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome'
      : /Safari\//.test(ua) ? 'Safari' : /curl|python|Go-http|wget/i.test(ua) ? ua.split(/[\s/]/)[0] : 'browser';
    return os ? `${br} on ${os}` : br;
  }
  function when(ts: number): string {
    const d = new Date(ts);
    const today = new Date().toDateString() === d.toDateString();
    return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function lasted(e: AccessEntry): string {
    if (!e.end) return 'connected now';
    if (e.cut) return 'until a restart';
    const m = Math.round((e.end - e.start) / 60000);
    return m < 1 ? 'under a minute' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  }

  onMount(() => {
    loadAccess();
    unsubUpdateMsg = conn.on((m) => {
      if (m.type === 'accesslog') {
        accessEntries = m.entries ?? [];
      } else if (m.type === 'updatestart') {
        updateLog = '';
        updateMessage = '';
        updatePhase = 'running';
      } else if (m.type === 'updatelog') {
        updateLog += m.data ?? '';
      } else if (m.type === 'updatedone') {
        updateMessage = m.message || '';
        updateNeedsForce = !m.ok && !!m.needsForce;
        updateBusy = m.busy || [];
        updateRestarting = !!m.restarting;
        updateUrl = m.url || '';
        updateLatest = m.latest || '';
        updatePhase = m.ok ? 'ok' : 'error';
      } else if (m.type === 'scanrepos') {
        scanPhase = 'done';
        scanMessage = m.message || '';
        scanFound = m.repos || [];
        // Pre-tick everything worth adding: the common case is "yes, all of them".
        const next: Record<string, boolean> = {};
        for (const r of scanFound) if (!r.noRemote && !alreadyListed(r)) next[r.url] = true;
        scanPicked = next;
      } else if (m.type === 'backupplan') {
        backupPlan = m.ok ? {
          sessionCount: m.sessionCount, totalBytes: m.totalBytes,
          repoCount: m.repoCount ?? 0, plainCount: m.plainCount ?? 0,
          commonRoot: m.commonRoot || '', atRisk: m.atRisk || [],
        } : null;
        if (!m.ok) backupMessage = m.message || '';
      } else if (m.type === 'backupdone') {
        backupMessage = m.message || '';
        backupPhase = m.ok ? 'ok' : 'error';
      } else if (m.type === 'restoreplan') {
        restorePreview = { message: m.message || '', log: m.log || [] };
      } else if (m.type === 'restorestart') {
        restoreLiveLog = '';
        restorePhase = 'running';
      } else if (m.type === 'restorelog') {
        restoreLiveLog += m.data ?? '';
      } else if (m.type === 'restoredone') {
        restoreMessage = m.message || '';
        restoreLog = m.log || [];
        restorePhase = m.ok ? 'ok' : 'error';
        // reloadFromDisk() already pushed the new list to every tab; say so, so
        // nobody restarts the app expecting it to be necessary.
        if (m.ok && m.reloaded) restoreMessage += ' Session list reloaded — no restart needed.';
        else if (m.ok) restoreMessage += ' Restart the app to pick up the restored sessions.';
      } else if (m.type === 'syncallstart') {
        syncOne = m.name ?? null;
        syncAllLog = '';
        syncAllMessage = '';
        syncAllPhase = 'running';
      } else if (m.type === 'syncalllog') {
        syncAllLog += m.data ?? '';
      } else if (m.type === 'syncalldone') {
        syncAllMessage = m.message || '';
        syncAllPhase = m.ok ? 'ok' : 'error';
        if (m.ok) toast(syncOne ? `${syncOne} synced` : 'workspace repos synced');
      }
    });
    return conn.onStatus((s) => (connStatus = s));
  });

  onDestroy(() => {
    unsubUpdateMsg?.();
  });

  const themes: { value: Theme; label: string }[] = [
    { value: 'dark', label: 'Dark' },
    { value: 'light', label: 'Light' },
    { value: 'system', label: 'System' },
  ];

  function close() {
    showSettings.set(false);
  }

  function backdrop(e: MouseEvent) {
    if (e.target === e.currentTarget) close();
  }

  function save() {
    saveConfig({
      repoUrl: repoUrl.trim(),
      branch: branch.trim(),
      autoSync,
      autoResume,
      syncWorkDir: syncWorkDir.trim(),
      syncRepos,
      remote: { hostname: remoteHost.trim(), teamDomain: remoteTeam.trim(), aud: remoteAud.trim() },
    });
    toast('settings saved');
    close();
  }

  // Requesting the OS permission is async and may be denied — reflect the
  // resulting store value rather than assuming the checkbox click succeeded.
  // ---- tabs: the sections grouped, one group shown at a time ----
  // Every section stays mounted (only hidden), so an edit on one tab is still
  // there when Save is pressed from another.
  type TabId = 'general' | 'repos' | 'remote' | 'backup' | 'app';
  const TABS: { id: TabId; label: string; icon: string }[] = [
    { id: 'general', label: 'General', icon: 'settings' },
    { id: 'repos', label: 'Repos', icon: 'git-branch' },
    { id: 'remote', label: 'Remote access', icon: 'globe' },
    { id: 'backup', label: 'Backup', icon: 'download' },
    { id: 'app', label: 'App', icon: 'refresh' },
  ];
  function lastTab(): TabId {
    try {
      const t = localStorage.getItem('settingsTab');
      if (TABS.some((x) => x.id === t)) return t as TabId;
    } catch {}
    return 'general';
  }
  let tab = $state<TabId>(lastTab());
  $effect(() => { try { localStorage.setItem('settingsTab', tab); } catch {} });

  async function onNotifToggle(e: Event) {
    const checked = (e.currentTarget as HTMLInputElement).checked;
    if (checked) await requestNotifications();
    else notificationsEnabled.set(false);
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
<div class="overlay" onclick={backdrop}>
  <div class="modal settings-modal">
    <h3>Settings</h3>

    <div class="settings-main">
    <div class="stabs" role="tablist" aria-label="Settings sections">
      {#each TABS as t (t.id)}
        <button type="button" role="tab" class="stab" class:on={tab === t.id} aria-selected={tab === t.id} onclick={() => (tab = t.id)}>
          <Icon name={t.icon} size={14} /> {t.label}
        </button>
      {/each}
    </div>
    <div class="form-body" role="tabpanel">
      <section class:off={tab !== 'repos'}>
        <div class="eyebrow">GitHub sync</div>

        <div class="field">
          <label for="set-repo">Repository URL</label>
          <input
            id="set-repo"
            type="text"
            placeholder="https://github.com/you/repo.git"
            bind:value={repoUrl}
          />
        </div>

        <div class="field">
          <label for="set-branch">Branch</label>
          <input
            id="set-branch"
            type="text"
            placeholder="main (leave blank for default)"
            bind:value={branch}
          />
        </div>

        <div class="field">
          <label class="check-row" for="set-autosync">
            <input id="set-autosync" type="checkbox" bind:checked={autoSync} />
            Auto-sync on open
          </label>
          <div class="hint">
            Pulls/clones the repo into the working folder each time a session opens.
          </div>
        </div>
      </section>

      <section class:off={tab !== 'repos'}>
        <div class="eyebrow">Workspace repos</div>
        <div class="hint">
          Clone/pull a fixed list of repos into their own folders under one root — for
          syncing several repos at once before you start work, independent of any open
          session. The <Icon name="refresh" size={11} /> on a repo syncs just that one.
          Pulls are fast-forward only, so local commits are never overwritten.
        </div>

        <div class="field">
          <label for="set-syncdir">Workspace root folder</label>
          <input
            id="set-syncdir"
            type="text"
            placeholder="D:\Users\you\Documents\NocVault"
            bind:value={syncWorkDir}
          />
          <div class="btn-row scan-row">
            <button type="button" onclick={scanForRepos} disabled={scanPhase === 'scanning'}>
              {scanPhase === 'scanning' ? 'Scanning…' : 'Scan folder for repos'}
            </button>
            <span class="hint inline">Reads the checkouts already in that folder.</span>
          </div>
        </div>

        {#if scanPhase === 'done'}
          <div class="scan-result">
            <div class="update-status">{scanMessage}</div>
            {#if scanAddable.length}
              <ul class="scan-list">
                {#each scanAddable as r (r.url)}
                  <li>
                    <label class="check-row">
                      <input type="checkbox" bind:checked={scanPicked[r.url]} />
                      <span class="repo-name">{r.name}</span>
                      <span class="repo-url">{r.url}{r.branch ? ` @ ${r.branch}` : ''}</span>
                    </label>
                  </li>
                {/each}
              </ul>
              <div class="btn-row">
                <button type="button" class="primary" onclick={addScanned} disabled={!scanPickedCount}>
                  Add {scanPickedCount} to the list
                </button>
                <button type="button" onclick={() => (scanPhase = 'idle')}>Cancel</button>
              </div>
            {:else}
              <p class="hint">
                Nothing new to add — everything found is already listed, or has no
                remote to clone from.
              </p>
              <div class="btn-row">
                <button type="button" onclick={() => (scanPhase = 'idle')}>Close</button>
              </div>
            {/if}
          </div>
        {/if}

        {#if syncRepos.length > 0}
          <div class="repo-list">
            {#each syncRepos as repo, i (repo.name + repo.url)}
              <div class="repo-row">
                <div class="repo-info">
                  <span class="repo-name">{repo.name}</span>
                  <span class="repo-url">{repo.url}{repo.branch ? ` @ ${repo.branch}` : ''}</span>
                </div>
                <button
                  type="button"
                  class="icon-btn"
                  onclick={() => runSyncAll(repo.name)}
                  disabled={syncAllPhase !== 'idle'}
                  title="Sync only {repo.name}"
                  aria-label="Sync {repo.name}"
                >
                  <Icon name="refresh" size={14} />
                </button>
                <button type="button" class="icon-btn" onclick={() => removeSyncRepo(i)} aria-label="Remove repo">
                  <Icon name="x" size={14} />
                </button>
              </div>
            {/each}
          </div>
        {/if}

        <div class="add-repo-row">
          <input type="text" placeholder="name" bind:value={newRepoName} />
          <input type="text" placeholder="https://github.com/you/repo.git" bind:value={newRepoUrl} />
          <input type="text" placeholder="branch (optional)" bind:value={newRepoBranch} />
          <button type="button" class="icon-btn" onclick={addSyncRepo} aria-label="Add repo">
            <Icon name="plus" size={14} />
          </button>
        </div>

        <div class="field">
          <button type="button" onclick={() => runSyncAll()} disabled={syncAllPhase !== 'idle'}>
            Sync all repos
          </button>
        </div>
      </section>

      <section class:off={tab !== 'general'}>
        <div class="eyebrow">Appearance</div>

        <div class="field">
          <label for="set-theme">Theme</label>
          <div class="theme-row" role="group" aria-label="Theme">
            {#each themes as t}
              <button
                type="button"
                class:active={$theme === t.value}
                onclick={() => theme.set(t.value)}
              >
                {t.label}
              </button>
            {/each}
          </div>
        </div>

        <div class="field">
          <label for="set-font">Font size</label>
          <div class="font-row">
            <input
              id="set-font"
              type="range"
              min="10"
              max="22"
              step="1"
              value={$fontSize}
              oninput={(e) => fontSize.set(Number(e.currentTarget.value))}
            />
            <span class="font-value">{$fontSize}px</span>
          </div>
        </div>
      </section>

      <section class:off={tab !== 'general'}>
        <div class="eyebrow">Notifications</div>

        <div class="field">
          <label class="check-row" for="set-notif">
            <input id="set-notif" type="checkbox" checked={$notificationsEnabled} onchange={onNotifToggle} />
            Desktop notification when a session finishes
          </label>
          <div class="hint">Lets a background session tell you it's done, even in another tab.</div>
        </div>

        <div class="field">
          <div class="btn-row">
            <button type="button" onclick={togglePush}
              disabled={$pushState === 'busy' || $pushState === 'unsupported' || $pushState === 'needs-install' || $pushState === 'denied'}>
              {$pushState === 'on' ? 'Turn off push on this device' : 'Turn on push on this device'}
            </button>
            {#if $pushState === 'on'}
              <button type="button" onclick={sendTestPush}>Send a test</button>
            {/if}
          </div>
          <div class="hint">
            {#if $pushState === 'on'}
              On: "needs you" and "finished" alerts reach this device even when the app is closed.
            {:else if $pushState === 'needs-install'}
              On iPhone and iPad, push only works in the installed app: Share → Add to Home Screen, then open it from there and turn this on.
            {:else if $pushState === 'denied'}
              This browser has notifications blocked for this site. Allow them in the site settings (the icon left of the address), then reload.
            {:else if $pushState === 'unsupported'}
              This browser doesn't support push notifications.
            {:else}
              Alerts reach this device even when the app is closed — your phone included. Each device turns this on for itself.
            {/if}
          </div>
        </div>

        <div class="field">
          <label class="check-row" for="set-sound">
            <input id="set-sound" type="checkbox" bind:checked={$soundEnabled} />
            Play a sound too
          </label>
        </div>
      </section>

      <section class:off={tab !== 'general'}>
        <div class="eyebrow">Sessions</div>

        <div class="field">
          <label class="check-row" for="set-autoresume">
            <input id="set-autoresume" type="checkbox" bind:checked={autoResume} />
            Start a session when I open it
          </label>
          <div class="hint">
            Opening a stopped session starts Claude straight away, continuing its previous
            conversation when there is one — instead of asking first. Turn this off to get
            the "Resume or start fresh" prompt back. "Restart" always starts a fresh
            conversation either way.
          </div>
        </div>
      </section>

      <section class:off={tab !== 'remote'}>
        <div class="eyebrow">Remote access</div>
        <div class="hint">
          Use this app from another computer or your phone through a Cloudflare Tunnel, with
          Cloudflare Access asking you to log in first. This server checks that login on every
          request, so if any of these is missing or wrong, remote visits are refused —
          never let through. Visits from this machine always work.
        </div>
        <div class="field">
          <label for="set-remote-host">Hostname</label>
          <input id="set-remote-host" type="text" placeholder="cc.example.com" bind:value={remoteHost} spellcheck="false" autocomplete="off" />
        </div>
        <div class="field">
          <label for="set-remote-team">Zero Trust team domain</label>
          <input id="set-remote-team" type="text" placeholder="yourteam.cloudflareaccess.com" bind:value={remoteTeam} spellcheck="false" autocomplete="off" />
        </div>
        <div class="field">
          <label for="set-remote-aud">Access application audience (AUD) tag</label>
          <input id="set-remote-aud" type="text" placeholder="64 hex characters, from the Access app's settings" bind:value={remoteAud} spellcheck="false" autocomplete="off" />
          <div class="hint">
            {#if remoteFilled === 3}
              Remote access is on for https://{remoteHost.trim().replace(/^https?:\/\//, '')} once saved.
            {:else if remoteFilled > 0}
              Fill in all three to turn remote access on.
            {:else}
              Off. Leave all three empty to keep it that way.
            {/if}
            {#if viewingRemotely}
              <strong>You're using this page remotely:</strong> a wrong value here locks this page
              out until you fix it from the machine itself.
            {/if}
          </div>
        </div>

        <div class="field">
          <div class="access-head">
            <span class="label-like">Recent remote access</span>
            <button type="button" class="ghost" onclick={loadAccess}>Refresh</button>
          </div>
          {#if accessEntries === null}
            <div class="hint">Loading…</div>
          {:else if accessEntries.length === 0}
            <div class="hint">No remote visits yet. Use from this machine isn't listed.</div>
          {:else}
            <ul class="access">
              {#each accessEntries as e (e.id)}
                <li class:refused={e.kind === 'refused'}>
                  <div class="a-main">
                    {#if e.kind === 'refused'}
                      <strong>Refused</strong> — {e.reason}{#if (e.count ?? 1) > 1}&nbsp;(×{e.count}){/if}
                    {:else}
                      <strong>{e.email || 'unknown login'}</strong>
                    {/if}
                  </div>
                  <div class="a-meta">
                    {when(e.start)}{#if e.kind === 'connect'} · {lasted(e)}{/if}
                    · {e.ip || 'unknown IP'}{#if e.country}&nbsp;({e.country}){/if}
                    · <span title={e.ua}>{browserOf(e.ua)}</span>
                  </div>
                </li>
              {/each}
            </ul>
          {/if}
          <div class="hint">
            Logins Cloudflare turned away never reach this machine; see them in Cloudflare Zero Trust
            under Logs → Access. A "Refused" line here means something reached the tunnel without a
            valid login.
          </div>
        </div>
      </section>

      <section class:off={tab !== 'backup'}>
        <div class="eyebrow">Backup &amp; restore</div>

        <div class="field btn-row">
          <button type="button" onclick={askBackup} disabled={backupPhase !== 'idle'}>
            Create backup…
          </button>
          <button type="button" onclick={askRestore} disabled={restorePhase !== 'idle'}>
            Restore from backup…
          </button>
        </div>
        <div class="hint">
          Copies the session list and each folder's Claude conversation history, so you can
          move this setup to another machine. Restoring can remap the folder paths if your
          projects live somewhere else there.
        </div>
      </section>

      <section class:off={tab !== 'app'}>
        <div class="eyebrow">App</div>

        <div class="field">
          <button type="button" onclick={askUpdate} disabled={updatePhase !== 'idle'}>
            Update app
          </button>
          <div class="hint">
            Pulls the latest code, reinstalls dependencies, rebuilds, and restarts the server.
          </div>
        </div>
        {#if $build.version}
          <div class="hint">
            Version {$build.version}{$build.mode === 'dev' ? ', running from a git checkout' : ', installed build'}.
          </div>
        {/if}
      </section>
    </div>
    </div>

    <div class="modal-actions">
      <button type="button" onclick={close}>Cancel</button>
      <button type="button" class="primary" onclick={save}>Save</button>
    </div>
  </div>
</div>

{#if backupPhase !== 'idle'}
  <div class="overlay">
    <div class="modal update-modal">
      <h3>
        {#if backupPhase === 'ok'}Backup complete
        {:else if backupPhase === 'error'}Backup failed
        {:else}Create backup{/if}
      </h3>
      <div class="form-body">
        {#if backupPhase === 'confirm'}
          <div class="field">
            <label for="bk-dest">Destination — a folder to put it in, or a .zip to create</label>
            <!-- Not a D:\ example: on a machine with only C: that reads as a
                 suggestion and fails with a drive-not-found error. -->
            <div class="path-row">
              <input id="bk-dest" type="text" bind:value={backupDest}
                     placeholder="C:\Users\you\claude-web-backup.zip" />
              <button type="button" onclick={() => (picker = 'backupDest')}>
                <Icon name="folder" size={14} /> Browse
              </button>
            </div>
          </div>
          <div class="hint">
            Point at an existing folder and you get a dated <code>.zip</code> inside it — it
            doesn't need to be empty. Name a <code>.zip</code> yourself to choose the filename,
            or give a folder name that doesn't exist yet to write the backup unpacked as a tree.
            Every form restores.
          </div>
          <label class="check-row" for="bk-hist">
            <input id="bk-hist" type="checkbox" bind:checked={backupIncludeHistory} />
            Include conversation history{#if backupPlan}&nbsp; ({humanBytes(backupPlan.totalBytes)}){/if}
          </label>
          <div class="hint">
            {#if backupPlan}
              {backupPlan.sessionCount} sessions. Without history this is a few KB; with it,
              {humanBytes(backupPlan.totalBytes)}.
              {#if backupPlan.repoCount}
                Project folders aren't copied — {backupPlan.repoCount} git
                {backupPlan.repoCount === 1 ? 'repo is' : 'repos are'} recorded and re-cloned on
                restore{#if backupPlan.plainCount}, and {backupPlan.plainCount} plain
                {backupPlan.plainCount === 1 ? 'folder is' : 'folders are'} recreated{/if}.
              {/if}
            {:else}
              Measuring…
            {/if}
          </div>
          {#if backupPlan && backupPlan.atRisk.length}
            <p class="update-warn">
              <strong>
                {backupPlan.atRisk.length}
                {backupPlan.atRisk.length === 1 ? 'repo has' : 'repos have'} work that a restore
                will NOT bring back
              </strong>
            </p>
            <ul class="warn-list">
              {#each backupPlan.atRisk as r (r.title)}
                <li>
                  {r.title} —
                  {#if r.dirty}{r.dirty} uncommitted {r.dirty === 1 ? 'file' : 'files'}{/if}
                  {#if r.dirty && r.unpushed}, {/if}
                  {#if r.unpushed}
                    {r.unpushed} {r.unpushed === 1 ? 'commit' : 'commits'}
                    {r.noUpstream ? 'on a branch with no remote' : 'not pushed'}
                  {/if}
                </li>
              {/each}
            </ul>
            <div class="hint">
              Restore rebuilds these folders with <code>git clone</code>, so only pushed work
              survives. Commit and push first if any of this matters — or back up anyway, the
              conversation history is saved either way.
            </div>
          {/if}
        {:else if backupPhase === 'running'}
          <div class="update-status">
            <span class="spin"><Icon name="refresh" size={14} /></span>
            Copying — this can take a while for large histories…
          </div>
        {:else}
          <div class="update-status" class:error={backupPhase === 'error'}>{backupMessage}</div>
        {/if}
      </div>
      <div class="modal-actions">
        {#if backupPhase === 'confirm'}
          <button type="button" onclick={closeBackup}>Cancel</button>
          <button type="button" class="primary" onclick={confirmBackup}>Create backup</button>
        {:else if backupPhase !== 'running'}
          <button type="button" onclick={closeBackup}>Close</button>
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if restorePhase !== 'idle'}
  <div class="overlay">
    <div class="modal update-modal">
      <h3>
        {#if restorePhase === 'ok'}Restore complete
        {:else if restorePhase === 'error'}Restore failed
        {:else}Restore from backup{/if}
      </h3>
      <div class="form-body">
        {#if restorePhase === 'confirm'}
          <div class="field">
            <label for="rs-src">Backup — a .zip or the backup folder</label>
            <div class="path-row">
              <input id="rs-src" type="text" bind:value={restoreSrc}
                     placeholder="C:\Users\you\claude-web-backup.zip" />
              <button type="button" onclick={() => (picker = 'restoreSrc')}>
                <Icon name="folder" size={14} /> Browse
              </button>
            </div>
          </div>
          {#if !restoreAdvanced}
            <div class="field">
              <label for="rs-workdir">Working folder on this machine</label>
              <div class="path-row">
                <input id="rs-workdir" type="text" bind:value={restoreWorkDir}
                       placeholder="/home/me  (or D:\Projects)" />
                <button type="button" onclick={() => (picker = 'restoreWorkDir')}>
                  <Icon name="folder" size={14} /> Browse
                </button>
              </div>
            </div>
            <div class="hint">
              Everything goes here. The old root is read from the backup, each project is
              cloned from its git remote (or the folder created, if it wasn't a repo), and the
              conversation history is filed under the new paths. Requires that you're already
              signed in to git and the Claude CLI.
            </div>
          {:else}
            <div class="hint">
              Map the old root to the new one yourself. Nothing is cloned — the folders have to
              already be on this machine.
            </div>
            <div class="remap-row">
              <input type="text" bind:value={restoreFrom} placeholder="old root, e.g. C:\Users\me\proj" />
              <span class="arrow">→</span>
              <input type="text" bind:value={restoreTo} placeholder="new root, e.g. /home/me/proj" />
            </div>
          {/if}
          <button type="button" class="link-btn"
                  onclick={() => { restoreAdvanced = !restoreAdvanced; restorePreview = null; }}>
            {restoreAdvanced ? 'Use a single working folder instead' : 'I already have the folders — map roots manually'}
          </button>
          {#if restorePreview}
            <div class="update-status">{restorePreview.message}</div>
            {#if restorePreview.log.length}
              <pre class="update-log">{restorePreview.log.join('\n')}</pre>
            {/if}
          {/if}
        {:else if restorePhase === 'running'}
          <div class="update-status">
            <span class="spin"><Icon name="refresh" size={14} /></span>
            Restoring — cloning repos can take a while…
          </div>
          {#if restoreLiveLog}<pre class="update-log">{restoreLiveLog}</pre>{/if}
        {:else}
          <div class="update-status" class:error={restorePhase === 'error'}>{restoreMessage}</div>
          {#if restoreLog.length}<pre class="update-log">{restoreLog.join('\n')}</pre>{/if}
        {/if}
      </div>
      <div class="modal-actions">
        {#if restorePhase === 'confirm'}
          <button type="button" onclick={closeRestore}>Cancel</button>
          <button type="button" onclick={previewRestore}>Preview</button>
          <button type="button" class="primary" onclick={confirmRestore} disabled={!restorePreview}>
            Restore
          </button>
        {:else if restorePhase !== 'running'}
          <button type="button" onclick={closeRestore}>Close</button>
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if updatePhase === 'confirm'}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="overlay" onclick={updateBackdrop}>
    <div class="modal update-modal">
      <h3>Update app?</h3>
      <div class="form-body">
        {#if busySessions.length}
          <p class="update-warn"><strong>{busyNote}</strong></p>
          <ul class="warn-list">
            {#each busySessions as s (s.id)}
              <li>{s.title}</li>
            {/each}
          </ul>
        {/if}
        {#if idleNote}
          <p>{idleNote}</p>
        {/if}
        <p>
          This pulls the latest code, reinstalls dependencies, rebuilds, and restarts the
          server. Your Claude conversation history is safe either way — it's stored by the
          CLI itself, not by this app.
        </p>
      </div>
      <div class="modal-actions">
        <button type="button" onclick={cancelUpdate}>Cancel</button>
        <button type="button" class="primary" onclick={confirmUpdate}>
          {busySessions.length ? 'Update anyway' : 'Update'}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if updatePhase === 'running' || updatePhase === 'ok' || updatePhase === 'error'}
  <div class="overlay">
    <div class="modal update-modal">
      <h3>
        {#if updatePhase === 'running'}
          Updating app…
        {:else if updatePhase === 'ok' && updateRestarting}
          Update complete
        {:else if updatePhase === 'ok' && updateUrl}
          Update available
        {:else if updatePhase === 'ok'}
          Up to date
        {:else}
          Update failed
        {/if}
      </h3>
      <div class="form-body">
        {#if updatePhase === 'running'}
          <div class="update-status">
            <span class="spin"><Icon name="refresh" size={14} /></span>
            Updating — pulling code, installing dependencies, rebuilding…
          </div>
        {:else if updatePhase === 'ok' && updateRestarting}
          <div class="update-status">
            <span class="spin"><Icon name="refresh" size={14} /></span>
            Update complete — restarting… {awaitingReconnect ? 'reconnecting…' : ''}
          </div>
        {:else if updatePhase === 'ok'}
          <!-- Nothing was installed: this build checks the release feed and
               hands over the installer, because it cannot replace itself. -->
          <div class="update-status">{updateMessage}</div>
          {#if updateUrl}
            <p>
              Download and run the installer to upgrade. It replaces this copy;
              your sessions and conversation history are untouched.
            </p>
            <a class="download-link" href={updateUrl} target="_blank" rel="noopener noreferrer">
              <Icon name="refresh" size={14} />
              Download {updateLatest ? 'v' + updateLatest : 'the installer'}
            </a>
          {/if}
        {:else if updateNeedsForce}
          <div class="update-status error">{updateMessage}</div>
          {#if updateBusy.length}
            <ul class="warn-list">
              {#each updateBusy as s (s.id)}<li>{s.title}</li>{/each}
            </ul>
          {/if}
          <p>Nothing was changed. You can wait for them to finish, or go ahead anyway.</p>
        {:else}
          <div class="update-status error">
            {updateMessage || 'Update failed.'} Nothing was restarted — this session is unaffected.
          </div>
        {/if}
        {#if !updateNeedsForce}<pre class="update-log">{updateLog || '…'}</pre>{/if}
      </div>
      <div class="modal-actions">
        <!-- Every terminal state needs an exit. Only the restart case leaves the
             panel open deliberately, because the page is about to reload. -->
        {#if updatePhase === 'error' || (updatePhase === 'ok' && !updateRestarting)}
          <button type="button" onclick={closeUpdatePanel}>Close</button>
          {#if updateNeedsForce}
            <button type="button" class="primary" onclick={forceUpdate}>Update anyway</button>
          {/if}
        {/if}
      </div>
    </div>
  </div>
{/if}

<!-- Rendered above the backup/restore modals so it stacks over them. -->
{#if picker}
  <PathPicker
    title={pickerConfig[picker].title}
    mode={pickerConfig[picker].mode}
    fileExt={pickerConfig[picker].fileExt}
    hint={pickerConfig[picker].hint}
    start={pickerStart(picker)}
    onpick={onPicked}
    oncancel={() => (picker = null)}
  />
{/if}

{#if syncAllPhase === 'running' || syncAllPhase === 'ok' || syncAllPhase === 'error'}
  <div class="overlay">
    <div class="modal update-modal">
      <h3>
        {#if syncAllPhase === 'running'}
          {syncOne ? `Syncing ${syncOne}…` : 'Syncing workspace repos…'}
        {:else if syncAllPhase === 'ok'}
          Sync complete
        {:else}
          Sync finished with errors
        {/if}
      </h3>
      <div class="form-body">
        {#if syncAllPhase === 'running'}
          <div class="update-status">
            <span class="spin"><Icon name="refresh" size={14} /></span>
            {syncOne ? 'Cloning/pulling…' : 'Cloning/pulling each repo…'}
          </div>
        {:else if syncAllPhase === 'ok'}
          <div class="update-status">{syncOne ? `${syncOne} synced.` : 'All repos synced.'}</div>
        {:else}
          <div class="update-status error">
            {syncAllMessage || 'Sync failed.'} Check the log below for which repo(s) failed.
          </div>
        {/if}
        <pre class="update-log">{syncAllLog || '…'}</pre>
      </div>
      <div class="modal-actions">
        {#if syncAllPhase !== 'running'}
          <button type="button" onclick={closeSyncAllPanel}>Close</button>
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .form-body {
    padding: 16px 18px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  section {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  section.off { display: none; }
  /* A divider between the sections of one tab. */
  section:not(.off) ~ section:not(.off) {
    padding-top: 18px;
    border-top: 1px solid var(--border);
  }

  /* Fixed size, so switching tabs doesn't resize the window. */
  .settings-modal { width: min(860px, 94vw); height: min(680px, 86vh); max-height: none; }
  .settings-main { flex: 1; min-height: 0; display: flex; }
  .settings-main .form-body { flex: 1; min-width: 0; }
  .stabs {
    flex: none; width: 180px; display: flex; flex-direction: column; gap: 2px;
    padding: 12px 8px; border-right: 1px solid var(--border); overflow-y: auto;
  }
  .stab {
    display: flex; align-items: center; gap: 9px; width: 100%; text-align: left;
    border: 0; background: transparent; color: var(--muted); padding: 8px 10px; border-radius: 7px; font-size: 13px;
  }
  .stab:hover { background: var(--panel-2); color: var(--text); }
  .stab.on { background: var(--panel-2); color: var(--text); font-weight: 600; box-shadow: inset 2px 0 0 var(--accent); }
  /* Phone: the tabs become a row across the top that scrolls sideways. */
  @media (max-width: 760px) {
    .settings-modal { width: 100vw; height: 100dvh; border-radius: 0; }
    .settings-main { flex-direction: column; }
    .stabs {
      width: auto; flex-direction: row; padding: 8px; gap: 4px; overflow-x: auto; overflow-y: hidden;
      border-right: 0; border-bottom: 1px solid var(--border); scrollbar-width: none;
    }
    .stab { width: auto; flex: none; white-space: nowrap; padding: 7px 12px; }
    .stab.on { box-shadow: inset 0 -2px 0 var(--accent); }
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .field label {
    font-size: 12px;
    color: var(--muted);
  }

  .field input[type='text'] {
    width: 100%;
  }

  .check-row {
    flex-direction: row !important;
    align-items: center;
    gap: 8px;
    color: var(--text) !important;
    font-size: 13px !important;
    cursor: pointer;
  }

  .check-row input[type='checkbox'] {
    accent-color: var(--accent);
    cursor: pointer;
  }

  .hint {
    font-size: 12px;
    color: var(--muted);
  }

  .theme-row {
    display: flex;
    gap: 8px;
  }

  .theme-row button {
    flex: 1;
  }

  .theme-row button.active {
    border-color: var(--accent);
    color: var(--accent);
  }

  .font-row {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .font-row input[type='range'] {
    flex: 1;
    accent-color: var(--accent);
  }

  .font-value {
    font-size: 13px;
    color: var(--text);
    min-width: 42px;
    text-align: right;
  }

  .repo-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .repo-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 10px;
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: 7px;
  }

  .repo-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .repo-name {
    font-size: 13px;
    color: var(--text);
    font-weight: 600;
  }

  .repo-url {
    font-size: 12px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .icon-btn {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    color: var(--muted);
  }

  .icon-btn:hover {
    color: var(--text);
  }

  .add-repo-row {
    display: flex;
    gap: 6px;
  }

  .add-repo-row input {
    min-width: 0;
  }

  .add-repo-row input:nth-child(1) {
    flex: 1 1 90px;
  }

  .add-repo-row input:nth-child(2) {
    flex: 2 1 160px;
  }

  .add-repo-row input:nth-child(3) {
    flex: 1 1 90px;
  }

  .update-modal {
    width: min(520px, 92vw);
  }

  .update-modal p {
    margin: 0;
    font-size: 13px;
    color: var(--text);
    line-height: 1.5;
  }

  .update-status {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--text);
  }

  .update-status.error {
    color: var(--danger);
  }

  .scan-row {
    margin-top: 8px;
    align-items: center;
  }
  .hint.inline {
    margin: 0;
  }
  .scan-result {
    margin: 10px 0 14px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
  }
  .scan-list {
    list-style: none;
    margin: 8px 0;
    padding: 0;
    max-height: 220px;
    overflow-y: auto;
  }
  .scan-list .check-row {
    display: grid;
    grid-template-columns: auto auto 1fr;
    gap: 8px;
    align-items: baseline;
    padding: 3px 0;
  }

  .btn-row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  /* Text field plus its Browse button. The input keeps shrinking so a long
     path never pushes the button off the row. */
  .path-row {
    display: flex;
    flex-direction: row;
    gap: 8px;
    align-items: center;
  }
  .path-row input {
    flex: 1 1 auto;
    min-width: 0;
  }
  .path-row button {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .remap-row {
    display: flex;
    flex-direction: row;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }

  .remap-row input {
    flex: 1 1 180px;
    min-width: 0;
  }

  .remap-row .arrow {
    color: var(--muted, var(--text));
    flex: 0 0 auto;
  }

  /* A toggle that reads as prose, not a control — it switches the restore modal
     between "one folder" and "map roots yourself" without competing with the
     Cancel/Preview/Restore buttons below. */
  .link-btn {
    align-self: flex-start;
    margin: 0 0 10px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent, var(--text));
    font-size: 13px;
    text-decoration: underline;
    cursor: pointer;
  }

  .update-warn {
    margin: 0 0 6px;
    color: var(--danger);
  }

  .warn-list {
    margin: 0 0 12px;
    padding-left: 20px;
    font-size: 13px;
    color: var(--danger);
  }

  .download-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    padding: 7px 12px;
    border-radius: 7px;
    background: var(--accent);
    color: #fff;
    font-size: 13px;
    text-decoration: none;
  }
  .download-link:hover {
    filter: brightness(1.08);
  }

  .update-log {
    margin: 0;
    max-height: 240px;
    overflow-y: auto;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 10px 12px;
    font-family: ui-monospace, Menlo, Consolas, monospace;
    font-size: 12px;
    color: var(--muted);
    white-space: pre-wrap;
    word-break: break-all;
  }
  .access-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
  .access-head .label-like { font-size: 12px; color: var(--muted); }
  .access-head button { padding: 3px 10px; font-size: 12px; }
  .access {
    list-style: none; margin: 0 0 6px; padding: 0; max-height: 260px; overflow-y: auto;
    border: 1px solid var(--border); border-radius: 8px;
  }
  .access li { padding: 7px 10px; border-bottom: 1px solid var(--border); font-size: 12.5px; }
  .access li:last-child { border-bottom: 0; }
  .access li.refused .a-main { color: var(--danger); }
  .a-meta { color: var(--muted); font-size: 11.5px; margin-top: 2px; word-break: break-word; }
</style>
