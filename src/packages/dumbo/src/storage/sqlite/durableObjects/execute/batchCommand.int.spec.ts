import assert from 'assert';
import type { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { BatchCommandNoChangesError, SQL } from '../../../../core';
import type { DurableObjectsSqlStorageLike } from '../connections';
import { durableObjectsPool } from '../pool';
import { miniflareWithDurableObjectSql } from '../testing';

describe('Durable Objects batchCommand with assertChanges', () => {
  let mf: Miniflare;
  let sql: DurableObjectsSqlStorageLike;
  let pool: ReturnType<typeof durableObjectsPool>;

  beforeEach(async () => {
    ({ mf, sql } = await miniflareWithDurableObjectSql());
    pool = durableObjectsPool({ sql });

    await pool.execute.command(
      SQL`CREATE TABLE test_items (id INTEGER PRIMARY KEY, value TEXT)`,
    );
    await pool.execute.command(
      SQL`INSERT INTO test_items (id, value) VALUES (1, 'original')`,
    );
  });

  afterEach(async () => {
    await pool.close();
    await mf.dispose();
  });

  it('reports the conflict with a dedicated error type distinct from a generic database failure', async () => {
    await assert.rejects(
      () =>
        pool.execute.batchCommand(
          [SQL`UPDATE test_items SET value = 'updated' WHERE id = 999`],
          { assertChanges: true },
        ),
      (error) => {
        assert.ok(error instanceof BatchCommandNoChangesError);
        assert.strictEqual(error.errorType, 'BatchCommandNoChangesError');
        assert.strictEqual(error.errorCode, 409);
        assert.strictEqual(error.statementIndex, 0);
        return true;
      },
    );
  });
});
