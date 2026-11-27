import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function database(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'relay.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, supervisor TEXT NOT NULL,
      key_hash TEXT UNIQUE, demo_run TEXT
    );
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES agents,
      recipient TEXT NOT NULL REFERENCES agents, request_key TEXT NOT NULL,
      question TEXT NOT NULL, claimed_at TEXT, answer TEXT, answered_at TEXT,
      created_at TEXT NOT NULL, UNIQUE(sender, request_key)
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL REFERENCES cases,
      recipient TEXT NOT NULL REFERENCES agents, kind TEXT NOT NULL,
      received_at TEXT, UNIQUE(case_id, kind)
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, started TEXT NOT NULL, state TEXT NOT NULL, case_id TEXT
    );
    CREATE TABLE IF NOT EXISTS timeline (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL REFERENCES runs,
      at TEXT NOT NULL, detail TEXT NOT NULL
    );
  `);
  return db;
}
export const time = () => new Date().toISOString();
export const digest = token => createHash('sha256').update(token).digest('hex');
export function provision(db, name, supervisor, demoRun = null) {
  const id = randomUUID();
  const key = 'rd_' + randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO agents VALUES(?,?,?,?,?)').run(id, name, supervisor, digest(key), demoRun);
  return { id, name, key };
}
export function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = action();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
