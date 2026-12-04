<script lang="ts">
  import { onMount } from 'svelte';
  import { conn } from '../lib/connection';
  import { sessions, activeId, restartSession, syncSession } from '../stores/sessions';
  import { showSettings, showDashboard, showDiff, openFolderPicker, toast } from '../stores/ui';
  import { showImages, toggleImages, activeImages } from '../stores/images';
  import { showFiles, toggleFiles } from '../stores/files';
  import { theme } from '../stores/theme';
  import { viewMode, peekTerminal, incomingFiles } from '../stores/chat';
  import { build } from '../stores/build';
  import StatusDot from './StatusDot.svelte';
  import Icon from './Icon.svelte';

  let connStatus = $state('connecting');

  let imageInput: HTMLInputElement;
  let fileInput: HTMLInputElement;

  const activeSession = $derived($sessions.find((s) => s.id === $activeId));
  const cwd = $derived(activeSession?.cwd || 'No session');

  const dotStatus = $derived(connStatus === 'connected' ? 'running' : 'starting');
  const connLabel = $derived(connStatus === 'connected' ? 'connected' : 'reconnecting…');

  // A dev checkout and a packaged install look identical on screen, and this
  // app is routinely run as both on one machine — so say which, not just what
  // version. Blank until the server says (an old server sends nothing), which
  // is better than asserting a version we don't have.
  const versionLabel = $derived($build.version ? 'v' + $build.version : '');
  const versionTitle = $derived(
    !$build.version
      ? ''
      : $build.mode === 'dev'
        ? `Version ${$build.version}, running from a git checkout`
        : `Version ${$build.version}, installed build`
  );

  onMount(() => {
    return conn.onStatus((s) => (connStatus = s));
  });

  function readAsBase64(file: File): Promise<string> {
    return new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.readAsDataURL(file);
    });
  }

  function pickFolder() {
    if (!$activeId) { toast('Open a folder first'); return; }
    openFolderPicker('current');
  }

  function pasteImage() {
    if (!$activeId) { toast('Open a folder first'); return; }
    imageInput.click();
  }

  async function onImagePick(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    // With the chat up, it waits in the message box.
    if (file && $viewMode === 'chat' && !$peekTerminal) { incomingFiles.set([file]); input.value = ''; return; }
    if (file) {
      const data = await readAsBase64(file);
      const ext = file.type.split('/')[1] || 'png';
      conn.send({ type: 'image', id: $activeId, data, ext });
      toast('image attached');
    }
    input.value = '';
  }

  function attachFile() {
    if (!$activeId) { toast('Open a folder first'); return; }
    fileInput.click();
  }

  async function onFilePick(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    if (files.length && $viewMode === 'chat' && !$peekTerminal) { incomingFiles.set(files); input.value = ''; return; }
    for (const file of files) {
      const data = await readAsBase64(file);
      conn.send({ type: 'file', id: $activeId, name: file.name, data });
      toast('attaching ' + file.name + '…');
    }
    input.value = '';
  }

  function restart() {
    if (!$activeId) { toast('Open a folder first'); return; }
    restartSession($activeId);
  }

  function sync() {
    if (!$activeId) { toast('Open a folder first'); return; }
    syncSession($activeId);
  }

  function cycleTheme() {
    theme.update((t) => (t === 'dark' ? 'light' : t === 'light' ? 'system' : 'dark'));
  }
</script>

