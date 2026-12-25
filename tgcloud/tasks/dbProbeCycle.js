import { requireTestWrite } from '../lib/test-guard.js';

import { db } from 'sdk';
import { sql } from 'sdk/db';

export default async function (input) {
  await requireTestWrite(input);
  const table = 'duoplan_probe_cycle_periods_20261222';
  const insertTrigger = 'duoplan_probe_cycle_insert_20261222';
  const updateTrigger = 'duoplan_probe_cycle_update_20261222';
  const marker = 'PROBE_PERIOD_OVERLAP';

  // Отслеживаем только реально созданные объекты.
  let tableCreated = false;
  let insertTriggerCreated = false;
  let updateTriggerCreated = false;

  async function runStep(query) {
    const label = String(query)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

    console.log('DB START:', label);

    try {
      const result = await db.run(query);
      console.log('DB OK:', label);
      return result;
    } catch (error) {
      console.error(
        'DB FAIL:',
        label,
        String(error?.message || error)
      );
      throw error;
    }
  }

  // Проверяем ожидаемый отказ триггера.
  async function blocked(action) {
    try {
      await action();
      return false;
    } catch (error) {
      if (
        String(error?.message || error).includes(marker)
      ) {
        console.log('EXPECTED TRIGGER REJECTION:', marker);
        return true;
      }

      throw error;
    }
  }

  try {
    // ========================================
    // 1. Создание временной таблицы
    // ========================================

    await runStep(`
      CREATE TABLE ${table} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tg_id INTEGER NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT,
        end_unknown INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (tg_id, start_date)
      )
    `);

    tableCreated = true;

    // ========================================
    // 2. INSERT TRIGGER
    // Оригинальная логика миграции 0056
    // ========================================

    await runStep(`
      CREATE TRIGGER ${insertTrigger}
      BEFORE INSERT ON ${table}
      WHEN EXISTS (
        SELECT 1 FROM ${table} old
        WHERE old.tg_id = NEW.tg_id
          AND old.start_date <> NEW.start_date
          AND old.start_date <= COALESCE(
            NEW.end_date,
            CASE WHEN NEW.end_unknown = 1 THEN (
              SELECT date(MIN(p.start_date), '-1 day')
              FROM ${table} p
              WHERE p.tg_id = NEW.tg_id
                AND p.start_date > NEW.start_date
            )
            ELSE '9999-12-31' END
          )
          AND COALESCE(
            old.end_date,
            CASE WHEN old.end_unknown = 1
              THEN date(NEW.start_date, '-1 day')
              ELSE '9999-12-31'
            END
          ) >= NEW.start_date
      )
      BEGIN
        SELECT RAISE(ABORT, '${marker}');
      END
    `);

    insertTriggerCreated = true;

    // ========================================
    // 3. UPDATE TRIGGER
    // Оригинальная логика миграции 0056
    // ========================================

    await runStep(`
      CREATE TRIGGER ${updateTrigger}
      BEFORE UPDATE OF tg_id, start_date, end_date, end_unknown
      ON ${table}
      WHEN EXISTS (
        SELECT 1 FROM ${table} old
        WHERE old.id <> NEW.id
          AND old.tg_id = NEW.tg_id
          AND old.start_date <= COALESCE(
            NEW.end_date,
            CASE WHEN NEW.end_unknown = 1 THEN (
              SELECT date(MIN(p.start_date), '-1 day')
              FROM ${table} p
              WHERE p.tg_id = NEW.tg_id
                AND p.start_date > NEW.start_date
            )
            ELSE '9999-12-31' END
          )
          AND COALESCE(
            old.end_date,
            CASE WHEN old.end_unknown = 1
              THEN date(NEW.start_date, '-1 day')
              ELSE '9999-12-31'
            END
          ) >= NEW.start_date
      )
      BEGIN
        SELECT RAISE(ABORT, '${marker}');
      END
    `);

    updateTriggerCreated = true;

    // ========================================
    // 4. Обычный период
    // ========================================

    await runStep(`
      INSERT INTO ${table}
        (id, tg_id, start_date, end_date,
         end_unknown, created_at, updated_at)
      VALUES
        (1, 100, '2026-01-01', '2026-01-10', 0, 1, 1)
    `);

    // ========================================
    // 5. INSERT: пересечение запрещено
    // ========================================

    console.log('TEST: insert overlap');

    const insertOverlapRejected = await blocked(() =>
      db.run(`
        INSERT INTO ${table}
          (id, tg_id, start_date, end_date,
           end_unknown, created_at, updated_at)
        VALUES
          (2, 100, '2026-01-05', '2026-01-12', 0, 1, 1)
      `)
    );

    // ========================================
    // 6. INSERT: общая граничная дата
    // ========================================

    console.log('TEST: boundary overlap');

    const boundaryRejected = await blocked(() =>
      db.run(`
        INSERT INTO ${table}
          (id, tg_id, start_date, end_date,
           end_unknown, created_at, updated_at)
        VALUES
          (3, 100, '2026-01-10', '2026-01-15', 0, 1, 1)
      `)
    );

    // ========================================
    // 7. INSERT: следующий день разрешён
    // ========================================

    await runStep(`
      INSERT INTO ${table}
        (id, tg_id, start_date, end_date,
         end_unknown, created_at, updated_at)
      VALUES
        (4, 100, '2026-01-11', '2026-01-20', 0, 1, 1)
    `);

    const adjacentPeriodAllowed = true;

    // ========================================
    // 8. INSERT: другой пользователь
    // ========================================

    await runStep(`
      INSERT INTO ${table}
        (id, tg_id, start_date, end_date,
         end_unknown, created_at, updated_at)
      VALUES
        (5, 101, '2026-01-05', '2026-01-12', 0, 1, 1)
    `);

    const differentOwnerAllowed = true;

    // ========================================
    // 9. UPDATE: пересечение запрещено
    // ========================================

    console.log('TEST: update overlap');

    const updateOverlapRejected = await blocked(() =>
      db.run(`
        UPDATE ${table}
        SET start_date = '2026-01-08',
            end_date = '2026-01-15'
        WHERE id = 4
      `)
    );

    // ========================================
    // 10. UPDATE: корректное изменение
    // ========================================

    await runStep(`
      UPDATE ${table}
      SET start_date = '2026-01-12',
          end_date = '2026-01-20'
      WHERE id = 4
    `);

    const validUpdateAllowed = true;

    // ========================================
    // 11. Открытый период без end_unknown
    // ========================================

    await runStep(`
      INSERT INTO ${table}
        (id, tg_id, start_date, end_date,
         end_unknown, created_at, updated_at)
      VALUES
        (6, 102, '2026-02-01', NULL, 0, 1, 1)
    `);

    console.log('TEST: open period');

    const openPeriodRejected = await blocked(() =>
      db.run(`
        INSERT INTO ${table}
          (id, tg_id, start_date, end_date,
           end_unknown, created_at, updated_at)
        VALUES
          (7, 102, '2026-03-01', '2026-03-05', 0, 1, 1)
      `)
    );

    // ========================================
    // 12. Период с неизвестным окончанием
    // ========================================

    await runStep(`
      INSERT INTO ${table}
        (id, tg_id, start_date, end_date,
         end_unknown, created_at, updated_at)
      VALUES
        (8, 103, '2026-04-01', NULL, 1, 1, 1)
    `);

    // Следующий цикл должен быть разрешён.

    await runStep(`
      INSERT INTO ${table}
        (id, tg_id, start_date, end_date,
         end_unknown, created_at, updated_at)
      VALUES
        (9, 103, '2026-05-01', '2026-05-05', 0, 1, 1)
    `);

    const unknownEndAllowsNext = true;

    // ========================================
    // 13. Неизвестное окончание и будущий период
    // ========================================

    await runStep(`
      INSERT INTO ${table}
        (id, tg_id, start_date, end_date,
         end_unknown, created_at, updated_at)
      VALUES
        (10, 104, '2026-06-10', '2026-06-20', 0, 1, 1)
    `);

    // Вставляем более ранний период с неизвестным
    // окончанием. Его окончание должно определиться
    // днём перед началом следующего периода.

    await runStep(`
      INSERT INTO ${table}
        (id, tg_id, start_date, end_date,
         end_unknown, created_at, updated_at)
      VALUES
        (11, 104, '2026-06-01', NULL, 1, 1, 1)
    `);

    const inferredUnknownEndAllowsEarlierPeriod = true;

    // ========================================
    // 14. Будущее пересечение запрещено
    // ========================================

    console.log('TEST: future overlap');

    const futureOverlapRejected = await blocked(() =>
      db.run(`
        INSERT INTO ${table}
          (id, tg_id, start_date, end_date,
           end_unknown, created_at, updated_at)
        VALUES
          (12, 104, '2026-06-05', '2026-06-12', 0, 1, 1)
      `)
    );

    // ========================================
    // 15. Читаем результаты
    // ========================================

    console.log('DB READ START: count');

    const count = await db.get(
      sql`SELECT COUNT(*) AS n
          FROM duoplan_probe_cycle_periods_20261222`
    );

    console.log('DB READ START: updated');

    const updated = await db.get(
      sql`SELECT start_date
          FROM duoplan_probe_cycle_periods_20261222
          WHERE id = 4`
    );

    // ========================================
    // 16. Итоговый результат
    // ========================================

    const result = {
      insertOverlapRejected,
      boundaryRejected,
      adjacentPeriodAllowed,
      differentOwnerAllowed,
      updateOverlapRejected,
      validUpdateAllowed,
      openPeriodRejected,
      unknownEndAllowsNext,
      inferredUnknownEndAllowsEarlierPeriod,
      futureOverlapRejected,
      remainingRows: Number(count?.n ?? -1),
      updatedStartDate: updated?.start_date ?? null,
    };

    console.log('CYCLE PROBE RESULT:', result);

    // ========================================
    // 17. Проверка всех условий
    // ========================================

    if (
      !insertOverlapRejected ||
      !boundaryRejected ||
      !adjacentPeriodAllowed ||
      !differentOwnerAllowed ||
      !updateOverlapRejected ||
      !validUpdateAllowed ||
      !openPeriodRejected ||
      !unknownEndAllowsNext ||
      !inferredUnknownEndAllowsEarlierPeriod ||
      !futureOverlapRejected ||
      result.remainingRows !== 8 ||
      result.updatedStartDate !== '2026-01-12'
    ) {
      throw new Error(
        'CYCLE PROBE FAILED: ' + JSON.stringify(result)
      );
    }

    console.log('CYCLE PROBE SUCCESS', result);

    return result;

  } finally {

    // ========================================
    // 18. Удаляем только созданные объекты
    // ========================================

    if (updateTriggerCreated) {
      await runStep(`
        DROP TRIGGER IF EXISTS ${updateTrigger}
      `);
    }

    if (insertTriggerCreated) {
      await runStep(`
        DROP TRIGGER IF EXISTS ${insertTrigger}
      `);
    }

    if (tableCreated) {
      await runStep(`
        DROP TABLE IF EXISTS ${table}
      `);
    }

    console.log('CYCLE PROBE CLEANUP COMPLETE');
  }
}
