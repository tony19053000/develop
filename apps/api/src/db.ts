import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type LaunchForgeDatabase = Database.Database;

/**
 * Opens the LaunchForge database and brings its schema up to date.
 *
 * Domain objects are stored as validated JSON in a `data` column, with the fields we
 * actually query promoted to real indexed columns. That keeps the Zod schemas in
 * `@launchforge/shared` as the single source of truth for shape while giving us real
 * transactions, atomic commits, and indexed lookups.
 *
 * Pass `:memory:` for tests.
 */
export function openDatabase(location: string): LaunchForgeDatabase {
  if (location !== ":memory:") {
    mkdirSync(path.dirname(location), { recursive: true });
  }

  const db = new Database(location);

  // WAL keeps readers from blocking the writer; FULL synchronous keeps a committed
  // transaction durable across a crash.
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.pragma("foreign_keys = ON");

  migrate(db);
  return db;
}

function migrate(db: LaunchForgeDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id             TEXT PRIMARY KEY,
      email          TEXT NOT NULL UNIQUE,
      display_name   TEXT NOT NULL,
      password_hash  TEXT NOT NULL,
      created_at     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at  TEXT NOT NULL,
      expires_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS projects (
      id          TEXT PRIMARY KEY,
      owner_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
      status      TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      data        TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);
    CREATE INDEX IF NOT EXISTS idx_projects_created ON projects(created_at DESC);

    CREATE TABLE IF NOT EXISTS approvals (
      id           TEXT PRIMARY KEY,
      project_id   TEXT NOT NULL,
      action_type  TEXT NOT NULL,
      status       TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      data         TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_project ON approvals(project_id);
    CREATE INDEX IF NOT EXISTS idx_approvals_created ON approvals(created_at DESC);

    CREATE TABLE IF NOT EXISTS audit_events (
      id          TEXT PRIMARY KEY,
      project_id  TEXT,
      type        TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      data        TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_project ON audit_events(project_id);
    CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_events(type);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events(created_at DESC);
  `);
}
