// The subset of the D1 API this service uses. Cloudflare D1 implements it natively;
// sqlite.ts implements it on node:sqlite, so Docker, tests and production share all SQL.
export interface Stmt {
  bind(...values: unknown[]): Stmt;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface Db {
  prepare(sql: string): Stmt;
  /** Runs all statements in one transaction. */
  batch(statements: Stmt[]): Promise<{ results: any[] }[]>;
}
