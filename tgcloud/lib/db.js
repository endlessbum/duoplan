// D1-compatible facade over Telegram Serverless `sdk/db`.
//
// worker.js speaks to Cloudflare D1 through `env.DB.prepare(...).bind(...)`
// with positional `?` placeholders and `env.DB.batch([...])`. This module keeps
// that call shape working on Serverless so domain logic can be ported with
// minimal edits, while making the two platform differences explicit:
//
//   * Parameters are named (`:p1`, `:p2`, ...) on Serverless, not positional.
//     `compileQuery()` rewrites `?` placeholders outside string literals,
//     quoted identifiers and comments.
//   * There are no multi-statement transactions. `batch()` runs statements one
//     by one and is NOT atomic — invariants that used to rely on batch
//     atomicity must be guarded by SQLite triggers (see lib/triggers.js) or
//     restructured into a single statement.

import { db } from 'sdk';

const WRITE_QUERY = /^\s*(?:(?:--[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/)|\s)*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

// Replaces positional `?` placeholders with `:pN` named parameters and
// returns the named bind object. Quoted text, quoted identifiers and comments
// are copied verbatim so a literal `?` never consumes a parameter.
export function compileQuery(query, params = []) {
  const sqlText = String(query);
  if (!params.length) {
    if (!sqlText.includes('?')) return { text: sqlText, binds: null };
  }

  let out = '';
  let binds = {};
  let paramIndex = 0;
  let i = 0;
  const length = sqlText.length;

  while (i < length) {
    const ch = sqlText[i];

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < length) {
        const cur = sqlText[i];
        out += cur;
        i++;
        if (cur === quote) {
          if (sqlText[i] === quote) {
            out += sqlText[i];
            i++;
            continue;
          }
          break;
        }
      }
      continue;
    }

    if (ch === '[') {
      const end = sqlText.indexOf(']', i);
      const stop = end === -1 ? length : end + 1;
      out += sqlText.slice(i, stop);
      i = stop;
      continue;
    }

    if (ch === '-' && sqlText[i + 1] === '-') {
      const end = sqlText.indexOf('\n', i);
      const stop = end === -1 ? length : end + 1;
      out += sqlText.slice(i, stop);
      i = stop;
      continue;
    }

    if (ch === '/' && sqlText[i + 1] === '*') {
      const end = sqlText.indexOf('*/', i + 2);
      const stop = end === -1 ? length : end + 2;
      out += sqlText.slice(i, stop);
      i = stop;
      continue;
    }

    if (ch === '?') {
      // `?NNN` is an explicit positional parameter; only bare `?` is rewritten.
      if (/[0-9]/.test(sqlText[i + 1] || '')) {
        out += ch;
        i++;
        continue;
      }
      paramIndex += 1;
      const name = `:p${paramIndex}`;
      binds[name] = params[paramIndex - 1];
      out += name;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  Object.defineProperty(binds, '__paramCount', { value: paramIndex, enumerable: false });
  return { text: out, binds };
}

function isWriteQuery(query) {
  return WRITE_QUERY.test(String(query));
}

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
// drop-in for reading D1 code while each batch() call site is audited; every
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
