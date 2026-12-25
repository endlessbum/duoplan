// SQLite-compatible facade over Telegram Serverless `sdk/db`.
//
// worker.js calls `env.DB.prepare(...).bind(...)` with positional `?`
// placeholders and `env.DB.batch([...])`. This module keeps that call shape
// working on Serverless, while making the platform differences explicit:
//
//   * Parameters are named (`:p1`, `:p2`, ...) on Serverless, not positional.
//     `compileQuery()` rewrites `?` placeholders outside string literals,
//     quoted identifiers and comments.
//   * There are no multi-statement transactions. `batch()` runs statements one
//     by one and is NOT atomic — invariants that used to rely on batch
//     atomicity must be guarded by SQLite triggers (see lib/triggers.js) or
//     restructured into a single statement.

import { db } from 'sdk';

import { compileQuery, isWriteQuery } from './sql-compile.js';
export { compileQuery, isWriteQuery };

export class Statement {
  constructor(query, params = []) {
    this.query = String(query);
    this.params = params;
  }

  bind(...params) {
    return new Statement(this.query, params);
  }

  get write() {
    return isWriteQuery(this.query);
  }

  async #runWrite() {
    const { text, binds } = compileQuery(this.query, this.params);
    if (binds && Object.keys(binds).length) return await db.run(text, binds);
    return await db.run(text);
  }

  async #readAll() {
    const { text, binds } = compileQuery(this.query, this.params);
    if (binds && Object.keys(binds).length) return await db.all(text, binds);
    return await db.all(text);
  }

  async #readOne() {
    const { text, binds } = compileQuery(this.query, this.params);
    if (binds && Object.keys(binds).length) return await db.get(text, binds);
    return await db.get(text);
  }

  async first(column) {
    let row;
    if (this.write) {
      const result = await this.#runWrite();
      row = result?.rows?.[0] ?? null;
    } else {
      row = await this.#readOne();
    }
    if (!row) return null;
    if (column !== undefined) return row[column];
    return row;
  }

  async all() {
    if (this.write) {
      const result = await this.#runWrite();
      return { results: result?.rows || [], success: true, meta: { changes: Number(result?.rowsAffected ?? 0) } };
    }
    const rows = await this.#readAll();
    return { results: rows || [], success: true, meta: {} };
  }

  async raw() {
    const rows = this.write
      ? (await this.#runWrite())?.rows || []
      : await this.#readAll();
    return (rows || []).map((row) => Object.values(row));
  }

  async run() {
    const result = await this.#runWrite();
    return {
      success: true,
      results: result?.rows || [],
      meta: {
        changes: Number(result?.rowsAffected ?? 0),
        last_row_id: Number(result?.lastInsertRowid ?? 0),
      },
    };
  }
}

export function prepare(query) {
  return new Statement(query);
}

// NOT atomic: Serverless SQLite has no multi-statement transactions. Kept as a
// compatibility helper while each batch() call site is audited; every
// place that relied on atomicity must be replaced with a trigger-backed single
// statement or a guarded sequence.
export async function batch(statements) {
  const results = [];
  for (const rawStatement of statements) {
    const statement = rawStatement instanceof Statement
      ? rawStatement
      : new Statement(rawStatement.query, rawStatement.params || []);
    if (statement.write) {
      results.push(await statement.run());
    } else {
      results.push(await statement.all());
    }
  }
  return results;
}

export const D1 = { prepare, batch };
