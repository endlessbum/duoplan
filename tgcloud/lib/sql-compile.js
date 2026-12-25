// Pure SQL helpers shared by the SQLite facade and Node unit tests.

export const WRITE_QUERY = /^\s*(?:(?:--[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/)|\s)*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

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

  if (paramIndex !== params.length) {
    throw new Error(`SQL parameter mismatch: ${paramIndex} placeholder(s), ${params.length} value(s)`);
  }
  if (!paramIndex) return { text: out, binds: null };
  Object.defineProperty(binds, '__paramCount', { value: paramIndex, enumerable: false });
  return { text: out, binds };
}

export function isWriteQuery(query) {
  return WRITE_QUERY.test(String(query));
}
