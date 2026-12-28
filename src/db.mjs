import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const JSON_FIELDS = new Set(['viewports', 'stats', 'manifest', 'headers', 'cookies']);

function parseRow(row) {
  if (!row) return null;
  const out = { ...row };
  for (const f of JSON_FIELDS) {
    if (typeof out[f] === 'string') {
      try {
        out[f] = JSON.parse(out[f]);
      } catch {
        out[f] = null;
      }
    }
  }
  if (out.mode !== 'live') out.mode = 'static';
  return out;
}

export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      viewports TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'static',
      headers TEXT,
      cookies TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      stage TEXT NOT NULL DEFAULT 'queued',
      progress INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      title TEXT,
      final_url TEXT,
      stats TEXT,
      manifest TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    )
  `);
  const cols = db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name);
  for (const [name, ddl] of [
    ['mode', "TEXT NOT NULL DEFAULT 'static'"],
    ['headers', 'TEXT'],
    ['cookies', 'TEXT'],
  ]) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${ddl};`);
  }
  return db;
}

export function insertJob(db, { id, url, viewports, mode = 'static', headers = null, cookies = null }) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO jobs (id, url, viewports, mode, headers, cookies, status, stage, progress, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, ?, ?)`
  ).run(
    id,
    url,
    JSON.stringify(viewports),
    mode,
    headers ? JSON.stringify(headers) : null,
    cookies && cookies.length ? JSON.stringify(cookies) : null,
    now,
    now
  );
  return getJob(db, id);
}

export function getJob(db, id) {
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
  return parseRow(row);
}

export function listJobs(db, limit = 60) {
  const rows = db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?').all(limit);
  return rows.map(parseRow);
}

const UPDATABLE = ['status', 'stage', 'progress', 'error', 'title', 'final_url', 'stats', 'manifest', 'finished_at'];

export function updateJob(db, id, fields) {
  const keys = Object.keys(fields).filter((k) => UPDATABLE.includes(k));
  if (!keys.length) return;
  const sets = keys.map((k) => `${k} = ?`);
  sets.push('updated_at = ?');
  const values = keys.map((k) => {
    const v = fields[k];
    if (JSON_FIELDS.has(k) && v !== null && typeof v !== 'string') return JSON.stringify(v);
    return v;
  });
  values.push(Date.now(), id);
  db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
}

export function deleteJobRow(db, id) {
  db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
}

export function resetStale(db) {
  const now = Date.now();
  db.prepare(
    `UPDATE jobs SET status = 'error', stage = 'error', error = 'interrupted by server restart', finished_at = ?, updated_at = ?
     WHERE status IN ('queued', 'running')`
  ).run(now, now);
}
