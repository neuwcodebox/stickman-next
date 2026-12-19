import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openStore(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS memo (
        guild TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL,
        deleted INTEGER NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (guild, title)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memo_revision (
        guild TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL,
        deleted INTEGER NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (guild, title, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS keyword (
        guild TEXT NOT NULL, user TEXT NOT NULL, word TEXT NOT NULL, PRIMARY KEY (guild, user, word)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS profile (
        guild TEXT NOT NULL, user TEXT NOT NULL, description TEXT NOT NULL,
        level TEXT NOT NULL, xp INTEGER NOT NULL, PRIMARY KEY (guild, user)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS punishment (
        guild TEXT NOT NULL, user TEXT NOT NULL, until TEXT, state TEXT NOT NULL,
        legacy_raw TEXT, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (guild, user)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS moderation_clock (
        guild TEXT NOT NULL PRIMARY KEY, last_sunday TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS presence (
        guild TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (guild, text)
      ) STRICT;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
