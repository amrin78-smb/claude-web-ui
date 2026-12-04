<!--
  The session's folder, for downloading: tap a file to save it, a folder to
  open it (or its ⬇ to get it as a zip). Hidden files aren't listed — the
  server never serves them (server/files.js).
-->
<script lang="ts">
  import Icon from './Icon.svelte';
  import { activeId, sessions } from '../stores/sessions';
  import { showFiles, listFiles, downloadUrl, formatSize, type FileListing } from '../stores/files';

  let dir = $state('');
  let listing = $state<FileListing | null>(null);
  let error = $state('');
  let loading = $state(false);
  let forSession = '';

  const session = $derived($sessions.find((s) => s.id === $activeId));
  const crumbs = $derived(dir ? dir.split('/') : []);

  async function load(to: string) {
    const id = $activeId;
    if (!id) return;
    loading = true;
    error = '';
    try {
      const l = await listFiles(id, to);
      if (id !== $activeId) return;
      listing = l;
      dir = l.dir;
    } catch (e) {
      error = (e as Error).message;
    } finally {
      loading = false;
    }
  }

  // A different session (or its folder changed): start at its top.
  $effect(() => {
    const key = `${$activeId}|${session?.cwd ?? ''}`;
    if (key !== forSession) {
      forSession = key;
      listing = null;
      dir = '';
      load('');
    }
  });

  const join = (name: string) => (dir ? `${dir}/${name}` : name);
  function when(ms: number) {
    const d = new Date(ms);
    return d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  }
</script>

<div class="files-panel">
  <div class="header">
    <span class="title">Files</span>
    <span class="actions">
      <button class="ghost" onclick={() => load(dir)} title="Refresh" disabled={loading}><Icon name="refresh" size={14} /></button>
      <button class="ghost" onclick={() => showFiles.set(false)} title="Close"><Icon name="x" size={14} /></button>
    </span>
  </div>

  {#if !$activeId}
    <div class="empty">Open a session to see its files.</div>
  {:else}
    <nav class="crumbs" aria-label="Folder">
      <button class="crumb" onclick={() => load('')} title={session?.cwd}>{session?.title || 'folder'}</button>
      {#each crumbs as c, i (i)}
        <span class="sep">/</span>
        <button class="crumb" onclick={() => load(crumbs.slice(0, i + 1).join('/'))}>{c}</button>
      {/each}
      {#if dir}
        <a class="zip" href={downloadUrl($activeId, dir)} title="Download this folder as a zip"><Icon name="download" size={13} /> zip</a>
      {/if}
    </nav>

    <div class="body">
      {#if error}
        <div class="empty err">{error}</div>
      {:else if listing && listing.entries.length === 0}
        <div class="empty">Nothing here.</div>
      {:else if listing}
        <ul class="list fade-in">
          {#if dir}
            <li><button class="row" onclick={() => load(crumbs.slice(0, -1).join('/'))}><Icon name="arrow-up" size={15} /><span class="name">..</span></button></li>
          {/if}
          {#each listing.entries as e (e.name)}
            <li>
              {#if e.dir}
                <button class="row" onclick={() => load(join(e.name))}>
                  <Icon name="folder" size={15} /><span class="name">{e.name}</span>
                </button>
                <a class="dl" href={downloadUrl($activeId, join(e.name))} title="Download {e.name} as a zip" aria-label="Download {e.name} as a zip"><Icon name="download" size={14} /></a>
              {:else}
                <a class="row" href={downloadUrl($activeId, join(e.name))} download={e.name} title="Download {e.name}">
                  <Icon name="file" size={15} /><span class="name">{e.name}</span>
                  <span class="meta">{formatSize(e.size)} · {when(e.mtime)}</span>
                </a>
                <a class="dl" href={downloadUrl($activeId, join(e.name))} download={e.name} aria-label="Download {e.name}"><Icon name="download" size={14} /></a>
              {/if}
            </li>
          {/each}
        </ul>
        {#if listing.truncated}<div class="empty">Showing the first 1,000 entries.</div>{/if}
      {:else if loading}
        <div class="empty">Loading…</div>
      {/if}
    </div>
    <div class="foot">Hidden files (.env, .git…) are never shared. Folders download as .zip without node_modules.</div>
  {/if}
</div>

<style>
  .files-panel { width: 100%; height: 100%; display: flex; flex-direction: column; overflow: hidden; background: var(--panel); }
  .header {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    height: 48px; padding: 0 12px; border-bottom: 1px solid var(--border); flex: none;
  }
  .title { color: var(--text); font-size: 13px; font-weight: 600; }
  .actions { display: inline-flex; gap: 2px; }
  .header button { padding: 5px 7px; display: inline-flex; }

  .crumbs {
    display: flex; align-items: center; flex-wrap: wrap; gap: 2px;
    padding: 8px 12px; border-bottom: 1px solid var(--border); font-size: 12.5px; flex: none;
  }
  .crumb { background: none; border: 0; padding: 2px 4px; border-radius: 4px; color: var(--text); }
  .crumb:hover { background: var(--panel-2); }
  .sep { color: var(--muted); }
  .zip {
    margin-left: auto; display: inline-flex; align-items: center; gap: 4px;
    font-size: 12px; color: var(--muted); text-decoration: none; padding: 2px 6px; border-radius: 4px;
  }
  .zip:hover { color: var(--text); background: var(--panel-2); }

  .body { flex: 1; min-height: 0; overflow-y: auto; }
  .empty { padding: 18px 14px; color: var(--muted); font-size: 13px; }
  .empty.err { color: var(--danger); }
  .list { list-style: none; margin: 0; padding: 4px 6px; }
  li { display: flex; align-items: center; border-radius: 6px; }
  li:hover { background: var(--panel-2); }
  .row {
    flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px;
    padding: 7px 8px; background: none; border: 0; color: var(--text);
    text-decoration: none; font-size: 13px; text-align: left; cursor: pointer;
  }
  .row :global(svg) { flex: none; color: var(--muted); }
  .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { margin-left: auto; flex: none; color: var(--muted); font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .dl { flex: none; display: inline-flex; padding: 7px 9px; color: var(--muted); border-radius: 6px; }
  .dl:hover { color: var(--accent); }
  .foot { flex: none; padding: 8px 12px; border-top: 1px solid var(--border); color: var(--muted); font-size: 11.5px; line-height: 1.4; }
</style>
