import { requireTestWrite } from '../lib/test-guard.js';

import { db } from 'sdk';
import { sql } from 'sdk/db';

export default async function (input) {
  await requireTestWrite(input);
  const table = 'duoplan_probe_transactions_20261222';

  let tableCreated = false;
  let rollbackTransactionOpen = false;
  let commitTransactionOpen = false;

  async function runStep(query) {
    const label = String(query).replace(/\s+/g, ' ').trim();

    console.log('DB START:', label);

    try {
      const result = await db.run(query);
      console.log('DB OK:', label);
      return result;
    } catch (error) {
      console.error('DB FAIL:', label, String(error?.message || error));
      throw error;
    }
  }

  async function countRows() {
    const result = await db.get(
      sql`SELECT COUNT(*) AS n
          FROM duoplan_probe_transactions_20261222`
    );
    return Number(result?.n ?? -1);
  }

  try {
    await runStep(`
      CREATE TABLE IF NOT EXISTS ${table} (
        id INTEGER PRIMARY KEY,
        label TEXT NOT NULL
      )
    `);

    tableCreated = true;

    await runStep(`DELETE FROM ${table}`);

    // Исходная запись вне транзакции.
    await runStep(`
      INSERT INTO ${table} (id, label)
      VALUES (1, 'baseline')
    `);

    // ==================================
    // TEST 1: BEGIN + INSERT + ROLLBACK
    // ==================================

    let rollbackBeginAccepted = false;
    let rollbackInsertAccepted = false;
    let rollbackCommandAccepted = false;

    try {
      await runStep('BEGIN');
      rollbackTransactionOpen = true;
      rollbackBeginAccepted = true;

      await runStep(`
        INSERT INTO ${table} (id, label)
        VALUES (2, 'rollback_test')
      `);

      rollbackInsertAccepted = true;

      await runStep('ROLLBACK');
      rollbackTransactionOpen = false;
      rollbackCommandAccepted = true;

    } catch (error) {
      console.error('ROLLBACK TEST ERROR:', error?.message || error);

      if (rollbackTransactionOpen) {
        try {
          await runStep('ROLLBACK');
          rollbackTransactionOpen = false;
        } catch (rollbackError) {
          console.error('ROLLBACK CLEANUP ERROR:', rollbackError?.message || rollbackError);
        }
      }
    }

    const rowsAfterRollback = await countRows();

    const rollbackConfirmed =
      rollbackBeginAccepted &&
      rollbackInsertAccepted &&
      rollbackCommandAccepted &&
      rowsAfterRollback === 1;

    // ==================================
    // TEST 2: BEGIN + INSERT + COMMIT
    // Запускаем только после успешного
    // подтверждения ROLLBACK.
    // ==================================

    let commitBeginAccepted = false;
    let commitInsertAccepted = false;
    let commitCommandAccepted = false;

    if (rollbackConfirmed) {
      try {
        await runStep('BEGIN');
        commitTransactionOpen = true;
        commitBeginAccepted = true;

        await runStep(`
          INSERT INTO ${table} (id, label)
          VALUES (3, 'commit_test')
        `);

        commitInsertAccepted = true;

        await runStep('COMMIT');
        commitTransactionOpen = false;
        commitCommandAccepted = true;

      } catch (error) {
        console.error('COMMIT TEST ERROR:', error?.message || error);

        if (commitTransactionOpen) {
          try {
            await runStep('ROLLBACK');
            commitTransactionOpen = false;
          } catch (rollbackError) {
            console.error('COMMIT CLEANUP ERROR:', rollbackError?.message || rollbackError);
          }
        }
      }
    }

    const finalRows = await countRows();

    const commitConfirmed =
      commitBeginAccepted &&
      commitInsertAccepted &&
      commitCommandAccepted &&
      finalRows === 2;

    const result = {
      rollbackBeginAccepted,
      rollbackInsertAccepted,
      rollbackCommandAccepted,
      rowsAfterRollback,
      rollbackConfirmed,

      commitBeginAccepted,
      commitInsertAccepted,
      commitCommandAccepted,
      finalRows,
      commitConfirmed,
    };

    console.log('TRANSACTION PROBE RESULT:', result);

    if (rollbackConfirmed && commitConfirmed) {
      console.log('TRANSACTION PROBE SUCCESS', result);
    } else {
      console.log('TRANSACTION PROBE INCOMPLETE', result);
    }

    return result;

  } finally {
    // Не оставляем незавершённую транзакцию,
    // если SDK позволил её начать.

    if (commitTransactionOpen) {
      try {
        await runStep('ROLLBACK');
      } catch (error) {
        console.error('FINAL COMMIT ROLLBACK ERROR:', error?.message || error);
      }
    }

    if (rollbackTransactionOpen) {
      try {
        await runStep('ROLLBACK');
      } catch (error) {
        console.error('FINAL ROLLBACK ERROR:', error?.message || error);
      }
    }

    if (tableCreated) {
      await runStep(`DROP TABLE IF EXISTS ${table}`);
    }

    console.log('TRANSACTION PROBE CLEANUP COMPLETE');
  }
}
