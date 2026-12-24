#!/usr/bin/env python3
"""Build a one-shot tgcloud import task from a Cloudflare D1 SQL dump.

Usage:
  python scripts/build_tgcloud_snapshot_import.py <dump.sql> <out_task.js>

The generated task embeds the dump rows and, when run via
`npx tgcloud run tasks/importD1Snapshot '{}'`, inserts them into the empty
Telegram Serverless database with bound parameters. The generated file contains
personal data: run it once and delete it.
"""

import json
import sqlite3
import sys
from pathlib import Path

SKIP_TABLES = {"d1_migrations", "sqlite_sequence"}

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


def load_dump(path: Path):
    conn = sqlite3.connect(":memory:")
    conn.executescript(path.read_text(encoding="utf-8", errors="replace"))
    tables = [
        row[0]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )
    ]
    data = {}
    for name in ORDER:
        if name not in tables or name in SKIP_TABLES:
            continue
        cursor = conn.execute(f'SELECT * FROM "{name}"')
        columns = [col[0] for col in cursor.description]
        rows = [list(row) for row in cursor.fetchall()]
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

const SEQUENCES = {sequences};

export default async function () {{
  const tableNames = Object.keys(DATA);
  const inserted = {{}};

  try {{
    for (const name of tableNames) {{
      const {{ columns, rows }} = DATA[name];
      const existing = await db.get(`SELECT COUNT(*) AS n FROM "${{name}}"`);
      if (Number(existing?.n ?? 0) !== 0) {{
        throw new Error(`Table ${{name}} is not empty, refusing to import`);
      }}
      const placeholders = columns.map((_, i) => `:p${{i + 1}}`).join(', ');
      const query = `INSERT INTO "${{name}}" (${{columns.map((c) => `"${{c}}"`).join(', ')}}) VALUES (${{placeholders}})`;
      for (const row of rows) {{
        const binds = {{}};
        columns.forEach((_, i) => {{ binds[`:p${{i + 1}}`] = row[i]; }});
        await db.run(query, binds);
      }}
      const count = await db.get(`SELECT COUNT(*) AS n FROM "${{name}}"`);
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

    console.log('IMPORT COMPLETE', JSON.stringify(inserted));
    return inserted;
  }} catch (error) {{
    console.error('IMPORT FAILED', String(error?.message || error));
    for (const name of [...tableNames].reverse()) {{
      try {{
        await db.run(`DELETE FROM "${{name}}"`);
      }} catch (cleanupError) {{
        console.error('IMPORT CLEANUP ERROR', name, String(cleanupError?.message || cleanupError));
      }}
    }}
    throw error;
  }}
}}
"""


def main():
    if len(sys.argv) != 3:
        raise SystemExit("usage: build_tgcloud_snapshot_import.py <dump.sql> <out_task.js>")
    dump_path = Path(sys.argv[1])
    out_path = Path(sys.argv[2])
    data, sequences = load_dump(dump_path)
    out_path.write_text(
        TASK_TEMPLATE.format(
            data=json.dumps(data, ensure_ascii=False),
            sequences=json.dumps(sequences, ensure_ascii=False),
        ),
        encoding="utf-8",
    )
    total_rows = sum(len(t["rows"]) for t in data.values())
    print(f"tables={len(data)} rows={total_rows} sequences={len(sequences)}")
    print(f"written: {out_path}")


if __name__ == "__main__":
    main()
