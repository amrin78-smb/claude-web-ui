// Chat view state: each session's conversation as items (server/chat.js), the
// reply streaming in, and whether the page shows chat or the raw terminal.
import { writable, get } from 'svelte/store';
import { conn } from '../lib/connection';
import { activeId } from './sessions';
import { toast } from './ui';

export type PatchHunk = { oldStart: number; newStart: number; lines: string[] };
export type ChatItem = {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'command' | 'queued' | 'notice';
  ts: number;
  text?: string;
  images?: string[];
  // tool
  name?: string;
  input?: Record<string, any>;
  status?: 'running' | 'ok' | 'error';
  output?: string;
  patch?: PatchHunk[];
  taskId?: string;
  // a call that started a background task (server/chat.js backgroundOf)
  bg?: { id: string; kind: 'agent' | 'shell' | 'monitor'; label: string; state: string; summary?: string; endTs?: number };
  // notice
  level?: 'info' | 'meta' | 'recap' | 'error';
};

export type ChatState = { items: ChatItem[]; partial: string; loaded: boolean; available: boolean };

export const chats = writable<Record<string, ChatState>>({});

// Chat or terminal, for the whole app; remembered per device. A phone gets
// chat; a desktop too, since the terminal is one click away.
type ViewMode = 'chat' | 'terminal';
function initialMode(): ViewMode {
  try {
    const v = localStorage.getItem('viewMode');
    if (v === 'chat' || v === 'terminal') return v;
  } catch {}
  return 'chat';
}
export const viewMode = writable<ViewMode>(initialMode());
viewMode.subscribe((v) => { try { localStorage.setItem('viewMode', v); } catch {} });

// The terminal shown over the chat for a moment (a dialog the chat can't
// answer, a menu): cleared when the user goes back, or switches session.
export const peekTerminal = writable(false);
activeId.subscribe(() => peekTerminal.set(false));

export function toggleView() {
  if (get(peekTerminal)) { peekTerminal.set(false); return; }
  viewMode.update((v) => (v === 'chat' ? 'terminal' : 'chat'));
}

const requested = new Set<string>();

export function requestChat(id: string) {
  if (!id) return;
  requested.add(id);
  conn.send({ type: 'chat', id });
}

// After a reconnect the server may be a new process: ask again for every
// session a page has drawn.
conn.onStatus((s) => {
  if (s === 'connected') for (const id of requested) conn.send({ type: 'chat', id });
});

conn.on((m) => {
  if (m.type === 'chat') {
    chats.update((all) => {
      const cur = all[m.id] ?? { items: [], partial: '', loaded: false, available: false };
      let items: ChatItem[];
      if (m.reset) {
        items = m.items || [];
      } else {
        items = cur.items.slice();
        const index = new Map(items.map((it, i) => [it.id, i]));
        for (const it of (m.items || []) as ChatItem[]) {
          const i = index.get(it.id);
          if (i === undefined) { index.set(it.id, items.length); items.push(it); }
          else items[i] = it;
        }
        if (m.removed?.length) {
          const gone = new Set(m.removed);
          items = items.filter((it) => !gone.has(it.id));
        }
      }
      const next: ChatState = {
        items,
        partial: m.partial !== undefined ? m.partial : cur.partial,
        loaded: true,
        available: m.available !== undefined ? !!m.available : (cur.available || items.length > 0),
      };
      return { ...all, [m.id]: next };
    });
  } else if (m.type === 'chatpartial') {
    chats.update((all) => {
      const cur = all[m.id] ?? { items: [], partial: '', loaded: false, available: true };
      return { ...all, [m.id]: { ...cur, partial: m.text || '', available: true } };
    });
  } else if (m.type === 'toast') {
    toast(String(m.text || ''));
  } else if (m.type === 'closed') {
    requested.delete(m.id);
    chats.update((all) => { const { [m.id]: _, ...rest } = all; return rest; });
  }
});

// A picture or file waiting in the message box, sent with the next message.
export type Attachment = { id: string; name: string; type: string; data: string; preview?: string; size: number };

export function sendChat(id: string, text: string, attachments: Attachment[] = []) {
  conn.send({
    type: 'chatsend', id, text,
    attachments: attachments.map(({ name, type, data }) => ({ name, type, data })),
  });
}

// Files dropped or pasted anywhere on the page while the chat view is up go
// to the message box (ChatView picks them up), not straight into the prompt.
export const incomingFiles = writable<File[]>([]);

export function sendKeys(id: string, data: string) {
  conn.send({ type: 'input', id, data });
}

// ---- how tool calls read in the chat ----

const short = (s: unknown, n = 120) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};

// Kimi's tools name the file `path` where Claude's say `file_path`.
const fileArg = (i: Record<string, any>) => i.file_path ?? i.path ?? i.notebook_path;

function baseName(p: unknown): string {
  const s = String(p ?? '');
  return s.split(/[\\/]/).filter(Boolean).pop() || s;
}

