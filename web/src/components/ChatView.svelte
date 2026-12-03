<!--
  The chat view of a session: its conversation as messages (from the CLI's
  transcript, via server/chat.js), the reply as it streams, a card for
  whatever Claude is waiting on, and a message box. Everything here still goes
  through the real terminal session underneath: a sent message is typed into
  its prompt, an answer is the key the dialog takes. So the terminal stays
  the source of truth, and one click away.
-->
<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { renderMarkdown, renderMarkdownLive } from '../lib/markdown';
  import { chats, requestChat, sendChat, sendKeys, peekTerminal, viewMode, incomingFiles, type ChatItem, type Attachment } from '../stores/chat';
  import { activityOf, type Session } from '../stores/sessions';
  import { imageUrl, viewing } from '../stores/images';
  import { toast } from '../stores/ui';
  import ChatTool from './ChatTool.svelte';
  import Icon from './Icon.svelte';

  let { session }: { session: Session } = $props();

  const chat = $derived($chats[session.id]);
  const items = $derived(chat?.items ?? []);
  const partial = $derived(chat?.partial ?? '');
  const activity = $derived(activityOf(session));
  const working = $derived(activity === 'working');
  const live = $derived(session.status !== 'stopped');

  $effect(() => {
    if (!$chats[session.id]?.loaded) requestChat(session.id);
  });

  // ---- scrolling: follow the bottom unless the reader scrolled up ----
  let scroller: HTMLDivElement;
  let stuck = $state(true);
  function onScroll() {
    stuck = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  }
  function toBottom(smooth = false) {
    scroller?.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }
  $effect(() => {
    items.length; partial; session.waiting; items[items.length - 1];
    if (stuck) tick().then(() => toBottom());
  });
  // Opening a session lands on its latest message.
  $effect(() => {
    session.id;
    stuck = true;
    tick().then(() => toBottom());
  });

  // ---- the message box ----
  // Drafts survive switching sessions (and switching to the terminal and back).
  const drafts: Record<string, string> = (globalThis as any).__chatDrafts ??= {};
  let text = $state('');
  let lastId = '';
  $effect.pre(() => {
    const id = session.id;
    if (id === lastId) return;
    lastId = id;
    text = drafts[id] ?? '';
  });
  $effect(() => {
    const t = text;
    drafts[untrack(() => session.id)] = t;
  });

  let box: HTMLTextAreaElement;
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

  function grow() {
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = Math.min(box.scrollHeight, 240) + 'px';
  }
  $effect(() => { text; tick().then(grow); });

  function send() {
    const t = text.trim();
    const files = pending[session.id] ?? [];
    if ((!t && !files.length) || !live) return;
    sendChat(session.id, t, files);
    pending = { ...pending, [session.id]: [] };
    text = '';
    stuck = true;
    tick().then(() => { grow(); toBottom(true); });
  }

  function onKey(e: KeyboardEvent) {
    // On a phone keyboard Enter is a new line; the send button sends.
    if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape' && working) {
      e.preventDefault();
      stop();
    }
  }

  function stop() {
    sendKeys(session.id, '\x1b');
  }

  // ---- attachments: held in the box, with thumbnails, until the message is
  // sent; then pictures go in as real image attachments (see sendPrompt) ----
  let fileInput: HTMLInputElement;
  const MAX_ATTACH = 25 * 1024 * 1024;
  let pending = $state<Record<string, Attachment[]>>({});
  const attachments = $derived(pending[session.id] ?? []);
  const canSend = $derived(!!text.trim() || attachments.length > 0);
  function readAsBase64(file: Blob): Promise<string> {
    return new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.readAsDataURL(file);
    });
  }
  async function attach(files: FileList | File[] | null) {
    const id = session.id;
    for (const file of Array.from(files ?? [])) {
      if (file.size > MAX_ATTACH) { toast(`${file.name} is too big to attach (25 MB max)`); continue; }
      const data = await readAsBase64(file);
      const isImage = /^image\/(png|jpeg|gif|webp)$/.test(file.type);
      const a: Attachment = {
        id: crypto.randomUUID(),
        name: file.name || (isImage ? 'image' : 'file'),
        type: file.type || 'application/octet-stream',
        data,
        preview: isImage ? data : undefined,
        size: file.size,
      };
      pending = { ...pending, [id]: [...(pending[id] ?? []), a] };
    }
    box?.focus();
  }
  function unattach(aid: string) {
    pending = { ...pending, [session.id]: attachments.filter((a) => a.id !== aid) };
  }
  // Dropped or pasted elsewhere on the page (App.svelte) while chat is showing.
  $effect(() => {
    const files = $incomingFiles;
    if (!files.length) return;
    incomingFiles.set([]);
    attach(files);
  });
  function onPaste(e: ClipboardEvent) {
    const files = Array.from(e.clipboardData?.items ?? []).filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean) as File[];
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    attach(files);
  }

  // ---- what Claude is waiting on ----
  const waiting = $derived(activity === 'waiting' ? session.waiting : null);
  let answered = $state('');
  $effect(() => { if (!waiting) answered = ''; });
  const question = $derived(waiting?.kind === 'question' && waiting.questions?.length === 1 && !waiting.questions[0].multiSelect ? waiting.questions[0] : null);

  // The dialogs take a number key for an option and Esc for "no".
  function answer(key: string, label: string) {
    if (answered) return;
    answered = label;
    sendKeys(session.id, key);
  }
  function openTerminal() {
    peekTerminal.set(true);
  }

  // Items, with tool runs grouped so the eye can skip them.
  function isTool(it: ChatItem) { return it.kind === 'tool'; }

  function fmtTime(ts: number) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
