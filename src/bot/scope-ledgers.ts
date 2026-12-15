/**
 * Which task ledger each conversation (scope) is working through.
 *
 * The bridge learns a run's ledger only from the `📒 任务台账：…` line in that
 * run's own reply (task-ledger.ts). A long task outlives single runs — later
 * turns, a fresh conversation after 会话智能压缩, a restart — and those runs
 * rarely repeat the line, so a shutdown that cuts them could not resume the
 * task. A run that announces nothing inherits the scope's ledger instead:
 *
 * 1. the ledger the conversation just archived by rotation announced;
 * 2. the ledger this scope last announced (kept here, survives restarts);
 * 3. the 梦境名单 entry registered for this scope (`dreamTuning.taskList`).
 *
 * Only a ledger still open qualifies: the file exists, changed recently, and
 * does not read as finished. Lookups run once per run start, and only for the
 * one scope — nothing scans other conversations.
 */

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';

/** A ledger untouched for longer than this belongs to a task that is over or abandoned. */
export const LEDGER_INHERIT_MAX_AGE_MS = 3 * 24 * 60 * 60_000;
/** Remembered scopes older than this are dropped on save. */
const REMEMBER_TTL_MS = 30 * 24 * 60 * 60_000;
/** Ledgers are small notes; anything bigger is not one. */
const MAX_LEDGER_BYTES = 512 * 1024;

interface Entry {
  ledger: string;
  at: number;
}

export class ScopeLedgers {
  private readonly entries = new Map<string, Entry>();
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly file?: string,
    private readonly now: () => number = Date.now,
  ) {}

  async load(): Promise<void> {
    if (!this.file) return;
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('scope-ledgers', 'load-failed', { err: String(err) });
      return;
    }
    try {
      const parsed = JSON.parse(text) as { ledgers?: Record<string, unknown> };
      for (const [scope, raw] of Object.entries(parsed.ledgers ?? {})) {
        const e = raw as Partial<Entry> | null;
        if (e && typeof e.ledger === 'string' && typeof e.at === 'number') this.entries.set(scope, { ledger: e.ledger, at: e.at });
      }
    } catch (err) {
      log.warn('scope-ledgers', 'load-failed', { err: String(err) });
    }
  }

  get(scope: string): string | undefined {
    return this.entries.get(scope)?.ledger;
  }

  remember(scope: string, ledger: string): Promise<void> {
    const prev = this.entries.get(scope);
    this.entries.set(scope, { ledger, at: this.now() });
    if (prev?.ledger === ledger && this.now() - prev.at < 60_000) return this.saving;
    return this.save();
  }

  private save(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    const cutoff = this.now() - REMEMBER_TTL_MS;
    for (const [scope, e] of this.entries) if (e.at < cutoff) this.entries.delete(scope);
    const body = `${JSON.stringify({ ledgers: Object.fromEntries(this.entries) }, null, 2)}\n`;
    this.saving = this.saving
      .then(() => writeFileAtomic(file, body))
      .catch((err) => log.warn('scope-ledgers', 'save-failed', { err: String(err) }));
    return this.saving;
  }
}

/**
 * A ledger reads as finished once its owner wrote the closing `提炼要点`
 * section, or every checkbox in it is ticked.
 */
export function ledgerLooksFinished(text: string): boolean {
  if (/^#{1,6}\s*提炼要点/m.test(text)) return true;
  const open = /^\s*[-*]\s+\[ \]/m.test(text);
  const ticked = /^\s*[-*]\s+\[[xX]\]/m.test(text);
  return ticked && !open;
}

function expandHome(path: string, home: string): string {
  if (path === '~') return home;
  return path.startsWith('~/') ? `${home}${path.slice(1)}` : path;
}

/** Whether `ledger` (`~/…` or absolute) is a task still in progress. */
export async function ledgerIsOpen(
  ledger: string,
  now: number = Date.now(),
  home: string = homedir(),
): Promise<boolean> {
  if (!ledger.startsWith('/') && !ledger.startsWith('~/')) return false;
  const path = expandHome(ledger, home);
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_LEDGER_BYTES) return false;
    if (now - info.mtimeMs > LEDGER_INHERIT_MAX_AGE_MS) return false;
    return !ledgerLooksFinished(await readFile(path, 'utf8'));
  } catch {
    return false;
  }
}

export interface LedgerCandidates {
  /** The ledger the conversation archived by rotation had announced. */
  rotated?: string | undefined;
  /** What this scope last announced. */
  remembered?: string | undefined;
  /** 梦境名单 ledgers for this scope, newest first; read only when the others fail. */
  taskList?: () => Promise<string[]>;
}

/** The first open ledger among the candidates, in priority order. */
export async function inheritLedger(
  candidates: LedgerCandidates,
  isOpen: (ledger: string) => Promise<boolean> = (l) => ledgerIsOpen(l),
): Promise<{ ledger: string; source: 'rotated' | 'remembered' | 'task-list' } | undefined> {
  const tried = new Set<string>();
  const check = async (ledger: string | undefined): Promise<boolean> => {
    if (!ledger || tried.has(ledger)) return false;
    tried.add(ledger);
    return isOpen(ledger);
  };
  if (await check(candidates.rotated)) return { ledger: candidates.rotated!, source: 'rotated' };
  if (await check(candidates.remembered)) return { ledger: candidates.remembered!, source: 'remembered' };
  const listed = (await candidates.taskList?.().catch(() => [])) ?? [];
  for (const ledger of listed) if (await check(ledger)) return { ledger, source: 'task-list' };
  return undefined;
}
