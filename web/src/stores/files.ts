import { writable, get } from 'svelte/store';
import { showDiff } from './ui';
import { showImages } from './images';

// Downloading from a session's folder (server/files.js): the way a file
// Claude made gets from this machine to a phone or another laptop.
export type FileEntry = { name: string; dir: boolean; size: number; mtime: number };
export type FileListing = { dir: string; entries: FileEntry[]; truncated: boolean };

export const showFiles = writable(false);

export function downloadUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/download?path=${encodeURIComponent(path)}`;
}

export async function listFiles(sessionId: string, dir: string): Promise<FileListing> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/files?dir=${encodeURIComponent(dir)}`, { credentials: 'same-origin' });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body as FileListing;
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

// The side panels share one slot beside the terminal.
export function toggleFiles() {
  const next = !get(showFiles);
  showFiles.set(next);
  if (next) { showDiff.set(false); showImages.set(false); }
}
showDiff.subscribe((v) => { if (v) showFiles.set(false); });
showImages.subscribe((v) => { if (v) showFiles.set(false); });

// The file a tool call wrote or edited, if it names one (Claude says
// file_path / notebook_path, Kimi says path).
const WRITERS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'StrReplaceFile', 'WriteFile']);
// Only one the server will hand out: inside the session's folder, not hidden.
export function writtenFile(name: string, input: Record<string, unknown> | undefined, cwd: string | undefined): string | null {
  if (!WRITERS.has(name) || !input || !cwd) return null;
  const p = input.file_path ?? input.notebook_path ?? input.path;
  if (typeof p !== 'string' || !p) return null;
  const norm = (x: string) => x.replace(/\\/g, '/').replace(/\/+$/, '');
  const abs = /^([a-zA-Z]:)?\//.test(norm(p));
  const root = norm(cwd);
  // Windows paths compare without case.
  const win = /^[a-zA-Z]:/.test(root);
  const fold = (x: string) => (win ? x.toLowerCase() : x);
  const rel = abs ? (fold(norm(p)).startsWith(fold(root) + '/') ? norm(p).slice(root.length + 1) : null) : norm(p);
  if (rel === null || rel.split('/').some((seg) => seg.startsWith('.'))) return null;
  return p;
}