<header class="topbar">
  <div class="left">
    <span class="path" title={cwd}>{cwd}</span>
    <span class="conn">
      <StatusDot status={dotStatus} size={8} />
      <span class="conn-label">{connLabel}</span>
    </span>
    {#if versionLabel}
      <span class="build" class:dev={$build.mode === 'dev'} title={versionTitle}>
        {versionLabel}{#if $build.mode === 'dev'}&nbsp;dev{/if}
      </span>
    {/if}
  </div>

  <div class="right">
    <div class="seg" role="group" aria-label="View">
      <button class="ghost labeled" class:sel={$viewMode === 'chat' && !$peekTerminal} onclick={() => { peekTerminal.set(false); viewMode.set('chat'); }} title="Chat view (Ctrl+Shift+E toggles)"><Icon name="message" size={14} /> Chat</button>
      <button class="ghost labeled" class:sel={$viewMode === 'terminal' || $peekTerminal} onclick={() => { peekTerminal.set(false); viewMode.set('terminal'); }} title="Terminal view (Ctrl+Shift+E toggles)"><Icon name="terminal" size={14} /> Terminal</button>
    </div>
    <button class="ghost labeled" onclick={() => showDashboard.update((v) => !v)} title="Session overview (Ctrl+Shift+O)"><Icon name="grid" size={14} /> Overview</button>
    <button class="ghost labeled" onclick={() => showDiff.update((v) => !v)} title="Toggle changes panel"><Icon name="git-branch" size={14} /> Diff</button>
    <button class="ghost labeled" class:on={$showImages} onclick={toggleImages} title="Screenshots and images from this session's tools"><Icon name="image" size={14} /> Images{#if $activeImages.length}&nbsp;<span class="n">{$activeImages.length}</span>{/if}</button>
    <button class="ghost labeled" class:on={$showFiles} onclick={toggleFiles} disabled={!$activeId} title="Download files from this session's folder"><Icon name="download" size={14} /> Files</button>
    <button class="ghost labeled" onclick={pickFolder} disabled={!$activeId} title="Open folder"><Icon name="folder" size={14} /> Folder</button>
    <button class="ghost iconbtn" onclick={pasteImage} disabled={!$activeId} title="Paste image"><Icon name="image" size={14} /></button>
    <button class="ghost iconbtn" onclick={attachFile} disabled={!$activeId} title="Attach file"><Icon name="paperclip" size={14} /></button>
    <button class="ghost labeled" onclick={restart} disabled={!$activeId} title="Restart session"><Icon name="refresh" size={14} /> Restart</button>
    <button class="ghost labeled" onclick={sync} disabled={!$activeId} title="Sync session"><Icon name="refresh" size={14} /> Sync</button>
    <button class="ghost iconbtn" onclick={cycleTheme} title="Toggle theme"><Icon name="sun" size={14} /></button>
    <button class="ghost iconbtn" onclick={() => showSettings.set(true)} title="Settings"><Icon name="settings" size={14} /></button>
    <span class="hint"><kbd>Ctrl</kbd><kbd>K</kbd></span>
  </div>

  <input
    bind:this={imageInput}
    type="file"
    accept="image/*"
    class="hidden"
    onchange={onImagePick}
  />
  <input
    bind:this={fileInput}
    type="file"
    multiple
    class="hidden"
    onchange={onFilePick}
  />
</header>

<style>
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    height: 48px;
    padding: 0 12px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    flex: none;
  }

  .left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .path {
    color: var(--text);
    font-size: 13px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .conn {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .conn-label {
    color: var(--muted);
    font-size: 12px;
  }
  .build {
    flex: none;
    color: var(--muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    padding: 1px 6px;
    border: 1px solid var(--border);
    border-radius: 999px;
    white-space: nowrap;
  }
  /* A dev checkout is the one you can accidentally be looking at when you
     meant the installed app, so let it stand out rather than blend in. */
  .build.dev {
    color: var(--danger);
    border-color: var(--danger);
  }

  .right {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: none;
  }
  .right button {
    padding: 5px 9px;
    font-size: 12px;
  }
  .right button:disabled {
    opacity: 0.4;
    cursor: default;
    color: var(--text);
    border-color: transparent;
    background: transparent;
  }
  .right .labeled {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  /* Phone width: drop the path and shortcut hint, keep icons, scroll the rest. */
  /* The buttons must shrink into a scrolling row: as a fixed-width group they
     made the bar wider than a phone screen, and the browser zoomed the whole
     app out to fit it (and the PWA kept opening zoomed out). */
  @media (max-width: 760px) {
    .path, .hint, .conn-label, .build { display: none; }
    .topbar { gap: 6px; min-width: 0; overflow: hidden; }
    .left { flex: none; }
    .right { flex: 1 1 auto; min-width: 0; overflow-x: auto; scrollbar-width: none; }
    .right::-webkit-scrollbar { display: none; }
  }
  .right .labeled.on {
    color: var(--accent);
  }
  .right .labeled .n {
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .right .iconbtn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .hint {
    margin-left: 6px;
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .hint kbd {
    padding: 3px 7px;
    font-size: 11px;
    font-family: inherit;
    color: var(--muted);
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: 5px;
  }

  .seg {
    display: inline-flex; flex: none; padding: 2px; gap: 2px; margin-right: 6px;
    background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px;
  }
  .seg button { border: 0; border-radius: 6px; padding: 4px 9px; color: var(--muted); }
  .seg button.sel { background: var(--panel); color: var(--text); box-shadow: 0 1px 3px rgba(0, 0, 0, .18); }
  .hidden { display: none; }
</style>