</script>

<div class="chat">
  <div class="scroll" bind:this={scroller} onscroll={onScroll}>
    <div class="col">
      {#if chat && !chat.available && !items.length}
        <div class="empty">
          {#if session.status === 'stopped'}
            <p>No conversation to show yet.</p>
          {:else if session.bridged === false && session.status === 'running'}
            <p>This session doesn't report to the chat view. Sessions started before this version, or with a Claude Code older than 2.1.287, only have the terminal.</p>
            <p>Restart it (or resume it) to get the chat view.</p>
            <button class="ghost" onclick={() => viewMode.set('terminal')}><Icon name="terminal" size={14} /> Show terminal</button>
          {:else}
            <p>Send a message to start.</p>
          {/if}
        </div>
      {/if}

      {#each items as item, i (item.id)}
        {#if item.kind === 'user'}
          <div class="msg user">
            {#if item.images?.length}
              <div class="uimgs">
                {#each item.images as img (img)}
                  <button class="thumb" onclick={() => viewing.set({ sessionId: session.id, imageId: img })}>
                    <img src={imageUrl(session.id, img)} alt="Attached" loading="lazy" onerror={(e) => ((e.currentTarget as HTMLElement).parentElement!.style.display = 'none')} />
                  </button>
                {/each}
              </div>
            {/if}
            {#if item.text}<div class="bubble">{item.text}</div>{/if}
            <div class="when">{fmtTime(item.ts)}</div>
          </div>
        {:else if item.kind === 'queued'}
          <div class="msg user queued">
            <div class="bubble">{item.text}</div>
            <div class="when">Queued — sends when Claude finishes this step</div>
          </div>
        {:else if item.kind === 'assistant'}
          <div class="msg assistant md">{@html renderMarkdown(item.text ?? '')}</div>
        {:else if item.kind === 'tool'}
          <div class="toolrow" class:first={!isTool(items[i - 1] ?? item) || i === 0}>
            <ChatTool {item} sessionId={session.id} />
          </div>
        {:else if item.kind === 'command'}
          <details class="cmd">
            <summary><code>{item.text}</code></summary>
            {#if item.output}<pre>{item.output}</pre>{/if}
          </details>
        {:else if item.kind === 'notice'}
          {#if item.level === 'recap'}
            <div class="recap"><span>Recap</span> {item.text}</div>
          {:else}
            <div class="notice" class:err={item.level === 'error'} class:meta={item.level === 'meta'}>
              {#if item.level === 'error'}<Icon name="alert" size={12} />{/if}
              {item.text}
            </div>
          {/if}
        {/if}
      {/each}

      {#if partial}
        <div class="msg assistant md streaming">{@html renderMarkdownLive(partial)}</div>
      {:else if working}
        <div class="working"><span class="dots"><i></i><i></i><i></i></span> Working…</div>
      {/if}

      {#if waiting}
        <div class="ask slide-up">
          {#if waiting.kind === 'permission'}
            <div class="ask-title"><Icon name="alert" size={14} /> Claude wants to use <b>{waiting.tool || 'a tool'}</b></div>
            {#if waiting.detail}<pre class="ask-detail">{waiting.detail}</pre>{/if}
            <div class="ask-actions">
              <button class="primary" disabled={!!answered} onclick={() => answer('1', 'Allowed')}><Icon name="check" size={14} /> Allow</button>
              <button disabled={!!answered} onclick={() => answer('\x1b', 'Denied')}>Deny</button>
              <button class="ghost" onclick={openTerminal}>More options…</button>
            </div>
          {:else if waiting.kind === 'plan'}
            <div class="ask-title">Plan ready for review</div>
            {#if waiting.plan}<div class="ask-plan md">{@html renderMarkdown(waiting.plan)}</div>{/if}
            <div class="ask-actions">
              <button class="primary" onclick={openTerminal}><Icon name="terminal" size={14} /> Review in terminal</button>
            </div>
          {:else}
            <div class="ask-title">{question?.question || waiting.text || 'Claude has a question'}</div>
            {#if question}
              <div class="options">
                {#each question.options as o, oi (oi)}
                  <button class="option" disabled={!!answered} onclick={() => answer(String(oi + 1), o.label)}>
                    <span class="olabel">{o.label}</span>
                    {#if o.description}<span class="odesc">{o.description}</span>{/if}
                  </button>
                {/each}
              </div>
              <div class="ask-actions">
                <button class="ghost" onclick={openTerminal}>Type another answer…</button>
              </div>
            {:else}
              <div class="ask-actions">
                <button class="primary" onclick={openTerminal}><Icon name="terminal" size={14} /> Answer in terminal</button>
              </div>
            {/if}
          {/if}
          {#if answered}<div class="ask-sent">{answered} — sent</div>{/if}
        </div>
      {/if}
    </div>
  </div>

  {#if !stuck}
    <button class="jump" onclick={() => { stuck = true; toBottom(true); }} title="Jump to latest">↓</button>
  {/if}

  <div class="composer">
    {#if attachments.length}
      <div class="attach-row">
        {#each attachments as a (a.id)}
          <div class="chip" class:pic={!!a.preview} title={a.name}>
            {#if a.preview}<img src={a.preview} alt={a.name} />{:else}<Icon name="file" size={16} /><span class="fname">{a.name}</span>{/if}
            <button class="x" onclick={() => unattach(a.id)} title="Remove" aria-label="Remove {a.name}"><Icon name="x" size={11} /></button>
          </div>
        {/each}
      </div>
    {/if}
    <div class="box" class:disabled={!live}>
      <button class="ghost icon" onclick={() => fileInput.click()} title="Attach a file or image" disabled={!live}><Icon name="paperclip" size={16} /></button>
      <textarea
        bind:this={box}
        bind:value={text}
        rows="1"
        placeholder={live ? (working ? 'Queue a message…' : 'Message Claude…') : 'Session stopped'}
        disabled={!live}
        onkeydown={onKey}
        onpaste={onPaste}
        enterkeyhint={coarse ? 'enter' : 'send'}
      ></textarea>
      {#if working && !canSend}
        <button class="send stop" onclick={stop} title="Stop (Esc)"><Icon name="stop" size={14} /></button>
      {:else}
        <button class="send" onclick={send} disabled={!canSend || !live} title="Send (Enter)"><Icon name="send" size={16} /></button>
      {/if}
    </div>
    <input bind:this={fileInput} type="file" multiple class="hidden" onchange={(e) => { attach((e.currentTarget as HTMLInputElement).files); (e.currentTarget as HTMLInputElement).value = ''; }} />
  </div>
</div>

<style>
  .chat {
    position: absolute; inset: 0; z-index: 3; display: flex; flex-direction: column;
    background: var(--bg);
  }
  .scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
  .col { max-width: 820px; margin: 0 auto; padding: 22px 20px 12px; }
  @media (max-width: 760px) { .col { padding: 14px 12px 8px; } }

  .empty { color: var(--muted); text-align: center; padding: 60px 10px; font-size: 14px; }
  .empty p { margin: 0 0 10px; }

  .msg { margin: 14px 0; }
  .msg.user { display: flex; flex-direction: column; align-items: flex-end; }
  .bubble {
    max-width: 85%; background: var(--panel-2); border: 1px solid var(--border);
    border-radius: 16px 16px 4px 16px; padding: 9px 14px; white-space: pre-wrap; word-break: break-word;
    font-size: 14.5px; line-height: 1.5;
  }
  .queued .bubble { opacity: .6; border-style: dashed; }
  .when { font-size: 11px; color: var(--muted); margin-top: 3px; opacity: 0; transition: opacity var(--dur-fast); }
  .msg.user:hover .when, .queued .when { opacity: 1; }
  .uimgs { display: flex; gap: 6px; margin-bottom: 6px; flex-wrap: wrap; justify-content: flex-end; }
  .thumb { padding: 0; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; line-height: 0; background: var(--panel-2); }
  .thumb img { max-width: 220px; max-height: 160px; object-fit: contain; display: block; }

  .msg.assistant { font-size: 14.5px; line-height: 1.6; }
  .streaming :global(> *:last-child)::after {
    content: ''; display: inline-block; width: 7px; height: 14px; margin-left: 2px; vertical-align: -2px;
    background: var(--accent); animation: blink 1s steps(2) infinite;
  }
  @keyframes blink { 50% { opacity: 0; } }

  .md :global(p) { margin: 0 0 10px; }
  .md :global(p:last-child) { margin-bottom: 0; }
  .md :global(h1), .md :global(h2), .md :global(h3), .md :global(h4) { margin: 16px 0 8px; line-height: 1.3; }
  .md :global(h1) { font-size: 20px; } .md :global(h2) { font-size: 17px; } .md :global(h3), .md :global(h4) { font-size: 15px; }
  .md :global(ul), .md :global(ol) { margin: 0 0 10px; padding-left: 22px; }
  .md :global(li) { margin: 3px 0; }
  .md :global(code) {
    font: 12.5px Consolas, 'Cascadia Code', monospace; background: var(--panel-2);
    border: 1px solid var(--border); border-radius: 4px; padding: 1px 5px;
  }
  .md :global(pre) {
    background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px;
    padding: 10px 12px; overflow-x: auto; margin: 0 0 10px;
  }
  .md :global(pre code) { background: none; border: 0; padding: 0; font-size: 12.5px; line-height: 1.5; }
  .md :global(a) { color: var(--accent); }
  .md :global(blockquote) { margin: 0 0 10px; padding-left: 12px; border-left: 3px solid var(--border); color: var(--muted); }
  .md :global(table) { border-collapse: collapse; margin: 0 0 10px; font-size: 13px; display: block; overflow-x: auto; }
  .md :global(th), .md :global(td) { border: 1px solid var(--border); padding: 5px 9px; text-align: left; }
  .md :global(th) { background: var(--panel-2); }
  .md :global(hr) { border: 0; border-top: 1px solid var(--border); margin: 14px 0; }

  .toolrow.first { margin-top: 10px; }
  .toolrow + :not(.toolrow) { margin-top: 10px; }

  .cmd { margin: 10px 0; font-size: 13px; }
  .cmd summary { cursor: pointer; color: var(--muted); list-style: none; }
  .cmd summary::-webkit-details-marker { display: none; }
  .cmd pre {
    margin: 6px 0 0; padding: 8px 10px; background: var(--panel-2); border: 1px solid var(--border);
    border-radius: 6px; font: 12px/1.45 Consolas, monospace; white-space: pre-wrap; max-height: 300px; overflow: auto;
  }
  .notice { text-align: center; font-size: 12px; color: var(--muted); margin: 12px 0; display: flex; gap: 6px; align-items: center; justify-content: center; }
  .notice.meta { font-size: 11px; opacity: .7; margin: 6px 0 16px; }
  .notice.err { color: var(--danger); }
  .recap { font-size: 13px; color: var(--muted); border: 1px dashed var(--border); border-radius: 8px; padding: 8px 12px; margin: 14px 0; }
  .recap span { font-weight: 600; color: var(--text); margin-right: 4px; }

  .working { color: var(--muted); font-size: 13px; margin: 12px 0; display: flex; align-items: center; gap: 8px; }
  .dots { display: inline-flex; gap: 3px; }
  .dots i { width: 5px; height: 5px; border-radius: 50%; background: var(--accent); animation: bounce 1.2s infinite ease-in-out; }
  .dots i:nth-child(2) { animation-delay: .15s; } .dots i:nth-child(3) { animation-delay: .3s; }
  @keyframes bounce { 0%, 80%, 100% { opacity: .25; transform: translateY(0); } 40% { opacity: 1; transform: translateY(-3px); } }

  .ask {
    margin: 14px 0 6px; border: 1px solid var(--warn); border-radius: 12px; padding: 14px 16px;
    background: color-mix(in srgb, var(--warn) 7%, var(--panel));
  }
  .ask-title { font-size: 14.5px; font-weight: 600; margin-bottom: 10px; display: flex; gap: 7px; align-items: center; flex-wrap: wrap; }
  .ask-detail {
    margin: 0 0 12px; padding: 8px 10px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 6px;
    font: 12px/1.45 Consolas, monospace; white-space: pre-wrap; word-break: break-word; max-height: 200px; overflow: auto;
  }
  .ask-plan { max-height: 45vh; overflow: auto; margin-bottom: 12px; font-size: 13.5px; padding-right: 6px; }
  .ask-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .ask-actions button { display: inline-flex; align-items: center; gap: 6px; }
  .options { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
  .option { text-align: left; display: flex; flex-direction: column; gap: 2px; padding: 9px 12px; border-radius: 8px; }
  .olabel { font-weight: 600; font-size: 13.5px; }
  .odesc { font-size: 12px; color: var(--muted); }
  .ask-sent { margin-top: 8px; font-size: 12px; color: var(--muted); }

  .jump {
    position: absolute; right: 22px; bottom: 86px; width: 34px; height: 34px; border-radius: 50%;
    padding: 0; box-shadow: var(--shadow); z-index: 2; font-size: 16px;
  }

  .composer { flex: none; padding: 8px 16px 14px; }
  @media (max-width: 760px) { .composer { padding: 6px 8px 8px; } }
  .box {
    max-width: 820px; margin: 0 auto; display: flex; align-items: flex-end; gap: 6px;
    background: var(--panel); border: 1px solid var(--border); border-radius: 16px; padding: 6px 6px 6px 4px;
    box-shadow: 0 2px 10px rgba(0, 0, 0, .12);
  }
  .box:focus-within { border-color: color-mix(in srgb, var(--accent) 60%, var(--border)); }
  .box.disabled { opacity: .6; }
  textarea {
    flex: 1; resize: none; border: 0; outline: none; background: transparent; color: var(--text);
    font: inherit; font-size: 15px; line-height: 1.45; padding: 7px 4px; max-height: 240px; min-height: 22px;
  }
  /* Under 16px, iOS zooms the page in on focus. */
  @media (pointer: coarse) { textarea { font-size: 16px; } }
  .icon { padding: 7px; border: 0; flex: none; }
  .send {
    flex: none; width: 34px; height: 34px; padding: 0; border-radius: 10px; display: inline-flex;
    align-items: center; justify-content: center; background: var(--accent); border-color: var(--accent); color: #fff;
  }
  .send:disabled { background: var(--panel-2); border-color: var(--border); color: var(--muted); }
  .send.stop { background: var(--text); border-color: var(--text); color: var(--bg); }
  .attach-row { max-width: 820px; margin: 0 auto 6px; display: flex; gap: 8px; flex-wrap: wrap; }
  .chip {
    position: relative; display: flex; align-items: center; gap: 6px; height: 64px; padding: 0 26px 0 10px;
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px; max-width: 220px;
  }
  .chip.pic { padding: 0; width: 64px; overflow: hidden; }
  .chip img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .fname { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .x {
    position: absolute; top: 3px; right: 3px; width: 18px; height: 18px; padding: 0; border-radius: 50%;
    display: inline-flex; align-items: center; justify-content: center;
    background: color-mix(in srgb, var(--bg) 80%, transparent); border: 1px solid var(--border);
  }
  .hidden { display: none; }
</style>
