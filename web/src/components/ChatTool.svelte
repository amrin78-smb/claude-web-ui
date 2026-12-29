<!--
  One tool call in the chat: a single line ("Edited server/index.js +12 −3"),
  opening to show what went in and what came back. Edits show their diff,
  pictures show inline.
-->
<script lang="ts">
  import type { ChatItem } from '../stores/chat';
  import { toolSummary, patchStats } from '../stores/chat';
  import { imageUrl, viewing } from '../stores/images';
  import { downloadUrl, writtenFile } from '../stores/files';
  import { sessions } from '../stores/sessions';
  import Icon from './Icon.svelte';

  let { item, sessionId }: { item: ChatItem; sessionId: string } = $props();

  let open = $state(false);
  const session = $derived($sessions.find((s) => s.id === sessionId));
  // Started something in the background that is still going (only from this
  // session's live process: older ones ended with the process that ran them).
  const bgRunning = $derived(
    item.bg?.state === 'running' && !!session && session.status !== 'stopped' && !!session.startedAt && item.ts >= session.startedAt - 5000,
  );
  const sum = $derived(toolSummary(item, bgRunning));
  const stats = $derived(patchStats(item.patch));
  const images = $derived(item.images ?? []);
  // A file this call wrote: offer it for download once it's there.
  const file = $derived(item.status === 'ok' ? writtenFile(item.name ?? '', item.input, session?.cwd) : null);
  const fileName = $derived(file ? file.split(/[\\/]/).pop() : '');

  // What to show as the call's input when opened: the command for Bash, the
  // whole argument object for anything else (minus what the diff already shows).
  const inputText = $derived.by(() => {
    const i = item.input ?? {};
    if (item.name === 'Bash' && typeof i.command === 'string') return i.command;
    if ((item.name === 'Edit' || item.name === 'Write' || item.name === 'MultiEdit') && item.patch?.length) {
      return String(i.file_path ?? '');
    }
    if (item.name === 'Read') return String(i.file_path ?? '') + (i.offset ? `  (from line ${i.offset})` : '');
    try { return JSON.stringify(i, null, 2); } catch { return ''; }
  });

  function lineClass(l: string) {
    return l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '';
  }
</script>

