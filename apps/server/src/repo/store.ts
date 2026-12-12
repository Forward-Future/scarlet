import { ZodError, type ZodType, type ZodTypeDef } from "zod/v3";
import type { Db } from "../db.js";

/**
 * Generic JSON-document table: the full validated document lives in `json`,
 * plus a few denormalized columns for indexing/filtering. Every table using
 * it has at least `id TEXT PRIMARY KEY, json TEXT, created_at TEXT`.
 */
export class JsonStore<T extends { id: string }> {
  constructor(
    protected readonly db: Db,
    readonly table: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private readonly schema: ZodType<T, ZodTypeDef, any>,
    private readonly index: (doc: T) => Record<string, string | number | null>,
  ) {}

  parse(json: string): T {
    try {
      return this.schema.parse(JSON.parse(json));
    } catch (err) {
      if (err instanceof ZodError) {
        const first = err.issues[0];
        const where = first?.path.length ? ` at ${first.path.join(".")}` : "";
        const detail = first?.message ? `: ${first.message}` : "";
        throw new Error(`Saved ${this.table} record is invalid${where}${detail}`, { cause: err });
      }
      throw err;
    }
  }

  protected serialize(doc: T): string {
    return JSON.stringify(doc);
  }

  get(id: string): T | null {
    const row = this.db.prepare(`SELECT json FROM ${this.table} WHERE id = ?`).get(id) as { json: string } | undefined;
    return row ? this.parse(row.json) : null;
  }

  /** Insert or replace (by id). Returns the stored (validated) document. */
  put(doc: T): T {
    return this.write(doc).doc;
  }

  /** Insert or replace (by id), with the row's number, in one statement. */
  protected write(doc: T): { doc: T; rowid: number } {
    const parsed = this.schema.parse(doc);
    const cols = this.index(parsed);
    const names = ["id", "json", ...Object.keys(cols)];
    const values = [parsed.id, this.serialize(parsed), ...Object.values(cols)];
    const updates = names
      .filter((n) => n !== "id")
      .map((n) => `${n} = excluded.${n}`)
      .join(", ");
    const row = this.db
      .prepare(
        `INSERT INTO ${this.table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})
         ON CONFLICT(id) DO UPDATE SET ${updates} RETURNING rowid`,
      )
      .get(...values) as { rowid: number };
    return { doc: parsed, rowid: row.rowid };
  }

  remove(id: string): void {
    this.db.prepare(`DELETE FROM ${this.table} WHERE id = ?`).run(id);
  }

  select(where = "1=1", params: unknown[] = [], orderBy = "created_at ASC"): T[] {
    return this.parseRows(this.rows(where, params, orderBy));
  }

  protected rows(where: string, params: unknown[], orderBy: string) {
    return this.db
      .prepare(`SELECT json FROM ${this.table} WHERE ${where} ORDER BY ${orderBy}`)
      .all(...params) as Array<{ json: string }>;
  }

  protected parseRows(rows: { json: string }[]): T[] {
    return rows.map(row => this.parse(row.json));
  }

  count(where = "1=1", params: unknown[] = []): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${this.table} WHERE ${where}`).get(...params) as {
      n: number;
    };
    return row.n;
  }
}

/**
 * The library, chat and edit list read the same project history, even when just one request changed.
 * Remember only exact documents that came through validation unchanged. Older rows needing defaults
 * or field cleanup still go through their schema. The database supplies fresh text on every read, so
 * another engine's writes and transaction rollbacks are visible, and callers always get their own copy.
 */
export class ReviewStore<T extends { id: string }> extends JsonStore<T> {
  // Keep one bit alongside the validated text for records that also need no further work on a history read.
  private readonly validated = new Map<string, boolean>();
  private characters = 0;

  protected settled(_doc: T): boolean { return false; }

  override parse(json: string): T {
    return this.validated.has(json) ? JSON.parse(json) as T : super.parse(json);
  }

  protected override parseRows(rows: { json: string }[]): T[] {
    return this.mapRows(rows, doc => doc);
  }

  protected mapRows<R>(rows: { json: string }[], read: (doc: T) => R, reuse?: (json: string) => R): R[] {
    // A save can hold hundreds of edits. Give changes most of the 12 MiB text budget
    // (two bytes per character). Finish a long scan without evicting its beginning.
    const budget = (this.table === "changes" ? 4 : 1) * 1024 * 1024;
    const limit = 2048;
    let remaining = budget;
    const next = new Map<string, boolean>();
    const docs = rows.map(({ json }) => {
      const settled = this.validated.get(json);
      const fits = next.size < limit && json.length <= Math.min(remaining, 512 * 1024);
      if (settled !== undefined) {
        if (fits) {
          next.set(json, settled);
          remaining -= json.length;
        }
        return settled && reuse ? reuse(json) : read(JSON.parse(json) as T);
      }
      const doc = super.parse(json);
      if (fits && JSON.stringify(doc) === json) {
        next.set(json, this.settled(doc));
        remaining -= json.length;
      }
      return read(doc);
    });
    // A smaller follow-up query (such as hand-offs after the conversation) should
    // not discard the main list. Evict the oldest entries only after reading the batch.
    for (const [json, settled] of next) {
      if (!this.validated.delete(json)) this.characters += json.length;
      this.validated.set(json, settled);
    }
    for (const json of this.validated.keys()) {
      if (this.validated.size <= limit && this.characters <= budget) break;
      this.validated.delete(json);
      this.characters -= json.length;
    }
    return docs;
  }
}
