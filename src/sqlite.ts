import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import type { Db, Stmt } from "./db.ts";

class SqliteStmt implements Stmt {
  db: DatabaseSync;
  sql: string;
  params: unknown[];
  constructor(db: DatabaseSync, sql: string, params: unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...values: unknown[]) {
    return new SqliteStmt(this.db, this.sql, values);
  }
  exec() {
    return this.db.prepare(this.sql).all(...(this.params as any[]));
  }
  async all<T>() {
    return { results: this.exec() as T[] };
  }
  async first<T>() {
    return ((this.exec()[0] as T) ?? null) as T | null;
  }
  async run() {
    this.exec();
  }
}

export function openSqlite(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir).sort()) db.exec(readFileSync(new URL(file, dir), "utf8"));
  return {
    prepare: (sql) => new SqliteStmt(db, sql),
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = statements.map((s) => ({ results: (s as SqliteStmt).exec() }));
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}
