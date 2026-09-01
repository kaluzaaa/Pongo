import assert from 'assert';
import { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { BatchCommandNoChangesError, SQL } from '../../../../core';
import { durableObjectsPool } from '../pool';
import {
  durableObjectsMiniflare,
  type DurableObjectsMiniflareEnvironment,
} from '../testing';

describe('Durable Objects batchCommand with assertChanges', () => {
  let env: DurableObjectsMiniflareEnvironment;
  let pool: ReturnType<typeof durableObjectsPool>;

  beforeEach(async () => {
    env = await durableObjectsMiniflare(Miniflare);
    pool = durableObjectsPool({ storage: env.storage });

    await pool.execute.command(
      SQL`CREATE TABLE test_items (id INTEGER PRIMARY KEY, value TEXT)`,
    );
    await pool.execute.command(
      SQL`INSERT INTO test_items (id, value) VALUES (1, 'original')`,
    );
  });

  afterEach(async () => {
    await pool.close();
    await env.dispose();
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
