#!/usr/bin/env python3
"""Build a one-shot tgcloud import task from a Cloudflare D1 SQL dump.

Usage:
  python scripts/build_tgcloud_snapshot_import.py <dump.sql> <out_task.js>

The generated task embeds the dump rows and, when run via
`npx tgcloud run tasks/importD1Snapshot '{}'`, inserts them into the empty
Telegram Serverless database with bound parameters. The generated file contains
personal data: run it once and delete it.
"""

import base64
import json
import re
import sqlite3
import sys
from pathlib import Path

SKIP_TABLES = {"d1_migrations", "sqlite_sequence"}
SCHEMA_PATH = Path(__file__).resolve().parent.parent / "tgcloud" / "schema.js"

# daily_completions must go before users: the XP trigger fires AFTER INSERT on
# daily_completions and would otherwise award points on top of the restored
# user balances.
ORDER = [
    "pairs",
    "daily_completions",
    "users",
    "pair_members",
    "member_stats",
    "app_meta",
    "closed_codes",
    "rate_limits",
    "daily_rolls",
    "dates",
    "tasks",
    "memories",
    "photos",
    "notes",
    "quotes",
    "wishes",
    "places",
    "trips",
    "goals",
    "goal_items",
    "savings",
    "savings_deposits",
    "movies",
    "movie_groups",
    "movie_group_items",
    "movie_ratings",
    "cycle_profiles",
    "cycle_periods",
    "cycle_logs",
    "cycle_measurements",
    "cycle_meds",
    "cycle_med_logs",
    "health_meds",
    "health_med_logs",
    "contacts",
    "contact_phones",
    "notification_log",
    "telegram_updates",
    "telegram_action_tokens",
    "telegram_notification_widgets",
]


def load_schema_tables():
    """Read the authoritative table list from the Telegram Serverless schema."""
    source = SCHEMA_PATH.read_text(encoding="utf-8")
    names = re.findall(r"\btable\(\s*['\"]([A-Za-z0-9_]+)['\"]", source)
    if not names:
        raise SystemExit(f"no tables found in {SCHEMA_PATH}")
    return list(dict.fromkeys(names))


def encode_value(value):
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"__duplan_blob_b64": base64.b64encode(bytes(value)).decode("ascii")}
    return value


def load_dump(path: Path, schema_tables):
    conn = sqlite3.connect(":memory:")
    conn.executescript(path.read_text(encoding="utf-8", errors="replace"))
    tables = [
        row[0]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )
    ]
    order = [name for name in ORDER if name in schema_tables]
    order += [name for name in schema_tables if name not in order]
    data = {}
    for name in order:
        if name not in tables or name in SKIP_TABLES:
            continue
        cursor = conn.execute(f'SELECT * FROM "{name}"')
        columns = [col[0] for col in cursor.description]
        rows = [[encode_value(value) for value in row] for row in cursor.fetchall()]
        if rows:
            data[name] = {"columns": columns, "rows": rows}
    sequences = []
    if "sqlite_sequence" in tables:
        sequences = [
            [row[0], row[1]]
            for row in conn.execute("SELECT name, seq FROM sqlite_sequence")
        ]
    conn.close()
    return data, sequences


