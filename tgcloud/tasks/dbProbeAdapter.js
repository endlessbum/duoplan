import { requireTestWrite } from '../lib/test-guard.js';
import { db } from 'sdk';
import { prepare, batch, compileQuery } from '../lib/db.js';

export default async function (input) {
  await requireTestWrite(input);
  const t = 'duoplan_probe_adapter_20261224_v2';
  const out = {};
  const compiled = compileQuery(
    `SELECT ? AS a, 'what?' AS lit, ? AS b -- trailing ?\n/* ? */ AND v > ?`,
    [1, 2, 3]
  );
  out.compiled = { text: compiled.text, binds: compiled.binds };
  let created = false;
  try {
    await db.run(`CREATE TABLE ${t} (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, v INTEGER)`);
    created = true;

    const ins = await prepare(`INSERT INTO ${t} (name, v) VALUES (?, ?)`).bind('alpha', 10).run();
    out.insert = ins;

    const ret = await prepare(`INSERT INTO ${t} (name, v) VALUES (?, ?) RETURNING id, name`).bind('beta', 20).first();
    out.returning = ret;

    const row = await prepare(`SELECT name, v FROM ${t} WHERE v = ?`).bind(10).first();
    out.first = row;

    const col = await prepare(`SELECT name FROM ${t} WHERE id = ?`).bind(1).first('name');
    out.firstCol = col;

    const list = await prepare(`SELECT name FROM ${t} WHERE v >= ? ORDER BY id`).bind(0).all();
    out.all = { count: list.results.length, names: list.results.map((r) => r.name), success: list.success };

    const lit = await prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE name <> 'what?' AND v >= ?`).bind(0).first();
    out.literalQuestionMark = lit;

    const upd = await prepare(`UPDATE ${t} SET v = v + ? WHERE name = ?`).bind(5, 'alpha').run();
    out.update = { changes: upd.meta.changes, lastRowId: upd.meta.last_row_id };

    const missing = await prepare(`UPDATE ${t} SET v = ? WHERE name = ?`).bind(1, 'nobody').run();
    out.updateMissing = missing.meta.changes;

    const results = await batch([
      prepare(`UPDATE ${t} SET v = v + ? WHERE name = ?`).bind(1, 'beta'),
      prepare(`SELECT v FROM ${t} WHERE name = ?`).bind('beta'),
      prepare(`DELETE FROM ${t} WHERE name = ?`).bind('alpha'),
    ]);
    out.batch = results.map((r) => ({ changes: r.meta?.changes ?? null, rows: r.results?.length ?? null, first: r.results?.[0] ?? null }));

    const after = await prepare(`SELECT COUNT(*) AS n FROM ${t}`).first();
    out.remaining = Number(after?.n ?? -1);
  } finally {
    if (created) { try { await db.run(`DROP TABLE ${t}`); } catch (e) { out.dropErr = String(e?.message || e); } }
  }
  console.log('ADAPTER RESULT', JSON.stringify(out));
  const passed =
    out.compiled.binds[':p1'] === 1 && out.compiled.binds[':p2'] === 2 && out.compiled.binds[':p3'] === 3 &&
    out.insert?.meta?.changes === 1 &&
    out.returning?.name === 'beta' && out.returning?.id === 2 &&
    out.first?.name === 'alpha' && out.first?.v === 10 &&
    out.firstCol === 'alpha' &&
    out.all?.count === 2 &&
    Number(out.literalQuestionMark?.n ?? -1) === 2 &&
    out.update?.changes === 1 &&
    out.updateMissing === 0 &&
    out.batch[0]?.changes === 1 && out.batch[1]?.first?.v === 21 && out.batch[2]?.changes === 1 &&
    out.remaining === 1;
  if (!passed) throw new Error('ADAPTER PROBE FAILED: ' + JSON.stringify(out));
  console.log('ADAPTER PROBE SUCCESS');
  return out;
}
