import assert from 'assert';
import type { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { durableObjectsPool } from '..';
import { SQL } from '../../../../core';
import type { DurableObjectsSqlStorageLike } from '../connections';
import { miniflareWithDurableObjectSql } from '../testing';

describe('Durable Objects Transactions', () => {
  let mf: Miniflare;
  let sql: DurableObjectsSqlStorageLike;

  beforeEach(async () => {
    ({ mf, sql } = await miniflareWithDurableObjectSql());
  });

  afterEach(async () => {
    await mf.dispose();
  });

  describe(`transactions with database`, () => {
    it('throws DurableObjectsTransactionNotSupportedError when mode is not specified', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: { allowNestedTransactions: true },
      });
      const connection = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        await assert.rejects(
          () =>
            connection.withTransaction(async () => {
              await connection.execute.query(
                SQL`INSERT INTO test_table (id, value) VALUES (1, "test")`,
              );
            }),
          {
            name: 'DurableObjectsTransactionNotSupportedError',
          },
        );
      } finally {
        await connection.close();
        await pool.close();
      }
    });

    it('throws DurableObjectsTransactionNotSupportedError when mode is strict', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: true,
          mode: 'strict',
        },
      });
      const connection = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        await assert.rejects(
          () =>
            connection.withTransaction(
              async () => {
                await connection.execute.query(
                  SQL`INSERT INTO test_table (id, value) VALUES (1, "test")`,
                );
              },
              { mode: 'strict' },
            ),
          {
            name: 'DurableObjectsTransactionNotSupportedError',
          },
        );
      } finally {
        await connection.close();
        await pool.close();
      }
    });

    it('allows transaction when mode is non_atomic', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: true,
          mode: 'non_atomic',
        },
      });
      const connection = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        const result = await connection.withTransaction<number>(
          async () => {
            const result = await connection.execute.query(
              SQL`INSERT INTO test_table (id, value) VALUES (1, "test") RETURNING id`,
            );
            return (result.rows[0]?.id as number) ?? null;
          },
          { mode: 'non_atomic' },
        );

        assert.strictEqual(result, 1);
      } finally {
        await connection.close();
        await pool.close();
      }
    });

    it('commits a nested transaction with pool', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: true,
          mode: 'non_atomic',
        },
      });
      const connection = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        const result = await connection.withTransaction<number>(
          async () => {
            await connection.execute.query(
              SQL`INSERT INTO test_table (id, value) VALUES (2, "test") RETURNING id`,
            );

            const result = await connection.withTransaction<number>(
              async () => {
                const result = await connection.execute.query(
                  SQL`INSERT INTO test_table (id, value) VALUES (1, "test") RETURNING id`,
                );
                return (result.rows[0]?.id as number) ?? null;
              },
            );

            return result;
          },
          { mode: 'non_atomic' },
        );

        assert.strictEqual(result, 1);

        const rows = await connection.execute.query(
          SQL`SELECT COUNT(*) as count FROM test_table`,
        );

        assert.strictEqual(rows.rows[0]?.count, 2);
      } finally {
        await connection.close();
        await pool.close();
      }
    });
    it('should fail with an error if transaction nested is false', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: false,
          mode: 'non_atomic',
        },
      });
      const connection = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        await connection.withTransaction<number>(
          async () => {
            await connection.execute.query(
              SQL`INSERT INTO test_table (id, value) VALUES (2, "test") RETURNING id`,
            );

            const result = await connection.withTransaction<number>(
              async () => {
                const result = await connection.execute.query(
                  SQL`INSERT INTO test_table (id, value) VALUES (1, "test") RETURNING id`,
                );
                return (result.rows[0]?.id as number) ?? null;
              },
            );

            return result;
          },
          { mode: 'non_atomic' },
        );
      } catch (error) {
        assert.strictEqual(
          (error as Error).message,
          'SQLITE_ERROR: cannot start a transaction within a transaction',
        );
      } finally {
        await connection.close();
        await pool.close();
      }
    });

    it('should try catch and NOT roll back everything when the inner transaction errors for a pooled connection', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: true,
          mode: 'non_atomic',
        },
      });
      const connection = await pool.connection();
      const connection2 = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        try {
          await connection.withTransaction(
            async () => {
              await connection.execute.query(
                SQL`INSERT INTO test_table (id, value) VALUES (2, "test") RETURNING id`,
              );

              await connection2.withTransaction<number>(
                () => {
                  throw new Error('Intentionally throwing');
                },
                { mode: 'non_atomic' },
              );
            },
            { mode: 'non_atomic' },
          );
        } catch (error) {
          assert.strictEqual(
            (error as Error).message,
            'Intentionally throwing',
          );
        }
        const rows = await connection.execute.query(
          SQL`SELECT COUNT(*) as count FROM test_table`,
        );

        // Note:
        // Durable Objects transactions are not rolling back, as they are not supported
        // You need to use batch to have atomic operations
        assert.strictEqual(rows.rows[0]?.count, 1);
      } finally {
        await connection.close();
        await pool.close();
      }
    });

    it('should try catch and NOT roll back everything when the outer transactions errors for a pooled connection', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: true,
          mode: 'non_atomic',
        },
      });
      const connection = await pool.connection();
      const connection2 = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT);`,
        );
        await connection2.execute.query(
          SQL`CREATE TABLE test_table_s (id INTEGER, value TEXT);`,
        );

        try {
          await connection.withTransaction<{
            id: null | string;
          }>(
            async () => {
              await connection.execute.query(
                SQL`INSERT INTO test_table (id, value) VALUES (1, "test") RETURNING id`,
              );

              await connection2.withTransaction<number>(
                async () => {
                  const result = await connection2.execute.query(
                    SQL`INSERT INTO test_table_s (id, value) VALUES (2, "test") RETURNING id`,
                  );
                  return (result.rows[0]?.id as number) ?? null;
                },
                { mode: 'non_atomic' },
              );

              throw new Error('Intentionally throwing');
            },
            { mode: 'non_atomic' },
          );
        } catch (error) {
          // make sure the error is the correct one. catch but let it continue so it doesn't trigger
          // the outer errors
          assert.strictEqual(
            (error as Error).message,
            'Intentionally throwing',
          );
        }
        const rows = await connection.execute.query(
          SQL`SELECT COUNT(*) as count FROM test_table`,
        );

        // Note:
        // Durable Objects transactions are not rolling back, as they are not supported
        // You need to use batch to have atomic operations
        assert.strictEqual(rows.rows[0]?.count, 1);
      } finally {
        await connection.close();
        await pool.close();
      }
    });

    it('commits a nested transaction with singleton pool', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: true,
          mode: 'non_atomic',
        },
      });
      const connection = await pool.connection();
      const connection2 = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        const result = await connection.withTransaction<number | null>(
          async () => {
            await connection.execute.query(
              SQL`INSERT INTO test_table (id, value) VALUES (2, "test") RETURNING id`,
            );

            const result = await connection2.withTransaction<number | null>(
              async () => {
                const result = await connection2.execute.query(
                  SQL`INSERT INTO test_table (id, value) VALUES (1, "test") RETURNING id`,
                );
                return (result.rows[0]?.id as number) ?? null;
              },
              { mode: 'non_atomic' },
            );

            return result;
          },
          { mode: 'non_atomic' },
        );

        assert.strictEqual(result, 1);

        const rows = await connection.execute.query<{ count: number }>(
          SQL`SELECT COUNT(*) as count FROM test_table`,
        );

        assert.strictEqual(rows.rows[0]?.count, 2);
      } finally {
        await connection.close();
        await pool.close();
      }
    });

    it('transactions errors inside the nested inner transaction for a singleton should try catch and NOT roll back everything', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: true,
          mode: 'non_atomic',
        },
      });
      const connection = await pool.connection();
      const connection2 = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        try {
          await connection.withTransaction<{
            id: null | string;
          }>(
            async () => {
              await connection.execute.query(
                SQL`INSERT INTO test_table (id, value) VALUES (2, "test") RETURNING id`,
              );

              const result = await connection2.withTransaction<{
                id: null | string;
              }>(
                () => {
                  throw new Error('Intentionally throwing');
                },
                { mode: 'non_atomic' },
              );

              return { success: true, result: result };
            },
            { mode: 'non_atomic' },
          );
        } catch (error) {
          assert.strictEqual(
            (error as Error).message,
            'Intentionally throwing',
          );
        }

        const rows = await connection.execute.query(
          SQL`SELECT COUNT(*) as count FROM test_table`,
        );

        // Note:
        // Durable Objects transactions are not rolling back, as they are not supported
        // You need to use batch to have atomic operations
        assert.strictEqual(rows.rows[0]?.count, 1);
      } finally {
        await connection.close();
        await pool.close();
      }
    });

    it('transactions errors inside the outer transaction for a singleton should try catch and NOT roll back everything', async () => {
      const pool = durableObjectsPool({
        sql,
        transactionOptions: {
          allowNestedTransactions: true,
          mode: 'non_atomic',
        },
      });
      const connection = await pool.connection();
      const connection2 = await pool.connection();

      try {
        await connection.execute.query(
          SQL`CREATE TABLE test_table (id INTEGER, value TEXT)`,
        );

        try {
          await connection.withTransaction<{
            id: null | string;
          }>(
            async () => {
              await connection.execute.query(
                SQL`INSERT INTO test_table (id, value) VALUES (1, "test") RETURNING id`,
              );

              await connection2.withTransaction<number>(
                async () => {
                  const result = await connection2.execute.query(
                    SQL`INSERT INTO test_table (id, value) VALUES (2, "test") RETURNING id`,
                  );
                  return (result.rows[0]?.id as number) ?? null;
                },
                { mode: 'non_atomic' },
              );

              throw new Error('Intentionally throwing');
            },
            { mode: 'non_atomic' },
          );
        } catch (error) {
          // make sure the error is the correct one. catch but let it continue so it doesn't trigger
          // the outer errors
          assert.strictEqual(
            (error as Error).message,
            'Intentionally throwing',
          );
        }
        const rows = await connection.execute.query(
          SQL`SELECT COUNT(*) as count FROM test_table`,
        );

        // Note:
        // Durable Objects transactions are not rolling back, as they are not supported
        // You need to use batch to have atomic operations
        assert.strictEqual(rows.rows[0]?.count, 2);
      } finally {
        await connection.close();
        await pool.close();
      }
    });
  });
});