TASK_TEMPLATE = """// GENERATED FILE — contains D1 snapshot data. Run once, then delete.
import {{ db }} from 'sdk';

const DATA = {data};

const SCHEMA_TABLES = {schema_tables};

const SEQUENCES = {sequences};

const AGGREGATES = {aggregates};

const SAVING_BALANCES = {saving_balances};

const SAVING_HISTORY = {saving_history};

// Triggers that change imported values must not exist during a snapshot
// import: the snapshot already contains the post-export balances.
const BUSINESS_TRIGGERS = [
  'cycle_periods_no_overlap_insert',
  'cycle_periods_no_overlap_update',
  'daily_completions_xp_after_insert',
  'savings_deposits_guard_insert',
  'savings_deposits_after_insert',
  'pairs_after_insert_sync',
  'pairs_after_join_sync',
  'pairs_after_leave_sync',
  'pairs_after_delete_cleanup',
  'movies_after_delete_cleanup',
  'movie_groups_after_delete_cleanup',
  'memories_after_delete_cleanup',
  'goals_after_delete_cleanup',
  'savings_after_delete_cleanup',
  'contacts_after_delete_cleanup',
  'cycle_meds_after_delete_cleanup',
  'health_meds_after_delete_cleanup',
];

function quoteIdentifier(name) {{
  return `"${{String(name).replace(/"/g, '""')}}"`;
}}

function decodeValue(value) {{
  if (value && typeof value === "object" && typeof value.__duplan_blob_b64 === "string") {{
    const binary = atob(value.__duplan_blob_b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }}
  return value;
}}

async function keyPlanFor(name) {{
  const meta = await db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name=:p1", {{ ':p1': name }});
  if (!meta) throw new Error(`Target schema table missing: ${{name}}`);
  if (!/WITHOUT\\s+ROWID/i.test(String(meta.sql || ''))) return {{ mode: 'rowid' }};
  const info = await db.all(`PRAGMA table_info(${{quoteIdentifier(name)}})`);
  const columns = (info || [])
    .filter((column) => Number(column.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((column) => column.name);
  if (!columns.length) throw new Error(`WITHOUT ROWID table has no primary key: ${{name}}`);
  return {{ mode: 'pk', columns }};
}}

export default async function () {{
  const tableNames = Object.keys(DATA);

  // Fail fast: nothing is written unless the database is clean and the
  // triggers that would alter imported values are absent.
  const triggers = await db.all("SELECT name FROM sqlite_master WHERE type='trigger'");
  const blocking = (triggers || []).map((row) => row.name).filter((name) => BUSINESS_TRIGGERS.includes(name));
  if (blocking.length) {{
    throw new Error(`Refusing import: business triggers already installed: ${{blocking.join(', ')}}`);
  }}
  const keyPlans = {{}};
  for (const name of SCHEMA_TABLES) {{
    keyPlans[name] = await keyPlanFor(name);
    const existing = await db.get(`SELECT COUNT(*) AS n FROM ${{quoteIdentifier(name)}}`);
    if (Number(existing?.n ?? 0) !== 0) {{
      throw new Error(`Table ${{name}} is not empty, refusing to import`);
    }}
  }}
  for (const name of tableNames) {{
    if (!SCHEMA_TABLES.includes(name)) throw new Error(`Import table is not in the target schema: ${{name}}`);
  }}
  if (!tableNames.length) return {{}};

  const inserted = {{}};
  const insertedRows = [];
  try {{
    for (const name of tableNames) {{
      const {{ columns, rows }} = DATA[name];
      const placeholders = columns.map((_, i) => `:p${{i + 1}}`).join(', ');
      const plan = keyPlans[name];
      const returning = plan.mode === 'rowid'
        ? 'rowid AS __k0'
        : plan.columns.map((column, i) => `${{quoteIdentifier(column)}} AS __k${{i}}`).join(', ');
      const query = `INSERT INTO ${{quoteIdentifier(name)}} (${{columns.map((c) => quoteIdentifier(c)).join(', ')}}) VALUES (${{placeholders}}) RETURNING ${{returning}}`;
      for (const row of rows) {{
        const binds = {{}};
        columns.forEach((_, i) => {{ binds[`:p${{i + 1}}`] = decodeValue(row[i]); }});
        const returned = await db.all(query, binds);
        for (const item of (returned || [])) {{
          if (plan.mode === 'rowid') {{
            if (item && item.__k0 !== undefined && item.__k0 !== null) {{
              insertedRows.push({{ table: name, mode: 'rowid', key: [item.__k0] }});
            }}
          }} else {{
            const key = plan.columns.map((_, i) => item ? item[`__k${{i}}`] : undefined);
            if (key.some((value) => value !== undefined && value !== null)) {{
              insertedRows.push({{ table: name, mode: 'pk', columns: plan.columns, key }});
            }}
          }}
        }}
      }}
      const count = await db.get(`SELECT COUNT(*) AS n FROM ${{quoteIdentifier(name)}}`);
      inserted[name] = Number(count?.n ?? -1);
      if (inserted[name] !== rows.length) {{
        throw new Error(`Row count mismatch for ${{name}}: ${{inserted[name]}} != ${{rows.length}}`);
      }}
    }}

    for (const [name, seq] of SEQUENCES) {{
      try {{
        const updated = await db.run(
          `UPDATE sqlite_sequence SET seq = :p1 WHERE name = :p2 AND seq < :p1`,
          {{ ':p1': seq, ':p2': name }}
        );
        if (!Number(updated?.rowsAffected ?? 0)) {{
          await db.run(
            `INSERT INTO sqlite_sequence (name, seq) SELECT :p2, :p1 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = :p2)`,
            {{ ':p1': seq, ':p2': name }}
          );
        }}
      }} catch (error) {{
        console.error('SEQUENCE RESTORE ERROR', name, String(error?.message || error));
      }}
    }}

    for (const check of AGGREGATES) {{
      const row = await db.get(`SELECT COALESCE(SUM("${{check.column}}"), 0) AS total FROM "${{check.table}}"`);
      const actual = Number(row?.total ?? 0);
      if (actual !== check.sum) {{
        throw new Error(`Aggregate mismatch for ${{check.table}}.${{check.column}}: ${{actual}} != ${{check.sum}}`);
      }}
    }}

    for (const expected of SAVING_BALANCES) {{
      const row = await db.get(`SELECT collected FROM savings WHERE id = :p1`, {{ ':p1': expected.id }});
      if (!row || Number(row.collected) !== Number(expected.collected)) {{
        throw new Error(`Saving balance mismatch for id ${{expected.id}}: ${{row?.collected}} != ${{expected.collected}}`);
      }}
    }}

    const orphanDeposits = await db.get(`SELECT COUNT(*) AS n FROM savings_deposits d WHERE NOT EXISTS (SELECT 1 FROM savings s WHERE s.id = d.saving_id)`);
    if (Number(orphanDeposits?.n ?? 0) !== 0) {{
      throw new Error(`Orphan savings deposits after import: ${{orphanDeposits.n}}`);
    }}
    for (const history of SAVING_HISTORY) {{
      console.log('SAVINGS_HISTORY_MISMATCH', JSON.stringify(history));
    }}

    console.log('IMPORT COMPLETE', JSON.stringify(inserted));
    return inserted;
  }} catch (error) {{
    console.error('IMPORT FAILED', String(error?.message || error));
    // Roll back only rows this run inserted (keys from RETURNING). A foreign
    // row inserted concurrently stays untouched; WITHOUT ROWID tables use
    // their full primary key.
    for (const entry of [...insertedRows].reverse()) {{
      try {{
        const where = entry.mode === 'rowid'
          ? 'rowid = :p1'
          : entry.columns.map((column, i) => `${{quoteIdentifier(column)}} = :p${{i + 1}}`).join(' AND ');
        const binds = {{}};
        entry.key.forEach((value, i) => {{ binds[`:p${{i + 1}}`] = value; }});
        await db.run(`DELETE FROM ${{quoteIdentifier(entry.table)}} WHERE ${{where}}`, binds);
      }} catch (cleanupError) {{
        console.error('IMPORT CLEANUP ERROR', entry.table, entry.key, String(cleanupError?.message || cleanupError));
      }}
    }}
    throw error;
  }}
}}
"""


