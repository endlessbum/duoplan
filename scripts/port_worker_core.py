#!/usr/bin/env python3
"""Port Cloudflare worker.js into tgcloud/lib/worker.js.

Copies the Worker source verbatim and patches only the platform differences
that Telegram Serverless cannot run as-is:

  - global fetch / Response / URL / AbortSignal / setTimeout / FormData / Blob
    are absent or must come from the SDK;
  - initData is already verified by the platform (ctx.initData.user), so api()
    accepts a pre-verified request.tgUser;
  - ensureSchemaOnce() is skipped: the Serverless schema is managed by tgcloud;
  - module entrypoints are exported as named functions instead of `export default`.

Usage: python scripts/port_worker_core.py [worker.js] [tgcloud/lib/worker.js]
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
src_path = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "worker.js"
dst_path = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "tgcloud" / "lib" / "worker.js"

source = src_path.read_text(encoding="utf-8")


def replace_once(text, old, new, label):
    count = text.count(old)
    if count != 1:
        raise SystemExit(f"patch '{label}': expected 1 occurrence, found {count}")
    return text.replace(old, new, 1)


def replace_regex_once(text, pattern, new, label):
    updated, count = re.subn(pattern, new, text, count=1, flags=re.S)
    if count != 1:
        raise SystemExit(f"patch '{label}': expected 1 match, found {count}")
    return updated


# 1. SDK imports at the very top.
header = "import { api as botApi, fetch as platformFetch, InputFile } from 'sdk';\n\n"
if source.startswith("import "):
    raise SystemExit("source already has imports; update the port script")
out = header + source

# 2. Outbound HTTP goes through the SDK fetch.
out, n = re.subn(r"await fetch\(", "await platformFetch(", out)
if n != 6:
    raise SystemExit(f"patch 'fetch': expected 6 call sites, found {n}")

# 3. AbortSignal.timeout does not exist in the runtime; drop the option lines.
out, n = re.subn(r"^\s*signal: AbortSignal\.timeout\([^)]*\),?\n", "", out, flags=re.M)
if n != 6:
    raise SystemExit(f"patch 'AbortSignal': expected 6 lines, found {n}")

# 4. json() returns a plain response descriptor instead of `new Response(...)`.
out = replace_regex_once(
    out,
    r"const json = \(data, status = 200, extra = \{\}\) => new Response\(JSON\.stringify\(data\), \{\n"
    r"  status,\n"
    r"  headers: \{\n"
    r"    \"content-type\": \"application/json; charset=utf-8\",\n"
    r"    \"cache-control\": \"no-store\",\n"
    r"    \"x-content-type-options\": \"nosniff\",\n"
    r"    \.\.\.extra\n"
    r"  \}\n"
    r"\}\);",
    "const json = (data, status = 200, extra = {}) => ({\n"
    "  status,\n"
    "  headers: {\n"
    "    \"content-type\": \"application/json; charset=utf-8\",\n"
    "    \"cache-control\": \"no-store\",\n"
    "    \"x-content-type-options\": \"nosniff\",\n"
    "    ...extra\n"
    "  },\n"
    "  body: JSON.stringify(data)\n"
    "});",
    "json helper",
)

# 5. Minimal URL parser (wishUrl, actionTargetUrl).
url_helper = '''
// Минимальный разбор http(s)-адреса: глобального URL в рантайме нет, а нужны
// только protocol/pathname/origin и searchParams.get/set/toString.
function parseUrlString(raw) {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\/([^/?#]+)([^?#]*)(\\?[^#]*)?(#.*)?$/.exec(String(raw || ""));
  if (!match) return null;
  const protocol = match[1].toLowerCase() + ":";
  const host = match[2];
  const pathname = match[3] || "/";
  const hash = match[5] || "";
  const query = new Map();
  for (const pair of (match[4] || "").slice(1).split("&")) {
    if (!pair) continue;
    const index = pair.indexOf("=");
    const key = decodeURIComponent(index >= 0 ? pair.slice(0, index) : pair);
    const value = decodeURIComponent(index >= 0 ? pair.slice(index + 1) : "");
    query.set(key, value);
  }
  const searchParams = {
    get: (key) => (query.has(key) ? query.get(key) : null),
    set: (key, value) => { query.set(String(key), String(value)); },
    has: (key) => query.has(key),
    toString: () => [...query.entries()]
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join("&")
  };
  return {
    protocol,
    host,
    pathname,
    hash,
    origin: `${protocol}//${host}`,
    searchParams,
    toString: () => `${protocol}//${host}${pathname}${searchParams.toString() ? `?${searchParams.toString()}` : ""}${hash}`
  };
}

'''
out = replace_once(out, "function wishUrl(value) {", url_helper + "function wishUrl(value) {", "wishUrl anchor")
out = replace_once(
    out,
    '''  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, "Ссылка должна быть корректным адресом", "INVALID_URL");
  }''',
    '''  const parsed = parseUrlString(url);
  if (!parsed) throw new HttpError(400, "Ссылка должна быть корректным адресом", "INVALID_URL");''',
    "wishUrl parse",
)
out = replace_once(
    out,
    'const url = new URL(appUrl(env, requestUrl));',
    'const url = parseUrlString(appUrl(env, requestUrl));',
    "actionTargetUrl parse",
)

# 6. Schema is managed by tgcloud; skip Worker-time DDL.
out = replace_once(
    out,
    "async function ensureSchemaOnce(env) {\n  if (!env?.DB) return;",
    "async function ensureSchemaOnce(env) {\n  if (!env?.DB || env.__skipSchema) return;",
    "ensureSchemaOnce skip",
)

# 7. Pre-verified caller from the Serverless endpoint ctx.initData.user.
out = replace_once(
    out,
    '  const tgUser = await telegramUser(initData, env.BOT_TOKEN);',
    '  const tgUser = request.tgUser || await telegramUser(initData, env.BOT_TOKEN);',
    "api tgUser",
)

# 8. telegram(): SDK api proxy instead of direct fetch with BOT_TOKEN.
out = replace_regex_once(
    out,
    r"async function telegram\(env, method, payload, attempt = 0\) \{.*?\n\}\n\n(?=function appUrl\()",
    '''async function telegram(env, method, payload, attempt = 0) {
  try {
    return await botApi[method](payload);
  } catch (error) {
    const code = Number(error?.code || 0);
    if (code === 429 && attempt < 2) {
      return telegram(env, method, payload, attempt + 1);
    }
    // isTelegramApi — ответ самого Bot API (description от Telegram);
    // сетевые ошибки до сюда не доходят. По этому признаку
    // deliverActionNotification отличает отказ sendWidget (можно слать
    // callback-fallback) от потерянного ответа (нельзя слепо дублировать).
    if (code && error && typeof error === "object") error.isTelegramApi = true;
    throw error;
  }
}
''',
    "telegram()",
)

# 9. telegramForm(): params object with SDK InputFile instead of FormData/Blob.
out = replace_regex_once(
    out,
    r"async function telegramForm\(env, method, form, attempt = 0\) \{.*?\n\}\n\n(?=// deliverNotification:)",
    '''async function telegramForm(env, method, params, attempt = 0) {
  try {
    return await botApi[method](params);
  } catch (error) {
    const code = Number(error?.code || 0);
    if (code === 429 && attempt < 2) {
      return telegramForm(env, method, params, attempt + 1);
    }
    throw error;
  }
}
''',
    "telegramForm()",
)

out = replace_once(
    out,
    '''      const form = new FormData();
      form.append("chat_id", String(user.tg_id));
      form.append("caption", `Фло: периодов ${payload.periods.length}, записей дня ${payload.logs.length}.`);
      form.append("document", new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), "flo-export.json");
      try {
        await telegramForm(env, "sendDocument", form);''',
    '''      const form = {
        chat_id: String(user.tg_id),
        caption: `Фло: периодов ${payload.periods.length}, записей дня ${payload.logs.length}.`,
        document: new InputFile(new TextEncoder().encode(JSON.stringify(payload, null, 2)), "flo-export.json", { type: "application/json" })
      };
      try {
        await telegramForm(env, "sendDocument", form);''',
    "cycle export form",
)

out = replace_once(
    out,
    '''    const form = new FormData();
    form.append("chat_id", String(user.tg_id));
    form.append("caption", `Экспорт данных — ${summary}.`);
    form.append("document", new Blob([JSON.stringify(buildExportEnvelope(APP_VERSION, payload))], { type: "application/json" }), "Экспорт.json");
    try {
      await telegramForm(env, "sendDocument", form);''',
    '''    const form = {
      chat_id: String(user.tg_id),
      caption: `Экспорт данных — ${summary}.`,
      document: new InputFile(new TextEncoder().encode(JSON.stringify(buildExportEnvelope(APP_VERSION, payload))), "Экспорт.json", { type: "application/json" })
    };
    try {
      await telegramForm(env, "sendDocument", form);''',
    "data export form",
)

# 10. Webhook forbidden response is also a plain descriptor.
out = replace_once(
    out,
    'return new Response("Forbidden", { status: 403 });',
    'return { status: 403, headers: {}, body: "Forbidden" };',
    "webhook forbidden",
)

# --- Serverless write paths: no multi-statement transactions -----------------

# joinPair: membership/role/stats are synced by the pairs_after_join_sync trigger.
out = replace_regex_once(
    out,
    r"  const operations = \[\n    env\.DB\.prepare\(\"UPDATE pairs SET user_b=\?,name2=\?,awaiting_return=0,last_partner=0,updated_at=\? WHERE id=\? AND user_b=0\"\).*?    results = await env\.DB\.batch\(operations\);",
    '''  // На Serverless нет транзакций: членство, роль и статистика партнёра
  // обновляются триггером pairs_after_join_sync в том же UPDATE pairs.
  let results;
  try {
    results = [await env.DB.prepare("UPDATE pairs SET user_b=?,name2=?,awaiting_return=0,last_partner=0,updated_at=? WHERE id=? AND user_b=0")
      .bind(user.tg_id, user.display_name, timestamp, pair.id).run()];''',
    "joinPair trigger",
)

# completeDaily: INSERT OR IGNORE fires the XP trigger; no changes() follow-up.
out = replace_regex_once(
    out,
    r"    const batchResults = await env\.DB\.batch\(\[\n      env\.DB\.prepare\(\"INSERT OR IGNORE INTO daily_completions\(pair_id,tg_id,day,completed_at\) VALUES\(\?,\?,\?,\?\)\"\).*?    \]\);\n    // Отдельного счётчика",
    '''    // Ритуал и начисление XP атомарны на уровне триггера
    // daily_completions_xp_after_insert: вставка строки дня — единственный шаг.
    const insertedDaily = await env.DB.prepare("INSERT OR IGNORE INTO daily_completions(pair_id,tg_id,day,completed_at) VALUES(?,?,?,?)")
      .bind(pair.id, user.tg_id, daily.day, stamp).run();
    // Отдельного счётчика''',
    "completeDaily trigger",
)
out = replace_once(
    out,
    "    const captured = Number(batchResults?.[0]?.meta?.changes || 0) > 0;",
    "    const captured = Number(insertedDaily?.meta?.changes || 0) > 0;",
    "completeDaily captured",
)

# Savings deposit: savings_deposits triggers guard and increment collected.
out = replace_regex_once(
    out,
    r"      const batchResults = await env\.DB\.batch\(\[\n        env\.DB\.prepare\(\"UPDATE savings SET collected=collected\+\? WHERE id=\? AND pair_id=\? AND collected<target\"\).*?      \}\n      return true;\n    \}\n  \};",
    '''      // Триггеры savings_deposits_guard_insert / savings_deposits_after_insert
      // атомарно проверяют копилку и увеличивают collected одной вставкой.
      let deposited = false;
      try {
        const insertedDeposit = await env.DB.prepare("INSERT INTO savings_deposits(saving_id,tg_id,amount,created_at) VALUES(?,?,?,?)")
          .bind(id, user.tg_id, amount, now()).run();
        deposited = Number(insertedDeposit.meta.changes) > 0;
      } catch (error) {
        if (!String(error?.message || error).includes("SAVING_NOT_DEPOSITABLE")) throw error;
      }
      if (!deposited) {
        // Заполненная и удалённая копилка — разные ошибки: гонка с удалением
        // тоже даёт отказ, отличаем их отдельным SELECT.
        const saving = await env.DB.prepare("SELECT id FROM savings WHERE id=? AND pair_id=?")
          .bind(id, pair.id).first();
        if (saving) throw new HttpError(409, "Копилка уже заполнена — увеличьте цель, чтобы продолжить копить", "SAVING_FULL");
        throw new HttpError(404, "Копилка не найдена", "NOT_FOUND");
      }
      return true;
    }
  };''',
    "savings deposit",
)

# Trip with a new saving: explicit RETURNING id instead of last_insert_rowid().
out = replace_regex_once(
    out,
    r"    if \(savingPlan\.mode === \"new\"\) \{\n      // last_insert_rowid\(\).*?\n    \} else \{\n      await env\.DB\.prepare\(\"INSERT INTO trips",
    '''    if (savingPlan.mode === "new") {
      // Без транзакций last_insert_rowid() между операторами batch ненадёжен:
      // берём id копилки через RETURNING и при сбое поездки убираем её.
      const savingRow = await env.DB.prepare("INSERT INTO savings(pair_id,created_by,kind,title,target,collected,created_at) VALUES(?,?,?,?,?,0,?) RETURNING id")
        .bind(pair.id, user.tg_id, "shared", savingPlan.savingTitle, savingPlan.target, now()).first();
      try {
        await env.DB.prepare("INSERT INTO trips(pair_id,created_by,title,note,created_at,saving_id) VALUES(?,?,?,?,?,?)")
          .bind(pair.id, user.tg_id, title, note, now(), savingRow?.id ?? null).run();
      } catch (error) {
        if (savingRow?.id) {
          try { await env.DB.prepare("DELETE FROM savings WHERE id=?").bind(savingRow.id).run(); } catch {}
        }
        throw error;
      }
    } else {
      await env.DB.prepare("INSERT INTO trips''',
    "trip new saving",
)

# Goal creation: explicit RETURNING id instead of last_insert_rowid().
out = replace_regex_once(
    out,
    r"    await env\.DB\.batch\(\[\n      env\.DB\.prepare\(\"INSERT INTO goals\(pair_id,created_by,title,is_private,created_at\) VALUES\(\?,\?,\?,\?,\?\)\"\).*?json_each\(\?\) AS je WHERE je\.value<>\x27\x27\"\)\n        \.bind\(pair\.id, user\.tg_id, now\(\), JSON\.stringify\(items\)\)\n    \]\);",
    '''    const goal = await env.DB.prepare("INSERT INTO goals(pair_id,created_by,title,is_private,created_at) VALUES(?,?,?,?,?) RETURNING id")
      .bind(pair.id, user.tg_id, title, body.is_private === true ? 1 : 0, now()).first();
    try {
      await env.DB.prepare("INSERT INTO goal_items(goal_id,pair_id,created_by,title,created_at) SELECT ?, ?, ?, je.value, ? FROM json_each(?) AS je WHERE je.value<>''")
        .bind(goal.id, pair.id, user.tg_id, now(), JSON.stringify(items)).run();
    } catch (error) {
      // Компенсация: цель без пунктов не должна остаться в базе.
      try { await env.DB.prepare("DELETE FROM goals WHERE id=?").bind(goal.id).run(); } catch {}
      throw error;
    }''',
    "goal create",
)

# Movie group create: non-atomic batch may leave a partial group on UNIQUE race.
out = replace_once(
    out,
    '''    } catch (error) {
      // Гонка: партнёр успел включить фильм в свою группу — UNIQUE(movie_id).
      if (String(error?.message || "").includes("UNIQUE constraint failed")) {''',
    '''    } catch (error) {
      // Без транзакций частично созданная группа не должна остаться.
      try {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM movie_group_items WHERE group_id=? AND pair_id=?").bind(groupId, pair.id),
          env.DB.prepare("DELETE FROM movie_groups WHERE id=? AND pair_id=?").bind(groupId, pair.id)
        ]);
      } catch {}
      // Гонка: партнёр успел включить фильм в свою группу — UNIQUE(movie_id).
      if (String(error?.message || "").includes("UNIQUE constraint failed")) {''',
    "movie group create cleanup",
)

# --- Manual follow-up patches (no multi-statement transactions) ---------------

# createPair: RETURNING id instead of an atomic 3-statement batch.
out = replace_once(
    out,
    '''      await env.DB.batch([
        env.DB.prepare(`INSERT INTO pairs(code,name1,user_a,started_at,timezone,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?)`).bind(code, user.display_name, user.tg_id, localDay(timezone), timezone, timestamp, timestamp),
        env.DB.prepare(`INSERT INTO pair_members(tg_id,pair_id,role,joined_at)
          SELECT ?,id,'a',? FROM pairs WHERE code=?`).bind(user.tg_id, timestamp, code),
        // Новая пара — чистая совместная история: личные XP/серии обнуляем
        // атомарно вместе с созданием (member_stats старой пары уже снят
        // при выходе и ждёт возможного возвращения).
        env.DB.prepare(`UPDATE users SET pair_id=(SELECT id FROM pairs WHERE code=?),role='a',points=0,streak=0,best_streak=0,last_activity=NULL,updated_at=? WHERE tg_id=?`)
          .bind(code, timestamp, user.tg_id)
      ]);''',
    '''      // Без транзакций: пара создаётся с RETURNING id, затем членство и
      // привязка пользователя; при сбое уже созданное убирается, чтобы не
      // осталось пары-сироты.
      const createdPair = await env.DB.prepare(`INSERT INTO pairs(code,name1,user_a,started_at,timezone,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?) RETURNING id`).bind(code, user.display_name, user.tg_id, localDay(timezone), timezone, timestamp, timestamp).first();
      try {
        await env.DB.prepare(`INSERT INTO pair_members(tg_id,pair_id,role,joined_at) VALUES(?,?,'a',?)`)
          .bind(user.tg_id, createdPair.id, timestamp).run();
        // Новая пара — чистая совместная история: личные XP/серии обнуляем
        // вместе с созданием (member_stats старой пары уже снят при выходе).
        await env.DB.prepare(`UPDATE users SET pair_id=?,role='a',points=0,streak=0,best_streak=0,last_activity=NULL,updated_at=? WHERE tg_id=?`)
          .bind(createdPair.id, timestamp, user.tg_id).run();
      } catch (error) {
        try {
          await env.DB.prepare("DELETE FROM pair_members WHERE pair_id=?").bind(createdPair.id).run();
          await env.DB.prepare("DELETE FROM pairs WHERE id=?").bind(createdPair.id).run();
        } catch {}
        throw error;
      }''',
    "createPair sequential",
)

# Contacts: explicit parent/child sequencing with snapshot-based compensation.
out = replace_once(
    out,
    '''          const results = await env.DB.batch([
            env.DB.prepare("UPDATE contacts SET name=?, surname=?, comment=?, updated_at=? WHERE id=? AND pair_id=? AND owner_id=?")
              .bind(name, surname, comment, stamp, id, pair.id, user.tg_id),
            // Номера заменяются целиком: до 3 строк, порядок как в форме.
            env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=? AND EXISTS(SELECT 1 FROM contacts WHERE id=? AND pair_id=? AND owner_id=?)")
              .bind(id, id, pair.id, user.tg_id),
            ...phones.map((phone, sort) => env.DB.prepare(
              "INSERT INTO contact_phones(contact_id, phone, sort, created_at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM contacts WHERE id=? AND pair_id=? AND owner_id=?)"
            ).bind(id, phone, sort, stamp, id, pair.id, user.tg_id))
          ]);
          if (!results[0]?.meta?.changes) throw new HttpError(404, "Контакт не найден", "NOT_FOUND");''',
    '''          // Без транзакций: сначала проверяем владение, затем UPDATE полей и
          // замена номеров; при сбое возвращаем прежние поля и телефоны.
          const previous = await env.DB.prepare("SELECT name, surname, comment, updated_at FROM contacts WHERE id=? AND pair_id=? AND owner_id=?")
            .bind(id, pair.id, user.tg_id).first();
          if (!previous) throw new HttpError(404, "Контакт не найден", "NOT_FOUND");
          const previousPhones = (await env.DB.prepare("SELECT phone, sort, created_at FROM contact_phones WHERE contact_id=? ORDER BY sort ASC")
            .bind(id).all()).results || [];
          const updated = await env.DB.prepare("UPDATE contacts SET name=?, surname=?, comment=?, updated_at=? WHERE id=? AND pair_id=? AND owner_id=?")
            .bind(name, surname, comment, stamp, id, pair.id, user.tg_id).run();
          if (!Number(updated.meta.changes)) throw new HttpError(404, "Контакт не найден", "NOT_FOUND");
          try {
            await env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=?").bind(id).run();
            for (let sort = 0; sort < phones.length; sort += 1) {
              await env.DB.prepare("INSERT INTO contact_phones(contact_id, phone, sort, created_at) VALUES(?,?,?,?)")
                .bind(id, phones[sort], sort, stamp).run();
            }
          } catch (error) {
            try {
              await env.DB.prepare("UPDATE contacts SET name=?, surname=?, comment=?, updated_at=? WHERE id=? AND pair_id=? AND owner_id=?")
                .bind(previous.name, previous.surname, previous.comment, previous.updated_at, id, pair.id, user.tg_id).run();
              await env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=?").bind(id).run();
              for (const phone of previousPhones) {
                await env.DB.prepare("INSERT INTO contact_phones(contact_id, phone, sort, created_at) VALUES(?,?,?,?)")
                  .bind(id, phone.phone, phone.sort, phone.created_at).run();
              }
            } catch {}
            throw error;
          }''',
    "contacts update sequential",
)
out = replace_once(
    out,
    '''          const newId = contactNewId();
          await env.DB.batch([
            env.DB.prepare("INSERT INTO contacts(id, pair_id, owner_id, name, surname, comment, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)")
              .bind(newId, pair.id, user.tg_id, name, surname, comment, stamp, stamp),
            ...phones.map((phone, sort) => env.DB.prepare("INSERT INTO contact_phones(contact_id, phone, sort, created_at) VALUES(?,?,?,?)")
              .bind(newId, phone, sort, stamp))
          ]);''',
    '''          const newId = contactNewId();
          await env.DB.prepare("INSERT INTO contacts(id, pair_id, owner_id, name, surname, comment, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)")
            .bind(newId, pair.id, user.tg_id, name, surname, comment, stamp, stamp).run();
          try {
            for (let sort = 0; sort < phones.length; sort += 1) {
              await env.DB.prepare("INSERT INTO contact_phones(contact_id, phone, sort, created_at) VALUES(?,?,?,?)")
                .bind(newId, phones[sort], sort, stamp).run();
            }
          } catch (error) {
            try {
              await env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=?").bind(newId).run();
              await env.DB.prepare("DELETE FROM contacts WHERE id=? AND pair_id=? AND owner_id=?").bind(newId, pair.id, user.tg_id).run();
            } catch {}
            throw error;
          }''',
    "contacts create sequential",
)
out = replace_once(
    out,
    '''      const results = await contactWriteRetry(() => env.DB.batch([
        env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=? AND EXISTS(SELECT 1 FROM contacts WHERE id=? AND pair_id=? AND owner_id=?)")
          .bind(id, id, pair.id, user.tg_id),
        env.DB.prepare("DELETE FROM contacts WHERE id=? AND pair_id=? AND owner_id=?")
          .bind(id, pair.id, user.tg_id)
      ]));
      if (!results[1]?.meta?.changes) throw new HttpError(404, "Контакт не найден", "NOT_FOUND");''',
    '''      const removedContact = await contactWriteRetry(async () => {
        const removed = await env.DB.prepare("DELETE FROM contacts WHERE id=? AND pair_id=? AND owner_id=?")
          .bind(id, pair.id, user.tg_id).run();
        if (!Number(removed.meta.changes)) return false;
        await env.DB.prepare("DELETE FROM contact_phones WHERE contact_id=?").bind(id).run();
        return true;
      });
      if (!removedContact) throw new HttpError(404, "Контакт не найден", "NOT_FOUND");''',
    "contacts delete sequential",
)

# Health / Flo med delete: delete the parent first, then its log rows.
out = replace_once(
    out,
    '''      await env.DB.batch([
        env.DB.prepare("DELETE FROM health_med_logs WHERE med_id=? AND tg_id=?").bind(id, user.tg_id),
        env.DB.prepare("DELETE FROM health_meds WHERE id=? AND tg_id=?").bind(id, user.tg_id)
      ]);''',
    '''      const removedMed = await env.DB.prepare("DELETE FROM health_meds WHERE id=? AND tg_id=?").bind(id, user.tg_id).run();
      if (Number(removedMed.meta.changes)) {
        await env.DB.prepare("DELETE FROM health_med_logs WHERE med_id=? AND tg_id=?").bind(id, user.tg_id).run();
      }''',
    "health med delete sequential",
)
out = replace_once(
    out,
    '''      await env.DB.batch([
        env.DB.prepare("DELETE FROM cycle_med_logs WHERE med_id=? AND tg_id=?").bind(id, user.tg_id),
        env.DB.prepare("DELETE FROM cycle_meds WHERE id=? AND tg_id=?").bind(id, user.tg_id)
      ]);''',
    '''      const removedMed = await env.DB.prepare("DELETE FROM cycle_meds WHERE id=? AND tg_id=?").bind(id, user.tg_id).run();
      if (Number(removedMed.meta.changes)) {
        await env.DB.prepare("DELETE FROM cycle_med_logs WHERE med_id=? AND tg_id=?").bind(id, user.tg_id).run();
      }''',
    "cycle med delete sequential",
)

# Import: savings deposits fire the AFTER INSERT trigger, so the balance must
# be restored explicitly after the deposits instead of being pre-filled.
out = replace_once(
    out,
    '''        addStatement("INSERT INTO savings(id,pair_id,created_by,kind,title,target,collected,created_at) VALUES(?,?,?,?,?,?,?,?)",
          [savingId, pair.id, user.tg_id, item.savingKind, item.title, item.target, item.collected, item.created_at],
          { section: item.section, counted: true });
        if (item.key) savingIds.set(item.key, savingId);
        savingKinds.set(savingId, item.savingKind);
        for (const deposit of item.deposits) {
          addStatement("INSERT INTO savings_deposits(saving_id,tg_id,amount,created_at) VALUES(?,?,?,?)",
            [savingId, depositAuthor(deposit.tgId), deposit.amount, deposit.created_at]);
        }
        continue;''',
    '''        // collected стартует с нуля: каждый взнос увеличивает его триггером
        // savings_deposits_after_insert, а итог из файла ставится отдельным
        // UPDATE после взносов (иначе сумма удвоилась бы).
        addStatement("INSERT INTO savings(id,pair_id,created_by,kind,title,target,collected,created_at) VALUES(?,?,?,?,?,?,?,?)",
          [savingId, pair.id, user.tg_id, item.savingKind, item.title, item.target, 0, item.created_at],
          { section: item.section, counted: true });
        if (item.key) savingIds.set(item.key, savingId);
        savingKinds.set(savingId, item.savingKind);
        for (const deposit of item.deposits) {
          addStatement("INSERT INTO savings_deposits(saving_id,tg_id,amount,created_at) VALUES(?,?,?,?)",
            [savingId, depositAuthor(deposit.tgId), deposit.amount, deposit.created_at]);
        }
        addStatement("UPDATE savings SET collected=? WHERE id=?", [item.collected, savingId]);
        continue;''',
    "import savings balance",
)

# Flo onboarding: insert periods first, mark profile onboarded last.
out = replace_once(
    out,
    '''      const results = await env.DB.batch(statements);
      const imported = results.slice(2).reduce((n, r) => n + (r.meta?.changes || 0), 0);''',
    '''      // Без транзакций порядок обратный: сначала периоды (ON CONFLICT ничего
      // не ломает при повторе), и только в конце профиль помечается
      // onboarded=1 — сбой импорта не оставит «пройденный» мастер с дырами.
      const profileStatement = statements[0];
      const periodResults = [];
      for (const statement of statements.slice(1)) {
        try {
          periodResults.push(await statement.run());
        } catch (error) {
          if (String(error?.message || "").includes("PERIOD_OVERLAP")) throw new HttpError(409, "Месячные пересекаются с уже отмеченными", "PERIOD_OVERLAP");
          throw error;
        }
      }
      await profileStatement.run();
      const imported = periodResults.filter((r) => Number(r.meta?.changes) > 0).length;''',
    "cycle onboard sequential",
)

# 11. Drop the Worker default export; expose named functions for handlers/tasks.
marker = "\nexport default {\n"
if marker not in out:
    raise SystemExit("patch 'default export': marker not found")
out = out.split(marker, 1)[0] + """
export {
  api,
  HttpError,
  webhook,
  state,
  sendDigests,
  sendCycleReminders,
  sendHealthReminders,
  telegram,
  deliverNotification,
  buildExportEnvelope,
  processPairNotifications
};
"""

# Sanity checks: no Worker-only globals left outside comments/strings.
for forbidden in ["new Response", "new URL(", "AbortSignal", "FormData", "Blob(", "setTimeout", "await fetch("]:
    hits = [i + 1 for i, line in enumerate(out.splitlines()) if forbidden in line and not line.lstrip().startswith("//")]
    if hits:
        raise SystemExit(f"forbidden runtime API still present: {forbidden} at lines {hits[:10]}")

dst_path.parent.mkdir(parents=True, exist_ok=True)
dst_path.write_text(out, encoding="utf-8")
print(f"ported {src_path} -> {dst_path} ({len(out.splitlines())} lines)")