<div class="tool" class:open class:error={item.status === 'error'}>
  <div class="headrow">
  <button class="head" onclick={() => (open = !open)} aria-expanded={open}>
    <span class="state" class:running={item.status === 'running' || bgRunning} class:ok={item.status === 'ok' && !bgRunning} class:err={item.status === 'error'}></span>
    <span class="verb">{sum.verb}</span>
    {#if sum.subject}<span class="subject" class:mono={sum.mono}>{sum.subject}</span>{/if}
    {#if stats}<span class="stats"><span class="a">+{stats.add}</span> <span class="d">−{stats.del}</span></span>{/if}
    {#if images.length}<span class="pic"><Icon name="image" size={12} />{images.length > 1 ? images.length : ''}</span>{/if}
    <span class="chev"><Icon name="chevron-right" size={12} /></span>
  </button>
  {#if file}
    <a class="getfile" href={downloadUrl(sessionId, file)} download={fileName} title="Download {fileName}" aria-label="Download {fileName}"><Icon name="download" size={13} /></a>
  {/if}
  </div>

  {#if images.length && !open}
    <div class="thumbs">
      {#each images as img (img)}
        <button class="thumb" onclick={() => viewing.set({ sessionId, imageId: img })} title="Open full size">
          <img src={imageUrl(sessionId, img)} alt="Tool result" loading="lazy" onerror={(e) => ((e.currentTarget as HTMLElement).parentElement!.style.display = 'none')} />
        </button>
      {/each}
    </div>
  {/if}

  {#if open}
    <div class="body">
      {#if inputText}<pre class="in">{inputText}</pre>{/if}
      {#if item.patch?.length}
        <div class="diff">
          {#each item.patch as h, hi (hi)}
            <div class="hunk">@@ line {h.newStart} @@</div>
            {#each h.lines as l, li (li)}<div class="dl {lineClass(l)}">{l}</div>{/each}
          {/each}
        </div>
      {:else if item.output}
        <pre class="out">{item.output}</pre>
      {:else if item.status === 'running'}
        <div class="wait">Running…</div>
      {/if}
      {#if images.length}
        <div class="thumbs big">
          {#each images as img (img)}
            <button class="thumb" onclick={() => viewing.set({ sessionId, imageId: img })}>
              <img src={imageUrl(sessionId, img)} alt="Tool result" loading="lazy" />
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .tool { margin: 2px 0; font-size: 13px; }
  .head {
    display: flex; align-items: center; gap: 7px; width: 100%;
    background: transparent; border: 0; padding: 4px 6px; margin-left: -6px;
    color: var(--muted); text-align: left; border-radius: 6px; min-width: 0;
  }
  .head:hover { background: var(--panel-2); color: var(--text); }
  .headrow { display: flex; align-items: center; gap: 2px; min-width: 0; }
  .headrow .head { flex: 1; min-width: 0; }
  .getfile { flex: none; display: inline-flex; padding: 4px 6px; border-radius: 6px; color: var(--muted); }
  .getfile:hover { color: var(--accent); background: var(--panel-2); }
  .state { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--muted); opacity: .6; }
  .state.ok { background: var(--ok); opacity: .9; }
  .state.err { background: var(--danger); opacity: 1; }
  .state.running { background: var(--accent); opacity: 1; animation: pulse 1.1s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .25; } }
  .verb { flex: none; color: var(--text); opacity: .85; }
  .subject { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .subject.mono { font-family: Consolas, 'Cascadia Code', monospace; font-size: 12px; }
  .stats { flex: none; font-family: Consolas, monospace; font-size: 11.5px; }
  .stats .a { color: var(--ok); }
  .stats .d { color: var(--danger); }
  .pic { flex: none; display: inline-flex; align-items: center; gap: 2px; font-size: 11px; }
  .chev { flex: none; margin-left: auto; opacity: .5; transition: transform var(--dur-fast) var(--ease); display: inline-flex; }
  .open .chev { transform: rotate(90deg); }
  .error .verb { color: var(--danger); }

  .body { margin: 4px 0 8px 14px; border-left: 2px solid var(--border); padding-left: 10px; }
  pre {
    margin: 0 0 6px; padding: 8px 10px; background: var(--panel-2); border: 1px solid var(--border);
    border-radius: 6px; font: 12px/1.45 Consolas, 'Cascadia Code', monospace; color: var(--text);
    white-space: pre-wrap; word-break: break-word; max-height: 360px; overflow: auto;
  }
  .in { color: var(--muted); }
  .wait { color: var(--muted); font-size: 12px; padding: 4px 0; }
  .diff {
    font: 12px/1.45 Consolas, 'Cascadia Code', monospace; background: var(--panel-2);
    border: 1px solid var(--border); border-radius: 6px; max-height: 420px; overflow: auto; padding: 4px 0;
  }
  .dl { white-space: pre-wrap; word-break: break-word; padding: 0 10px; }
  .dl.add { background: color-mix(in srgb, var(--ok) 16%, transparent); }
  .dl.del { background: color-mix(in srgb, var(--danger) 16%, transparent); }
  .hunk { color: var(--muted); padding: 2px 10px; font-size: 11px; }
  .thumbs { display: flex; gap: 6px; flex-wrap: wrap; margin: 4px 0 6px 14px; }
  .thumbs.big { margin-left: 0; }
  .thumb { padding: 0; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; background: var(--panel-2); line-height: 0; }
  .thumb img { max-width: 280px; max-height: 180px; display: block; object-fit: contain; }
  .thumbs.big .thumb img { max-width: 100%; max-height: 480px; }
</style>
