import assert from 'assert';
import { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { SQL } from '../../../../core';
import {
  durableObjectsMiniflare,
  type DurableObjectsMiniflareEnvironment,
} from '../testing';
import {
  durableObjectsPool,
  type DurableObjectsConnectionPool,
} from './durableObjectsConnectionPool';

describe('Durable Objects connection pool', () => {
  let env: DurableObjectsMiniflareEnvironment;
  let pool: DurableObjectsConnectionPool;

  beforeEach(async () => {
    env = await durableObjectsMiniflare(Miniflare);
    pool = durableObjectsPool({ storage: env.storage });
    await pool.execute.command(
      SQL`CREATE TABLE siblings (id INTEGER PRIMARY KEY)`,
    );
  });

  afterEach(async () => {
    await pool.close();
    await env.dispose();
  });

  it('commits the first sibling transaction and rolls back only the failing one', async () => {
    const entered: string[] = [];

    let releaseFirst: () => void = () => {};
    let firstEntered: () => void = () => {};
    const firstCanFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstIsInside = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    const first = pool.withTransaction(async (transaction) => {
      entered.push('first');
      await transaction.execute.command(
        SQL`INSERT INTO siblings (id) VALUES (1)`,
      );
      firstEntered();
      await firstCanFinish;
      return 'first';
    });

    await firstIsInside;

    const second = pool.withTransaction(async (transaction) => {
      entered.push('second');
      await transaction.execute.command(
        SQL`INSERT INTO siblings (id) VALUES (2)`,
      );
      throw new Error('second failed');
    });

    // The sibling owns a separate storage.transaction() closure, so workerd
    // starts it only after the open one settled.
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepStrictEqual(entered, ['first']);

    releaseFirst();

    const [firstOutcome, secondOutcome] = await Promise.allSettled([
      first,
      second,
    ]);

    assert.deepStrictEqual(entered, ['first', 'second']);
    assert.deepStrictEqual(firstOutcome, {
      status: 'fulfilled',
      value: 'first',
    });
    assert.strictEqual(secondOutcome.status, 'rejected');
    assert.strictEqual(
      (secondOutcome.reason as Error).message,
      'second failed',
    );

    const rows = await pool.execute.query<{ id: number }>(
      SQL`SELECT id FROM siblings ORDER BY id`,
    );
    assert.deepStrictEqual(
      rows.rows.map((row) => row.id),
      [1],
    );
  });

  it('waits for an active transaction before a graceful close completes', async () => {
    let releaseTransaction: () => void = () => {};
    let transactionEntered: () => void = () => {};
    const canFinish = new Promise<void>((resolve) => {
      releaseTransaction = resolve;
    });
    const isInside = new Promise<void>((resolve) => {
      transactionEntered = resolve;
    });

    const transaction = pool.withTransaction(async (tx) => {
      transactionEntered();
      await tx.execute.command(SQL`INSERT INTO siblings (id) VALUES (1)`);
      await canFinish;
    });

    await isInside;

    let closed = false;
    const closing = pool.close().then(() => {
      closed = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.strictEqual(closed, false);

    releaseTransaction();
    await transaction;
    await closing;
    assert.strictEqual(closed, true);
  });
});
