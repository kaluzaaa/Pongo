import { SQL } from '@event-driven-io/dumbo';
import {
  durableObjectsPool,
  type DurableObjectsSqlStorageLike,
} from '@event-driven-io/dumbo/cloudflare';
import assert from 'assert';
import type { Miniflare } from 'miniflare';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { pongoClient, pongoSchema } from '../../..';
import { durableObjectsDriver as databaseDriver } from '../../../storage/sqlite/durableObjects';
import { miniflareWithDurableObjectSql } from './durableObjectsTestSetup';

type User = {
  _id?: string;
  name: string;
};

const uniqueCollectionName = () =>
  `connections_${randomUUID().replaceAll('-', '')}`;

const isNestedTransactionsDisabledError = (error: unknown): boolean =>
  error instanceof Error &&
  'errorType' in error &&
  error.errorType === 'InvalidOperationError' &&
  error.message.includes('allowNestedTransactions');

describe('Pongo Durable Objects connections', () => {
  let mf: Miniflare;
  let sql: DurableObjectsSqlStorageLike;

  beforeAll(async () => {
    ({ mf, sql } = await miniflareWithDurableObjectSql());
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('connects using SQL storage passed through connectionOptions', async () => {
    const collectionName = uniqueCollectionName();
    const pongo = pongoClient({
      driver: databaseDriver,
      connectionOptions: {
        sql,
        transactionOptions: { mode: 'non_atomic' },
      },
    });

    try {
      const users = pongo.db().collection<User>(collectionName);
      await users.insertOne({ name: randomUUID() });

      const inserted = await users.findOne({});
      assert.ok(inserted);
    } finally {
      await pongo.close();
    }
  });

  it('runs against the connection passed through connectionOptions', async () => {
    const pool = durableObjectsPool({ sql });
    const collectionName = uniqueCollectionName();

    try {
      const connection = await pool.connection();

      const pongo = pongoClient({
        driver: databaseDriver,
        connectionOptions: { connection },
      });

      const firstId = randomUUID();
      const secondId = randomUUID();

      try {
        const users = pongo.db().collection<User>(collectionName);
        await users.insertOne({ _id: firstId, name: randomUUID() });
        await users.insertOne({ _id: secondId, name: randomUUID() });
      } finally {
        await pongo.close();
      }

      const { rows } = await connection.execute.query<{ _id: string }>(
        SQL`SELECT _id FROM ${SQL.identifier(collectionName)} ORDER BY _id`,
      );

      assert.deepStrictEqual(
        rows.map((row) => row._id).sort(),
        [firstId, secondId].sort(),
      );
    } finally {
      await pool.close();
    }
  });

  it('runs schema-prefixed migrations and collection calls', async () => {
    const collectionName = uniqueCollectionName();
    const schemaTableName = `crm.${collectionName}`;
    const emailIndexName = `${collectionName}_email_idx`;
    const uniqueIndexName = `${collectionName}_external_id_uq`;
    const documentIndexName = `${collectionName}_data_idx`;
    const customIndexName = `${collectionName}_custom_idx`;
    const physicalEmailIndexName = `crm.${emailIndexName}`;
    const physicalUniqueIndexName = `crm.${uniqueIndexName}`;
    const physicalDocumentIndexName = `crm.${documentIndexName}`;
    const physicalCustomIndexName = `crm.${customIndexName}`;
    const pongo = pongoClient({
      driver: databaseDriver,
      connectionOptions: {
        sql,
        transactionOptions: { mode: 'non_atomic' },
      },
      schema: {
        definition: pongoSchema.client({
          database: pongoSchema.db({
            schemas: {
              reporting: pongoSchema.schema('reporting', {
                users: pongoSchema.collection(collectionName),
              }),
              crm: pongoSchema.schema('crm', {
                crmUsers: pongoSchema.collection(collectionName, {
                  indexes: {
                    email: pongoSchema.index(emailIndexName, 'email'),
                    externalId: pongoSchema.index.unique(uniqueIndexName, [
                      'external',
                      'id',
                    ]),
                    document: pongoSchema.index.json(documentIndexName),
                    custom: pongoSchema.index.custom(
                      customIndexName,
                      ({ tableReference, indexReference }) =>
                        SQL`CREATE INDEX IF NOT EXISTS ${indexReference} ON ${tableReference} (data)`,
                    ),
                  },
                }),
              }),
            },
          }),
        }),
      },
    });
    const pool = durableObjectsPool({ sql });

    try {
      const db = pongo.db('database');
      await db.schema.migrate();
      await db
        .collection(collectionName)
        .insertOne({ _id: 'default-user', email: 'default@test' });
      await db
        .collection(collectionName, { databaseSchemaName: 'crm' })
        .insertOne({ _id: 'crm-user', email: 'crm@test' });

      const objects = await pool.execute.query<{ name: string; type: string }>(
        SQL`
          SELECT name, type
          FROM sqlite_master
          WHERE name IN (
            ${collectionName},
            ${schemaTableName},
            ${physicalEmailIndexName},
            ${physicalUniqueIndexName},
            ${physicalDocumentIndexName},
            ${physicalCustomIndexName}
          )
          ORDER BY type, name`,
      );
      const defaultCount = await pool.execute.query<{ count: number }>(
        SQL`SELECT COUNT(*) as count FROM ${SQL.identifier(collectionName)}`,
      );
      const schemaCount = await pool.execute.query<{ count: number }>(
        SQL`SELECT COUNT(*) as count FROM ${SQL.identifier(schemaTableName)}`,
      );

      assert.deepStrictEqual(objects.rows, [
        { name: physicalCustomIndexName, type: 'index' },
        { name: physicalDocumentIndexName, type: 'index' },
        { name: physicalEmailIndexName, type: 'index' },
        { name: physicalUniqueIndexName, type: 'index' },
        ...[collectionName, schemaTableName]
          .sort()
          .map((name) => ({ name, type: 'table' })),
      ]);
      assert.strictEqual(defaultCount.rows[0]?.count, 1);
      assert.strictEqual(schemaCount.rows[0]?.count, 1);
    } finally {
      await pongo.close();
      await pool.close();
    }
  });

  it('runs nested Pongo transaction on existing Durable Objects connection without nested transaction options', async () => {
    const pool = durableObjectsPool({ sql });

    try {
      const connection = await pool.connection();

      const pongo = pongoClient({
        driver: databaseDriver,
        connectionOptions: {
          connection,
          transactionOptions: { mode: 'non_atomic' },
        },
      });

      try {
        const db = pongo.db();

        await db.withTransaction((outer) =>
          outer.withTransaction((inner) => inner.execute.query(SQL`SELECT 1`)),
        );
      } finally {
        await pongo.close();
      }
    } finally {
      await pool.close();
    }
  });

  it('respects explicitly disabled nested transactions on existing Durable Objects connection', async () => {
    const pool = durableObjectsPool({ sql });

    try {
      const connection = await pool.connection();

      const pongo = pongoClient({
        driver: databaseDriver,
        connectionOptions: {
          connection,
          transactionOptions: {
            allowNestedTransactions: false,
            mode: 'non_atomic',
          },
        },
      });

      try {
        const db = pongo.db();

        await assert.rejects(
          () =>
            db.withTransaction((outer) =>
              outer.withTransaction((inner) =>
                inner.execute.query(SQL`SELECT 1`),
              ),
            ),
          isNestedTransactionsDisabledError,
        );
      } finally {
        await pongo.close();
      }
    } finally {
      await pool.close();
    }
  });
});
