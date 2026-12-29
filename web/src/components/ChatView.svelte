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
  import {
    chats, requestChat, sendChat, sendKeys, peekTerminal, viewMode, incomingFiles,
    commands, requestCommands, isInteractiveCommand, taskList, TASK_TOOLS, modelLabel,
    backgroundTasks, backgroundSummary,
    checkpoints, requestCheckpoints, previewRewind, rewindTo, rewindPreview, rewindResult,
    type ChatItem, type Attachment,
  } from '../stores/chat';
  import { activityOf, agentName, type Session } from '../stores/sessions';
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

  // Task-list tool calls become the checklist card, not lines in the flow.
  const shown = $derived(items.filter((it) => !(it.kind === 'tool' && it.name && TASK_TOOLS.has(it.name))));
  const tasks = $derived(taskList(items));
  const tasksDone = $derived(tasks.filter((t) => t.status === 'completed').length);
  let tasksOpen = $state(true);
  // A finished list folds itself away; a new one opens again.
  $effect(() => { tasksOpen = tasks.length > 0 && tasksDone < tasks.length; });

  // ---- background work: subagents and backgrounded commands ----
  const bgTasks = $derived(backgroundTasks(items, live, session.startedAt));
  const bgRunning = $derived(bgTasks.filter((t) => t.state === 'running').length);
  const bgSummary = $derived(backgroundSummary(bgTasks));
  let bgOpen = $state(false);
  // A clock for the running tasks' elapsed time, only while any run.
  let now = $state(Date.now());
  $effect(() => {
    if (!bgRunning) return;
    const t = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(t);
  });
  function elapsed(ms: number) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }
  const BG_KIND = { agent: 'Subagent', shell: 'Command', monitor: 'Monitor' } as const;
  // Show the line in the chat that started it.
  function showTask(id: string) {
    const el = scroller?.querySelector(`[data-item="${CSS.escape(id)}"]`);
    if (!el) return;
    stuck = false;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // ---- checkpoints: rewind the files to before one of your messages ----
  $effect(() => { requestCheckpoints(session.id); });
  const cps = $derived($checkpoints[session.id] ?? []);
  // Which checkpoint belongs to which of your messages. The CLI may write the
  // message to its transcript after the turn has started (and the snapshot
  // been taken), so the label is often missing: then it's matched by time —
  // the first turn checkpoint after the message was sent and before the next.
  const cpByItem = $derived.by(() => {
    const map = new Map<string, (typeof cps)[number]>();
    const turns = cps.filter((c) => c.kind === 'turn');
    const used = new Set<number>();
    for (const c of turns) if (c.item) { map.set(c.item, c); used.add(c.seq); }
    const users = items.filter((it) => it.kind === 'user');
    users.forEach((u, i) => {
      if (map.has(u.id)) return;
      const next = users[i + 1];
      const c = turns.find((c) => !used.has(c.seq) && c.ts >= u.ts - 5000 && (!next || c.ts < next.ts));
      if (c) { map.set(u.id, c); used.add(c.seq); }
    });
    return map;
  });
  function checkpointFor(itemId: string) {
    return cpByItem.get(itemId) ?? null;
  }
  let rewindAsk = $state<{ seq: number; prompt: string } | null>(null);
  let rewinding = $state(false);
  let undoBar = $state<{ seq: number; prompt: string } | null>(null);
  const preview = $derived(rewindAsk && $rewindPreview && $rewindPreview.id === session.id && $rewindPreview.seq === rewindAsk.seq ? $rewindPreview : null);
  function askRewind(itemId: string, prompt: string) {
    const cp = checkpointFor(itemId);
    if (!cp) return;
    rewindAsk = { seq: cp.seq, prompt };
    previewRewind(session.id, cp.seq);
  }
  function doRewind() {
    if (!rewindAsk) return;
    rewinding = true;
    rewindTo(session.id, rewindAsk.seq);
  }
  $effect(() => {
    const r = $rewindResult;
    if (!r || r.id !== session.id) return;
    rewindResult.set(null);
    rewinding = false;
    if (!r.ok) { toast(r.message || 'Rewind failed'); return; }
    const what = rewindAsk;
    rewindAsk = null;
    if (what) {
      undoBar = { seq: r.undoSeq!, prompt: what.prompt };
      // Claude doesn't know the files moved: offer a note to tell it.
      if (!text.trim()) text = `I rewound the files to how they were before my message "${what.prompt.slice(0, 80)}". `;
      toast(`Files rewound: ${r.restored ?? 0} restored, ${r.deleted ?? 0} removed`);
    } else {
      undoBar = null;
      toast('Rewind undone');
    }
  });
  function undoRewind() {
    if (!undoBar) return;
    rewindTo(session.id, undoBar.seq);
  }

  // ---- header: model, effort, context, and the two commands people reach for ----
  const contextPct = $derived(session.context?.percent ?? null);
  function compact() { if (live) sendChat(session.id, '/compact'); }
  function clearChat() {
    if (!live) return;
    if (!confirm('Start a new conversation in this session? Claude forgets this one (it stays saved and can be resumed).')) return;
    sendChat(session.id, '/clear');
  }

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
    // A command that opens a menu is used in the terminal.
    if (!files.length && isInteractiveCommand(t)) setTimeout(() => peekTerminal.set(true), 400);
    pending = { ...pending, [session.id]: [] };
    text = '';
    stuck = true;
    tick().then(() => { grow(); toBottom(true); });
  }

  // ---- "/" menu: the session's own commands, filtered as you type ----
  const slashQuery = $derived(/^\/[^\s]*$/.test(text) && live ? text.slice(1).toLowerCase() : null);
  const slashAll = $derived($commands[session.id] ?? []);
  const slashMatches = $derived.by(() => {
    if (slashQuery === null) return [];
    const q = slashQuery;
    const starts = slashAll.filter((c) => c.name.toLowerCase().startsWith(q));
    const contains = slashAll.filter((c) => !c.name.toLowerCase().startsWith(q) && (c.name.toLowerCase().includes(q) || (q.length > 2 && c.description.toLowerCase().includes(q))));
    return [...starts, ...contains].slice(0, 8);
  });
  let slashSel = $state(0);
  let slashClosed = $state(false);
  $effect(() => { slashQuery; slashSel = 0; slashClosed = false; });
  // Ask for the list the first time "/" is typed (and again per session).
  $effect(() => { if (slashQuery !== null && !$commands[session.id]) requestCommands(session.id); });
  const slashOpen = $derived(slashMatches.length > 0 && !slashClosed);
  function pickSlash(name: string) {
    text = '/' + name + ' ';
    box?.focus();
  }

  function onKey(e: KeyboardEvent) {
    if (slashOpen) {
      if (e.key === 'ArrowDown') { e.preventDefault(); slashSel = (slashSel + 1) % slashMatches.length; return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); slashSel = (slashSel - 1 + slashMatches.length) % slashMatches.length; return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && slashMatches[slashSel] && '/' + slashMatches[slashSel].name !== text.trim())) {
        e.preventDefault(); pickSlash(slashMatches[slashSel].name); return;
      }
      if (e.key === 'Escape') { e.preventDefault(); slashClosed = true; return; }
    }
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
  // Several questions, or a multiple-choice one: picked here, then sent as
  // the keys the CLI's dialog takes (verified against a real CLI): a single
  // choice is its digit (which moves to the next question), a multiple choice
  // is a digit per box then Tab, and the Review step that follows takes "1"
  // for "Submit answers".
  const form = $derived(waiting?.kind === 'question' && !question && waiting.questions?.length ? waiting.questions : null);
  let picks = $state<number[][]>([]);
  // Reset only for a different question: the session object is replaced on
  // every status update, which would otherwise clear choices mid-pick.
  let formKey = '';
  $effect(() => {
    const key = form ? JSON.stringify(form) : '';
    if (key !== formKey) { formKey = key; picks = (form ?? []).map(() => []); }
  });
  function pick(qi: number, oi: number, multi: boolean) {
    if (answered) return;
    const cur = picks[qi] ?? [];
    picks[qi] = multi ? (cur.includes(oi) ? cur.filter((x) => x !== oi) : [...cur, oi]) : [oi];
  }
  const formReady = $derived(!!form && form.every((_, qi) => (picks[qi]?.length ?? 0) > 0));
  async function submitForm() {
    if (!form || !formReady || answered) return;
    const keys: string[] = [];
    form.forEach((q, qi) => {
      const chosen = [...(picks[qi] ?? [])].sort((a, b) => a - b);
      if (q.multiSelect) keys.push(...chosen.map((i) => String(i + 1)), '\t');
      else keys.push(String(chosen[0] + 1));
    });
    keys.push('1');
    answered = form.map((q, qi) => (picks[qi] ?? []).map((i) => q.options[i]?.label).join(', ')).join(' · ');
    const id = session.id;
    for (const k of keys) {
      sendKeys(id, k);
      await new Promise((r) => setTimeout(r, 350));
    }
  }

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