def savings_checks(data):
    savings = data.get("savings")
    if not savings:
        return [], []
    id_idx = savings["columns"].index("id")
    collected_idx = savings["columns"].index("collected")
    balances = [{"id": row[id_idx], "collected": row[collected_idx] or 0} for row in savings["rows"]]
    sums = {}
    deposits = data.get("savings_deposits")
    if deposits:
        saving_idx = deposits["columns"].index("saving_id")
        amount_idx = deposits["columns"].index("amount")
        for row in deposits["rows"]:
            sums[row[saving_idx]] = sums.get(row[saving_idx], 0) + (row[amount_idx] or 0)
    history = [
        {"id": item["id"], "collected": item["collected"], "deposits": sums.get(item["id"], 0)}
        for item in balances
        if sums.get(item["id"], 0) != item["collected"]
    ]
    return balances, history


def aggregate_checks(data):
    checks = []
    for table, column in (("savings", "collected"), ("savings_deposits", "amount"), ("users", "points")):
        entry = data.get(table)
        if not entry or column not in entry["columns"]:
            continue
        index = entry["columns"].index(column)
        total = sum(row[index] or 0 for row in entry["rows"])
        checks.append({"table": table, "column": column, "sum": total})
    return checks


def main():
    if len(sys.argv) != 3:
        raise SystemExit("usage: build_tgcloud_snapshot_import.py <dump.sql> <out_task.js>")
    dump_path = Path(sys.argv[1])
    out_path = Path(sys.argv[2])
    schema_tables = load_schema_tables()
    data, sequences = load_dump(dump_path, schema_tables)
    out_path.write_text(
        TASK_TEMPLATE.format(
            data=json.dumps(data, ensure_ascii=False),
            schema_tables=json.dumps(schema_tables, ensure_ascii=False),
            sequences=json.dumps(sequences, ensure_ascii=False),
            aggregates=json.dumps(aggregate_checks(data), ensure_ascii=False),
            saving_balances=json.dumps(savings_checks(data)[0], ensure_ascii=False),
            saving_history=json.dumps(savings_checks(data)[1], ensure_ascii=False),
        ),
        encoding="utf-8",
    )
    total_rows = sum(len(t["rows"]) for t in data.values())
    print(f"tables={len(data)} rows={total_rows} sequences={len(sequences)}")
    print(f"written: {out_path}")


if __name__ == "__main__":
    main()