// [verb, subject] for one tool call: "Ran" + the command, "Edited" + a file.
// `bgRunning`: the call returned at once but what it started (a background
// agent or command) is still going, so it reads as running.
export function toolSummary(item: ChatItem, bgRunning = false): { verb: string; subject: string; mono: boolean } {
  const i = item.input ?? {};
  const running = item.status === 'running' || bgRunning;
  const v = (done: string, doing: string) => (running ? doing : done);
  const name = item.name ?? '';
  switch (name) {
    case 'Bash': return { verb: v('Ran', 'Running'), subject: short(i.description || i.command, 140), mono: !i.description };
    case 'Read': return { verb: v('Read', 'Reading'), subject: baseName(fileArg(i)), mono: true };
    case 'Edit': case 'MultiEdit': return { verb: v('Edited', 'Editing'), subject: baseName(fileArg(i)), mono: true };
    case 'Write': return { verb: v('Wrote', 'Writing'), subject: baseName(fileArg(i)), mono: true };
    case 'FetchURL': return { verb: v('Fetched', 'Fetching'), subject: short(i.url, 100), mono: false };
    case 'ReadMediaFile': return { verb: v('Viewed', 'Viewing'), subject: baseName(fileArg(i)), mono: true };
    case 'NotebookEdit': return { verb: v('Edited', 'Editing'), subject: baseName(i.notebook_path), mono: true };
    case 'Grep': return { verb: v('Searched for', 'Searching for'), subject: short(i.pattern, 80), mono: true };
    case 'Glob': return { verb: v('Listed', 'Listing'), subject: short(i.pattern, 80), mono: true };
    case 'WebFetch': return { verb: v('Fetched', 'Fetching'), subject: short(i.url, 100), mono: false };
    case 'WebSearch': return { verb: v('Searched the web for', 'Searching the web for'), subject: short(i.query, 100), mono: false };
    case 'Task': case 'Agent': return { verb: v('Ran agent', 'Agent working'), subject: short(i.description || i.prompt, 100), mono: false };
    case 'TodoWrite': return { verb: 'Updated', subject: 'the to-do list', mono: false };
    case 'Skill': return { verb: v('Used skill', 'Using skill'), subject: short(i.skill, 60), mono: false };
    case 'ToolSearch': return { verb: v('Loaded tools', 'Loading tools'), subject: short(i.query, 60), mono: false };
    case 'AskUserQuestion': return { verb: 'Asked', subject: short(i.questions?.[0]?.question, 120), mono: false };
    case 'ExitPlanMode': return { verb: 'Presented', subject: 'a plan', mono: false };
  }
  if (name.startsWith('mcp__')) {
    const [, server, ...rest] = name.split('__');
    const tool = rest.join(' ').replace(/_/g, ' ');
    const hint = i.url || i.element || i.query || i.path || '';
    return { verb: `${server}:`, subject: tool + (hint ? ` — ${short(hint, 80)}` : ''), mono: false };
  }
  return { verb: name || 'Tool', subject: '', mono: false };
}

// Lines added / removed in an edit, for the "+12 −3" badge.
export function patchStats(p?: PatchHunk[]): { add: number; del: number } | null {
  if (!p || !p.length) return null;
  let add = 0, del = 0;
  for (const h of p) for (const l of h.lines) {
    if (l.startsWith('+')) add++;
    else if (l.startsWith('-')) del++;
  }
  return { add, del };
}

// ---- slash commands: the session's own list, from the bridge mod ----

export type SlashCommand = { name: string; description: string; source: string };
export const commands = writable<Record<string, SlashCommand[]>>({});

export function requestCommands(id: string) {
  if (id) conn.send({ type: 'commands', id });
}
conn.on((m) => {
  if (m.type === 'commands') commands.update((all) => ({ ...all, [m.id]: m.commands || [] }));
});

// Commands that open a full-screen menu or picker in the terminal: after
// sending one, the terminal is shown so it can be used.
const INTERACTIVE = new Set([
  'config', 'settings', 'model', 'resume', 'permissions', 'agents', 'mcp', 'plugin', 'plugins',
  'hooks', 'memory', 'login', 'logout', 'theme', 'status', 'help', 'doctor', 'ide', 'export',
  'rewind', 'output-style', 'statusline', 'terminal-setup', 'install-github-app', 'usage', 'context', 'cost',
]);
export function isInteractiveCommand(text: string): boolean {
  const m = /^\/([\w:.-]+)\s*$/.exec(text.trim());
  return !!m && INTERACTIVE.has(m[1]);
}

// ---- the task list Claude keeps (TaskCreate/TaskUpdate, or the older TodoWrite) ----

export type Task = { id: string; text: string; active?: string; status: 'pending' | 'in_progress' | 'completed' };
export const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TodoWrite', 'TaskList', 'TaskGet', 'TodoList']);