{#if rewindAsk}
  <div class="rw-modal" role="dialog" aria-modal="true" aria-label="Rewind files">
    <div class="rw-card">
      <h3>Rewind files?</h3>
      <p>Put this folder's files back the way they were before:</p>
      <blockquote>{rewindAsk.prompt.slice(0, 200) || '(your message)'}</blockquote>
      {#if !preview}
        <p class="dim">Checking what would change…</p>
      {:else if preview.error}
        <p class="err">{preview.error}</p>
      {:else if !preview.files.length}
        <p class="dim">Nothing has changed since then.</p>
      {:else}
        <ul class="rw-files">
          {#each preview.files.slice(0, 200) as f (f.path)}
            <li><span class="st {f.status}">{f.status === 'delete' ? 'remove' : f.status === 'recreate' ? 'bring back' : 'restore'}</span> <code>{f.path}</code></li>
          {/each}
        </ul>
        {#if preview.files.length > 200}<p class="dim">…and {preview.files.length - 200} more.</p>{/if}
      {/if}
      <p class="dim small">Claude's conversation is not rewound, and git commits made since are kept (only the files change). You can undo this.</p>
      <div class="rw-actions">
        <button class="ghost" onclick={() => (rewindAsk = null)} disabled={rewinding}>Cancel</button>
        <button class="primary" onclick={doRewind} disabled={rewinding || !preview || !!preview.error || !preview.files.length}>{rewinding ? 'Rewinding…' : 'Rewind files'}</button>
      </div>
    </div>
  </div>
{/if}

<div class="chat">
  {#if session.model || contextPct !== null || live}
    <div class="chathead">
      <div class="meta">
        {#if session.model}<span class="model" title={session.model}>{modelLabel(session.model)}</span>{/if}
        {#if session.effort}<span class="dim">{session.effort} effort</span>{/if}
        {#if contextPct === null && session.context?.tokens}
          <span class="dim" title="Tokens in the conversation">{Math.round(session.context.tokens / 1000)}k tokens</span>
        {/if}
        {#if contextPct !== null}
          <span class="ctx" class:warn={contextPct >= 60} class:hot={contextPct >= 80} title="How full the context window is">
            <span class="ctxbar"><span style="width: {Math.min(100, contextPct)}%"></span></span>{Math.round(contextPct)}% context
          </span>
        {/if}
        {#if session.cost != null}<span class="dim" title="Estimated cost of this conversation">${session.cost.toFixed(2)}</span>{/if}
      </div>
      <div class="acts">
        <button class="ghost" onclick={compact} disabled={!live} title="Summarize the conversation so far to free up context (/compact)">Compact</button>
        <button class="ghost" onclick={clearChat} disabled={!live} title="Start a new conversation (/clear)">Clear</button>
        <button class="ghost" onclick={() => peekTerminal.set(true)} title="Model, effort and other settings are in the terminal (/model, /effort, /config)"><Icon name="terminal" size={13} /></button>
      </div>
    </div>
  {/if}
  <div class="scroll" bind:this={scroller} onscroll={onScroll}>
    {#if tasks.length}
      <div class="tasks-wrap">
        <div class="tasks">
          <button class="tasks-head" onclick={() => (tasksOpen = !tasksOpen)} aria-expanded={tasksOpen}>
            <span class="tbar"><span style="width: {(tasksDone / tasks.length) * 100}%"></span></span>
            <span>{tasksDone === tasks.length ? 'All done' : 'Tasks'} · {tasksDone} of {tasks.length}</span>
            <span class="chev" class:open={tasksOpen}><Icon name="chevron-right" size={12} /></span>
          </button>
          {#if tasksOpen}
            <ul>
              {#each tasks as t (t.id)}
                <li class={t.status}>
                  <span class="tick">{#if t.status === 'completed'}<Icon name="check" size={11} />{/if}</span>
                  <span class="ttext">{t.status === 'in_progress' && t.active ? t.active : t.text}</span>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      </div>
    {/if}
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

      {#each shown as item, i (item.id)}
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
            <div class="when">
              {fmtTime(item.ts)}
              {#if checkpointFor(item.id)}
                <button class="rw" onclick={() => askRewind(item.id, item.text ?? '')} disabled={working || !!rewindAsk}
                  title="Put the files back the way they were before this message">↺ Rewind files</button>
              {/if}
            </div>
          </div>
        {:else if item.kind === 'queued'}
          <div class="msg user queued">
            <div class="bubble">{item.text}</div>
            <div class="when">Queued — sends when Claude finishes this step</div>
          </div>
        {:else if item.kind === 'assistant'}
          <div class="msg assistant md">{@html renderMarkdown(item.text ?? '')}</div>
        {:else if item.kind === 'tool'}
          <div class="toolrow" data-item={item.id} class:first={!isTool(shown[i - 1] ?? item) || i === 0}>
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
            <div class="ask-title"><Icon name="alert" size={14} /> {agentName(session)} wants to use <b>{waiting.tool || 'a tool'}</b></div>
            {#if waiting.detail}<pre class="ask-detail">{waiting.detail}</pre>{/if}
            <div class="ask-actions">
              {#if session.agent === 'kimi'}
                <!-- Kimi's approval dialog has its own keys: answer it in the terminal. -->
                <button class="primary" onclick={openTerminal}><Icon name="terminal" size={14} /> Answer in terminal</button>
              {:else}
                <button class="primary" disabled={!!answered} onclick={() => answer('1', 'Allowed')}><Icon name="check" size={14} /> Allow</button>
                <button disabled={!!answered} onclick={() => answer('\x1b', 'Denied')}>Deny</button>
                <button class="ghost" onclick={openTerminal}>More options…</button>
              {/if}
            </div>
          {:else if waiting.kind === 'trust'}
            <div class="ask-title"><Icon name="alert" size={14} /> {agentName(session)} asks whether to trust this folder</div>
            <pre class="ask-detail">{session.cwd}</pre>
            <div class="ask-actions">
              <!-- Kimi's trust dialog is arrow-driven, with "Trust and continue" first: Enter picks it. -->
              <button class="primary" disabled={!!answered} onclick={() => answer('\r', 'Trusted')}><Icon name="check" size={14} /> Trust and continue</button>
              <button class="ghost" onclick={openTerminal}>Open terminal</button>
            </div>
          {:else if waiting.kind === 'plan'}
            <div class="ask-title">Plan ready for review</div>
            {#if waiting.plan}<div class="ask-plan md">{@html renderMarkdown(waiting.plan)}</div>{/if}
            <div class="ask-actions">
              <button class="primary" onclick={openTerminal}><Icon name="terminal" size={14} /> Review in terminal</button>
            </div>
          {:else}
            <div class="ask-title">{form && form.length > 1 ? `${agentName(session)} has ${form.length} questions` : question?.question || waiting.text || 'Claude has a question'}</div>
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
            {:else if form}
              {#each form as q, qi (qi)}
                <div class="fq">
                  {#if form.length > 1 || q.question !== waiting.text}
                    <div class="fq-title">{#if q.header}<span class="qchip">{q.header}</span>{/if} {q.question}{#if q.multiSelect}<span class="hint"> — pick any</span>{/if}</div>
                  {/if}
                  <div class="options">
                    {#each q.options as o, oi (oi)}
                      <button class="option" class:sel={picks[qi]?.includes(oi)} disabled={!!answered} onclick={() => pick(qi, oi, q.multiSelect)} aria-pressed={picks[qi]?.includes(oi) ?? false}>
                        <span class="olabel"><span class="mark" class:square={q.multiSelect}>{#if picks[qi]?.includes(oi)}<Icon name="check" size={11} />{/if}</span>{o.label}</span>
                        {#if o.description}<span class="odesc">{o.description}</span>{/if}
                      </button>
                    {/each}
                  </div>
                </div>
              {/each}
              <div class="ask-actions">
                <button class="primary" disabled={!formReady || !!answered} onclick={submitForm}><Icon name="send" size={14} /> Submit answers</button>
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
    {#if bgTasks.length}
      <div class="bgw" class:open={bgOpen}>
        {#if bgOpen}
          <ul class="bglist">
            {#each bgTasks as t (t.id)}
              <li>
                <button class="bgrow" onclick={() => showTask(t.id)} title="Show where it started">
                  <span class="bgstate {t.state}">{#if t.state === 'completed'}<Icon name="check" size={10} />{:else if t.state !== 'running'}<Icon name="x" size={10} />{/if}</span>
                  <span class="bgtext">
                    <span class="bglabel">{t.label}</span>
                    {#if t.summary && t.summary !== t.label}<span class="bgsum">{t.summary}</span>{/if}
                  </span>
                  <span class="bgmeta">
                    {BG_KIND[t.kind]} ·
                    {#if t.state === 'running'}{elapsed(now - t.ts)}{:else if t.endTs}{t.state === 'completed' ? '' : t.state + ' · '}{elapsed(t.endTs - t.ts)}{:else}{t.state}{/if}
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
        <button class="bgbar" onclick={() => (bgOpen = !bgOpen)} aria-expanded={bgOpen}>
          {#if bgRunning}<span class="dots"><i></i><i></i><i></i></span>{:else}<Icon name="check" size={12} />{/if}
          <span>{bgSummary}</span>
          <span class="chev" class:open={bgOpen}><Icon name="chevron-right" size={12} /></span>
        </button>
      </div>
    {/if}
    {#if undoBar}
      <div class="undo-bar">
        <span>Files rewound to before “{undoBar.prompt.slice(0, 60)}”.</span>
        <button class="ghost" onclick={undoRewind}>Undo</button>
        <button class="ghost x2" onclick={() => (undoBar = null)} aria-label="Dismiss"><Icon name="x" size={12} /></button>
      </div>
    {/if}
    {#if slashOpen}
      <div class="slash" role="listbox" aria-label="Commands">
        {#each slashMatches as c, ci (c.name)}
          <button class="sl" class:sel={ci === slashSel} role="option" aria-selected={ci === slashSel}
            onmousedown={(e) => { e.preventDefault(); pickSlash(c.name); }} onmouseenter={() => (slashSel = ci)}>
            <span class="sn">/{c.name}</span>
            <span class="sd">{c.description}</span>
            {#if c.source !== 'builtin'}<span class="ss">{c.source}</span>{/if}
          </button>
        {/each}
      </div>
    {/if}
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
        placeholder={live ? (working ? 'Queue a message…' : `Message ${agentName(session)}…`) : 'Session stopped'}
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
  .fq { margin-bottom: 4px; }
  .fq-title { font-size: 13.5px; font-weight: 600; margin: 4px 0 8px; }
  .fq-title .qchip { font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 999px; background: var(--panel-2); border: 1px solid var(--border); color: var(--muted); margin-right: 4px; }
  .fq-title .hint { font-weight: 400; color: var(--muted); font-size: 12px; }
  .option.sel { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }
  .olabel { display: inline-flex; align-items: center; gap: 8px; }
  .mark { width: 15px; height: 15px; flex: none; border-radius: 50%; border: 1.5px solid var(--muted); display: inline-flex; align-items: center; justify-content: center; color: var(--accent); }
  .mark.square { border-radius: 4px; }
  .option.sel .mark { border-color: var(--accent); background: var(--accent); color: var(--bg); }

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
  .rw { border: 0; background: transparent; padding: 0 0 0 8px; font-size: 11px; color: var(--muted); }
  .rw:hover:not(:disabled) { color: var(--accent); }
  @media (pointer: coarse) { .msg.user .when { opacity: 1; } }
  .rw-modal {
    position: absolute; inset: 0; z-index: 8; display: flex; align-items: center; justify-content: center;
    background: color-mix(in srgb, var(--bg) 70%, transparent); backdrop-filter: blur(2px); padding: 16px;
  }
  .rw-card {
    width: min(560px, 100%); max-height: 90%; overflow: auto; background: var(--panel); border: 1px solid var(--border);
    border-radius: 12px; box-shadow: var(--shadow); padding: 18px 20px;
  }
  .rw-card h3 { margin: 0 0 8px; }
  .rw-card p { margin: 0 0 10px; font-size: 13.5px; }
  .rw-card blockquote { margin: 0 0 12px; padding: 8px 12px; border-left: 3px solid var(--accent); background: var(--panel-2); border-radius: 6px; font-size: 13px; white-space: pre-wrap; }
  .rw-card .dim { color: var(--muted); }
  .rw-card .small { font-size: 12px; }
  .rw-card .err { color: var(--danger); }
  .rw-files { list-style: none; margin: 0 0 10px; padding: 8px 10px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; max-height: 240px; overflow: auto; font-size: 12.5px; }
  .rw-files li { padding: 2px 0; display: flex; gap: 8px; align-items: baseline; }
  .rw-files code { word-break: break-all; }
  .st { flex: none; font-size: 11px; width: 74px; color: var(--accent); }
  .st.delete { color: var(--danger); }
  .st.recreate { color: var(--ok); }
  .rw-actions { display: flex; justify-content: flex-end; gap: 8px; }
  .bgw { max-width: 820px; margin: 0 auto 6px; }
  .bgw.open { border: 1px solid var(--border); border-radius: 10px; background: var(--panel); }
  .bgbar {
    display: flex; align-items: center; gap: 8px; width: 100%; border: 0; background: transparent;
    padding: 4px 6px; font-size: 13px; color: var(--muted); text-align: left; border-radius: 8px;
  }
  .bgw.open .bgbar { padding: 7px 12px; border-top: 1px solid var(--border); border-radius: 0 0 10px 10px; }
  .bgbar:hover { color: var(--text); }
  .bgbar .chev { display: inline-flex; opacity: .6; transform: rotate(-90deg); transition: transform var(--dur-fast) var(--ease); }
  .bgbar .chev.open { transform: rotate(90deg); }
  .bglist { list-style: none; margin: 0; padding: 4px; max-height: 34vh; overflow-y: auto; }
  .bgrow {
    display: flex; align-items: flex-start; gap: 9px; width: 100%; border: 0; background: transparent;
    padding: 6px 8px; border-radius: 6px; text-align: left; color: var(--text); font-size: 13px;
  }
  .bgrow:hover { background: var(--panel-2); }
  .bgstate {
    width: 14px; height: 14px; border-radius: 50%; flex: none; margin-top: 2px; display: inline-flex;
    align-items: center; justify-content: center; border: 1.5px solid var(--muted); color: var(--bg);
  }
  .bgstate.running { border-color: var(--accent); border-top-color: transparent; animation: spin 1s linear infinite; }
  .bgstate.completed { background: var(--ok); border-color: var(--ok); }
  .bgstate.failed, .bgstate.killed, .bgstate.error { background: var(--danger); border-color: var(--danger); }
  .bgstate.stopped, .bgstate.cancelled { background: var(--muted); }
  @keyframes spin { to { transform: rotate(360deg); } }
  .bgtext { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .bglabel { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bgsum { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; }
  .bgmeta { flex: none; color: var(--muted); font-size: 11.5px; font-variant-numeric: tabular-nums; margin-top: 1px; }
  .undo-bar {
    max-width: 820px; margin: 0 auto 6px; display: flex; align-items: center; gap: 8px; font-size: 12.5px;
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 6px 8px 6px 12px;
  }
  .undo-bar span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
  .undo-bar button { padding: 3px 10px; font-size: 12px; }
  .undo-bar .x2 { padding: 3px 5px; display: inline-flex; }

  .chathead {
    flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 5px 14px; border-bottom: 1px solid var(--border); font-size: 12px; color: var(--muted);
    background: var(--bg); min-height: 34px;
  }
  .meta { display: flex; align-items: center; gap: 12px; min-width: 0; overflow: hidden; white-space: nowrap; }
  .model { color: var(--text); font-weight: 600; }
  .ctx { display: inline-flex; align-items: center; gap: 6px; }
  .ctxbar { width: 46px; height: 4px; border-radius: 2px; background: var(--panel-2); overflow: hidden; display: inline-block; }
  .ctxbar span { display: block; height: 100%; background: var(--ok); }
  .ctx.warn .ctxbar span { background: var(--warn); }
  .ctx.hot .ctxbar span { background: var(--danger); }
  .ctx.hot { color: var(--danger); }
  .acts { display: flex; gap: 4px; flex: none; }
  .acts button { padding: 3px 9px; font-size: 12px; display: inline-flex; align-items: center; }
  @media (max-width: 760px) { .meta .dim { display: none; } }

  .tasks-wrap { position: sticky; top: 0; z-index: 2; padding: 8px 20px 0; background: linear-gradient(var(--bg) 70%, transparent); }
  .tasks { max-width: 820px; margin: 0 auto; border: 1px solid var(--border); border-radius: 10px; background: var(--panel); box-shadow: 0 2px 10px rgba(0,0,0,.12); }
  .tasks-head { display: flex; align-items: center; gap: 10px; width: 100%; border: 0; background: transparent; padding: 8px 12px; font-size: 13px; color: var(--text); text-align: left; }
  .tbar { width: 60px; height: 5px; border-radius: 3px; background: var(--panel-2); overflow: hidden; flex: none; }
  .tbar span { display: block; height: 100%; background: var(--ok); transition: width var(--dur-med) var(--ease); }
  .tasks-head .chev { margin-left: auto; display: inline-flex; opacity: .6; transition: transform var(--dur-fast) var(--ease); }
  .tasks-head .chev.open { transform: rotate(90deg); }
  .tasks ul { list-style: none; margin: 0; padding: 0 12px 10px; max-height: 32vh; overflow-y: auto; }
  .tasks li { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; padding: 3px 0; }
  .tasks .tick { width: 14px; height: 14px; border-radius: 4px; border: 1.5px solid var(--border); flex: none; margin-top: 2px; display: inline-flex; align-items: center; justify-content: center; }
  .tasks li.completed .tick { background: var(--ok); border-color: var(--ok); color: #fff; }
  .tasks li.completed .ttext { color: var(--muted); text-decoration: line-through; }
  .tasks li.in_progress .tick { border-color: var(--accent); box-shadow: inset 0 0 0 3px var(--panel), inset 0 0 0 7px var(--accent); }
  .tasks li.in_progress .ttext { color: var(--text); font-weight: 600; }
  @media (max-width: 760px) { .tasks-wrap { padding: 6px 12px 0; } }

  .slash {
    max-width: 820px; margin: 0 auto 6px; background: var(--panel); border: 1px solid var(--border);
    border-radius: 12px; box-shadow: var(--shadow); padding: 4px; max-height: 300px; overflow-y: auto;
  }
  .sl { display: flex; align-items: baseline; gap: 10px; width: 100%; border: 0; background: transparent; text-align: left; padding: 7px 10px; border-radius: 8px; min-width: 0; }
  .sl.sel { background: var(--panel-2); }
  .sn { font: 13px Consolas, 'Cascadia Code', monospace; color: var(--text); flex: none; }
  .sd { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
  .ss { font-size: 10.5px; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 0 6px; flex: none; }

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
