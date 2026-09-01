import assert from 'assert';
import { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, it } from 'vitest';
import type {
  DurableObjectsSqlRow,
  DurableObjectsStorage,
} from '../connections/durableObjectsStorage';
import { durableObjectsTransactionScope } from '../transactions/transactionScope';
import {
  durableObjectsMiniflare,
  type DurableObjectsMiniflareEnvironment,
} from './miniflare';

const scope = durableObjectsTransactionScope;

const ids = (rows: DurableObjectsSqlRow[]) => rows.map((row) => row.id);

describe('Durable Objects test harness', () => {
  let env: DurableObjectsMiniflareEnvironment;
  let storage: DurableObjectsStorage;

  const exec = (query: string, ...bindings: unknown[]) =>
    Promise.resolve(storage.sql.exec(query, ...bindings));

  beforeEach(async () => {
    env = await durableObjectsMiniflare(Miniflare);
    storage = env.storage;
  });

  afterEach(() => env.dispose());

  it('runs statements outside a transaction', async () => {
    await exec('CREATE TABLE plain (id INTEGER PRIMARY KEY, name TEXT)');
    const inserted = await exec(
      'INSERT INTO plain (id, name) VALUES (?, ?)',
      1,
      'first',
    );
    assert.strictEqual(inserted.changes, 1);

    const all = await exec('SELECT id, name FROM plain');
    assert.deepStrictEqual(all.toArray(), [{ id: 1, name: 'first' }]);

    const single = await exec('SELECT name FROM plain WHERE id = ?', 1);
    assert.deepStrictEqual(single.one(), { name: 'first' });
  });

  it('commits a transaction and returns the closure result', async () => {
    await exec('CREATE TABLE committing (id INTEGER PRIMARY KEY)');

    const result = await storage.transaction(async () => {
      const inserted = await exec('INSERT INTO committing (id) VALUES (?)', 1);
      assert.strictEqual(inserted.changes, 1);
      return 'closure result';
    });

    assert.strictEqual(result, 'closure result');
    assert.deepStrictEqual(
      ids((await exec('SELECT id FROM committing')).toArray()),
      [1],
    );
  });

  it('rolls back and rejects with the closure error', async () => {
    await exec('CREATE TABLE reverting (id INTEGER PRIMARY KEY)');
    const failure = new Error('closure failed');

    await assert.rejects(
      storage.transaction(async () => {
        await exec('INSERT INTO reverting (id) VALUES (?)', 1);
        throw failure;
      }),
      (error: unknown) => error === failure,
    );

    assert.deepStrictEqual(
      (await exec('SELECT id FROM reverting')).toArray(),
      [],
    );
  });

  it('keeps the transaction open after a failed statement', async () => {
    await exec('CREATE TABLE constrained (id INTEGER PRIMARY KEY)');
    await exec('INSERT INTO constrained (id) VALUES (?)', 1);

    await storage.transaction(async () => {
      await assert.rejects(
        exec('INSERT INTO constrained (id) VALUES (?)', 1),
        (error: Error) => error.message.includes('UNIQUE constraint failed'),
      );
      await exec('INSERT INTO constrained (id) VALUES (?)', 2);
    });

    assert.deepStrictEqual(
      ids((await exec('SELECT id FROM constrained ORDER BY id')).toArray()),
      [1, 2],
    );
  });

  it('nests a transaction started from a child scope', async () => {
    assert.ok(scope, 'the transaction scope is available under Node');
    await exec('CREATE TABLE nesting (id INTEGER PRIMARY KEY)');

    await scope.run({ parent: undefined }, () =>
      storage.transaction(async () => {
        await exec('INSERT INTO nesting (id) VALUES (?)', 1);

        await assert.rejects(
          scope.run({ parent: scope.current() }, () =>
            storage.transaction(async () => {
              await exec('INSERT INTO nesting (id) VALUES (?)', 2);
              throw new Error('inner failed');
            }),
          ),
          (error: Error) => error.message === 'inner failed',
        );

        await exec('INSERT INTO nesting (id) VALUES (?)', 3);
      }),
    );

    assert.deepStrictEqual(
      ids((await exec('SELECT id FROM nesting ORDER BY id')).toArray()),
      [1, 3],
    );
  });

  it('runs sibling transactions one after the other', async () => {
    assert.ok(scope, 'the transaction scope is available under Node');
    await exec('CREATE TABLE siblings (id INTEGER PRIMARY KEY)');

    const order: string[] = [];
    let seenByB: unknown[] = [];

    const a = scope.run({ parent: undefined }, () =>
      storage.transaction(async () => {
        order.push('a:start');
        await exec('INSERT INTO siblings (id) VALUES (?)', 1);
        await new Promise((resolve) => setTimeout(resolve, 50));
        order.push('a:end');
      }),
    );

    const b = scope.run({ parent: undefined }, () =>
      storage.transaction(async () => {
        order.push('b:start');
        seenByB = ids((await exec('SELECT id FROM siblings')).toArray());
        await exec('INSERT INTO siblings (id) VALUES (?)', 2);
        order.push('b:end');
      }),
    );

    await Promise.all([a, b]);

    assert.deepStrictEqual(order, ['a:start', 'a:end', 'b:start', 'b:end']);
    assert.deepStrictEqual(seenByB, [1]);
  });

  it('nests transactions started without a scope', async () => {
    await exec('CREATE TABLE unscoped (id INTEGER PRIMARY KEY)');

    await storage.transaction(async () => {
      await exec('INSERT INTO unscoped (id) VALUES (?)', 1);

      await assert.rejects(
        storage.transaction(async () => {
          await exec('INSERT INTO unscoped (id) VALUES (?)', 2);
          throw new Error('inner failed');
        }),
        (error: Error) => error.message === 'inner failed',
      );

      await exec('INSERT INTO unscoped (id) VALUES (?)', 3);
    });

    assert.deepStrictEqual(
      ids((await exec('SELECT id FROM unscoped ORDER BY id')).toArray()),
      [1, 3],
    );
  });

  it('keeps one session per storage inside a shared scope', async () => {
    assert.ok(scope, 'the transaction scope is available under Node');
    const other = await durableObjectsMiniflare(Miniflare);
    const otherExec = (query: string, ...bindings: unknown[]) =>
      Promise.resolve(other.storage.sql.exec(query, ...bindings));

    try {
      await exec('CREATE TABLE first_object (id INTEGER PRIMARY KEY)');
      await otherExec('CREATE TABLE second_object (id INTEGER PRIMARY KEY)');

      await scope.run({ parent: undefined }, () =>
        storage.transaction(async () => {
          await exec('INSERT INTO first_object (id) VALUES (?)', 1);

          await other.storage.transaction(async () => {
            await otherExec('INSERT INTO second_object (id) VALUES (?)', 1);
          });

          // The first object's session must survive the second object's one.
          await exec('INSERT INTO first_object (id) VALUES (?)', 2);
        }),
      );

      assert.deepStrictEqual(
        ids((await exec('SELECT id FROM first_object ORDER BY id')).toArray()),
        [1, 2],
      );
      assert.deepStrictEqual(
        ids((await otherExec('SELECT id FROM second_object')).toArray()),
        [1],
      );
    } finally {
      await other.dispose();
    }
  });
});