export function taskList(items: ChatItem[]): Task[] {
  let tasks = new Map<string, Task>();
  let n = 0;
  for (const it of items) {
    if (it.kind !== 'tool' || !it.name || !TASK_TOOLS.has(it.name)) continue;
    const i = it.input ?? {};
    if ((it.name === 'TodoWrite' || it.name === 'TodoList') && Array.isArray(i.todos)) {
      // Each call is the whole list (Kimi's TodoList names items `title`).
      tasks = new Map();
      i.todos.forEach((t: any, k: number) => tasks.set(String(k), {
        id: String(k), text: String(t.content ?? t.title ?? ''), active: t.activeForm, status: t.status ?? 'pending',
      }));
    } else if (it.name === 'TaskCreate' && it.status !== 'error') {
      const id = it.taskId ?? `new${++n}`;
      tasks.set(id, { id, text: String(i.subject ?? i.description ?? ''), active: i.activeForm, status: 'pending' });
    } else if (it.name === 'TaskUpdate' && i.taskId != null) {
      const t = tasks.get(String(i.taskId));
      if (!t) continue;
      if (i.status === 'deleted') { tasks.delete(t.id); continue; }
      tasks.set(t.id, {
        ...t,
        status: i.status === 'in_progress' || i.status === 'completed' || i.status === 'pending' ? i.status : t.status,
        text: i.subject ? String(i.subject) : t.text,
        active: i.activeForm ?? t.active,
      });
    }
  }
  return [...tasks.values()];
}

// "claude-opus-5-5" -> "Opus 5.5"; anything else as it is.
export function modelLabel(id: string | null | undefined): string {
  if (!id) return '';
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m) return id;
  return m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '');
}

// ---- checkpoints: a snapshot of the folder as each turn started ----

export type Checkpoint = { seq: number; ts: number; kind: 'turn' | 'rewind'; prompt?: string; item?: string; target?: number };
export const checkpoints = writable<Record<string, Checkpoint[]>>({});
export type RewindFile = { path: string; status: 'restore' | 'recreate' | 'delete' };
export const rewindPreview = writable<{ id: string; seq: number; files: RewindFile[]; error?: string } | null>(null);
export const rewindResult = writable<{ id: string; seq: number; ok: boolean; message?: string; restored?: number; deleted?: number; undoSeq?: number } | null>(null);

export function requestCheckpoints(id: string) {
  if (id) conn.send({ type: 'checkpoints', id });
}
export function previewRewind(id: string, seq: number) {
  rewindPreview.set(null);
  conn.send({ type: 'rewindpreview', id, seq });
}
export function rewindTo(id: string, seq: number) {
  conn.send({ type: 'rewind', id, seq });
}
conn.on((m) => {
  if (m.type === 'checkpoints') checkpoints.update((all) => ({ ...all, [m.id]: m.list || [] }));
  else if (m.type === 'checkpointschanged') requestCheckpoints(m.id);
  else if (m.type === 'rewindpreview') rewindPreview.set({ id: m.id, seq: m.seq, files: m.files || [], error: m.error });
  else if (m.type === 'rewound') rewindResult.set(m);
});

// ---- background work: subagents and backgrounded commands ----

export type BgTask = {
  id: string;
  kind: 'agent' | 'shell' | 'monitor';
  label: string;
  // running, or how it ended (completed/failed/killed/...); 'stopped' when its
  // session process went away before it reported.
  state: string;
  summary?: string;
  ts: number;
  endTs?: number;
};

const AGENT_TOOLS = new Set(['Agent', 'Task']);

// What this session's current process started in the background (and the
// subagents it runs in the foreground), newest last. Only work since the
// process started: earlier tasks died with the process that ran them.
export function backgroundTasks(items: ChatItem[], live: boolean, startedAt?: number | null): BgTask[] {
  if (!startedAt) return [];
  const since = startedAt - 5000;
  const out: BgTask[] = [];
  for (const it of items) {
    if (it.kind !== 'tool' || it.ts < since) continue;
    if (it.bg) {
      const state = it.bg.state === 'running' && !live ? 'stopped' : it.bg.state;
      out.push({ id: it.id, kind: it.bg.kind, label: it.bg.label, state, summary: it.bg.summary, ts: it.ts, endTs: it.bg.endTs });
    } else if (it.name && AGENT_TOOLS.has(it.name)) {
      // A foreground subagent: working until its result row lands.
      const i = it.input ?? {};
      const state = it.status === 'running' ? (live ? 'running' : 'stopped') : it.status === 'error' ? 'failed' : 'completed';
      out.push({ id: it.id, kind: 'agent', label: String(i.description || i.prompt || 'Subagent').split('\n')[0].slice(0, 160), state, ts: it.ts });
    }
  }
  return out;
}

// "1 subagent working · 4 finished"
export function backgroundSummary(tasks: BgTask[]): string {
  const run = tasks.filter((t) => t.state === 'running');
  const agents = run.filter((t) => t.kind === 'agent').length;
  const others = run.length - agents;
  const done = tasks.length - run.length;
  const parts: string[] = [];
  if (agents) parts.push(`${agents} subagent${agents > 1 ? 's' : ''} working`);
  if (others) parts.push(`${others} background task${others > 1 ? 's' : ''} running`);
  if (done) parts.push(`${done} finished`);
  return parts.join(' · ');
}
