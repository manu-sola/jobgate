// The shared queue. SQLite's own locking makes it safe across processes, even if one is killed mid-write.
import { mkdirSync, readFileSync } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startTimes } from './system.js';

export const home = () => process.env.JOBGATE_HOME || path.join(homedir(), '.local', 'state', 'jobgate');

export function config() {
  let saved = {};
  const file = path.join(home(), 'config.json');
  try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw new Error(`Couldn't read ${file}: ${error.message}`); }
  const slots = Number(process.env.JOBGATE_SLOTS || saved.slots || Math.max(1, Math.floor(availableParallelism() / 6)));
  if (!Number.isInteger(slots) || slots < 1) throw new Error('slots must be a whole number of at least 1.');
  if (saved.heavy !== undefined && !(Array.isArray(saved.heavy) && saved.heavy.every(x => typeof x === 'string'))) throw new Error('heavy must be a list of patterns.');
  return { slots, heavy: saved.heavy ?? [], hookWaitSeconds: Number(saved.hookWaitSeconds ?? 300), hookHoldSeconds: Number(saved.hookHoldSeconds ?? 900) };
}

export class Queue {
  constructor() {
    mkdirSync(home(), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(home(), 'queue.sqlite'));
    this.db.exec(`PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, state TEXT NOT NULL, weight INTEGER NOT NULL,
        pid INTEGER, started TEXT, session TEXT, tool TEXT, label TEXT NOT NULL, cwd TEXT NOT NULL, since INTEGER NOT NULL, expires INTEGER
      ) STRICT;`);
  }

  close() { this.db.close(); }
  all() { return this.db.prepare('SELECT * FROM jobs ORDER BY id').all(); }

  async add({ kind, weight = 1, label, cwd, session = null, tool = null }) {
    const started = (await startTimes([process.pid])).get(process.pid);
    return Number(this.db.prepare('INSERT INTO jobs (kind, state, weight, pid, started, session, tool, label, cwd, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(kind, 'waiting', weight, process.pid, started, session, tool, label, cwd, Date.now()).lastInsertRowid);
  }

  /** Drops jobs whose process is gone or whose time is up, so a crash can't block the queue. */
  async reap() {
    const jobs = this.all();
    const alive = await startTimes(jobs.flatMap(job => (job.pid ? [job.pid] : [])));
    const drop = this.db.prepare('DELETE FROM jobs WHERE id = ? AND pid IS ?'); // pid guard: a hook may have just handed over
    for (const job of jobs) {
      if ((job.expires && job.expires < Date.now()) || (job.pid && alive.get(job.pid) !== job.started)) drop.run(job.id, job.pid);
    }
  }

  /** Starts the job if it is first in line and there is room. Strictly first come, first served. */
  admit(id, { slots, pressure }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const jobs = this.all();
      const first = jobs.find(job => job.state === 'waiting');
      const active = jobs.filter(job => job.state !== 'waiting');
      const used = active.reduce((total, job) => total + job.weight, 0);
      const room = !active.length || (pressure < 2 && used + Math.min(first?.weight ?? 0, slots) <= slots);
      const ok = first?.id === id && room;
      if (ok) this.db.prepare("UPDATE jobs SET state = 'running', since = ? WHERE id = ?").run(Date.now(), id);
      this.db.exec('COMMIT');
      return ok;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  update(id, fields) {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE jobs SET ${keys.map(key => `${key} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(fields), id);
  }
  remove(id) { this.db.prepare('DELETE FROM jobs WHERE id = ?').run(id); }
  release(session, tool) {
    if (tool) this.db.prepare("DELETE FROM jobs WHERE kind = 'hook' AND session = ? AND tool = ?").run(session, tool);
    else this.db.prepare("DELETE FROM jobs WHERE kind = 'hook' AND session = ?").run(session);
  }
}
