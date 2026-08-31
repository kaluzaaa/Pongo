import assert from 'assert';
import type { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { JSONSerializer, SQL } from '../../../../core';
import { durableObjectsPool } from '../pool';
import { miniflareWithDurableObjectSql } from '../testing';
import {
  durableObjectsClient,
  type DurableObjectsSqlStorageLike,
} from './durableObjectsClient';
import { durableObjectsConnection } from './durableObjectsConnection';

describe('Cloudflare Durable Objects pool', () => {
  let mf: Miniflare;
  let sql: DurableObjectsSqlStorageLike;

  beforeEach(async () => {
    ({ mf, sql } = await miniflareWithDurableObjectSql());
  });

  afterEach(async () => {
    await mf.dispose();
  });

  it('returns the singleton connection', async () => {
    const pool = durableObjectsPool({
      sql,
    });
    const connection = await pool.connection();
    const otherConnection = await pool.connection();

    try {
      const client = await connection.open();
      const otherClient = await otherConnection.open();
      assert.strictEqual(client, otherClient);
    } finally {
      await connection.close();
      await otherConnection.close();
      await pool.close();
    }
  });
  it('calls SQL correctly using default config', async () => {
    const pool = durableObjectsPool({
      sql,
    });
    const connection = await pool.connection();

    try {
      await connection.execute.query(SQL`SELECT 1`);
    } catch (error) {
      console.log(error);
      assert.fail();
    } finally {
      await connection.close();
      await pool.close();
    }
  });

  it('connects using client', async () => {
    const pool = durableObjectsPool({
      sql,
    });
    const connection = await pool.connection();

    try {
      await connection.execute.query(SQL`SELECT 1`);
    } finally {
      await connection.close();
      await pool.close();
    }
  });

  it('connects using ambient client', async () => {
    const existingClient = durableObjectsClient({
      sql,
      serializer: JSONSerializer,
    });
    await existingClient.connect();

    const pool = durableObjectsPool({
      sql,
      client: existingClient,
    });
    const connection = await pool.connection();

    try {
      await connection.execute.query(SQL`SELECT 1`);
    } finally {
      await connection.close();
      await pool.close();
      await existingClient.close();
    }
  });

  it('connects using connected ambient connected connection from pool', async () => {
    const ambientPool = durableObjectsPool({
      sql,
    });
    const ambientConnection = await ambientPool.connection();
    await ambientConnection.open();

    const pool = durableObjectsPool({
      sql,
      connection: ambientConnection,
    });

    try {
      await pool.execute.query(SQL`SELECT 1`);
    } finally {
      await pool.close();
      await ambientConnection.close();
      await ambientPool.close();
    }
  });

  it('connects using connected ambient connected connection', async () => {
    const ambientConnection = durableObjectsConnection({
      sql,
      serializer: JSONSerializer,
    });
    await ambientConnection.open();

    try {
      const pool = durableObjectsPool({
        sql,
        connection: ambientConnection,
      });

      try {
        await pool.execute.query(SQL`SELECT 1`);
      } finally {
        await pool.close();
      }

      await ambientConnection.execute.query(SQL`SELECT 1`);
    } finally {
      await ambientConnection.close();
    }
  });

  it('withConnection on ambient pool does not close the ambient connection', async () => {
    const ambientConnection = durableObjectsConnection({
      sql,
      serializer: JSONSerializer,
    });
    await ambientConnection.open();

    try {
      const pool = durableObjectsPool({
        sql,
        connection: ambientConnection,
      });

      await pool.withConnection(async (conn) => {
        await conn.execute.query(SQL`SELECT 1`);
      });

      await pool.close();

      await ambientConnection.execute.query(SQL`SELECT 1`);
    } finally {
      await ambientConnection.close();
    }
  });

  it('connects using connected ambient not-connected connection', async () => {
    const ambientPool = durableObjectsPool({
      sql,
    });
    const ambientConnection = await ambientPool.connection();

    const pool = durableObjectsPool({
      sql,
      connection: ambientConnection,
    });

    try {
      await pool.execute.query(SQL`SELECT 1`);
    } finally {
      await pool.close();
      await ambientConnection.close();
      await ambientPool.close();
    }
  });

  it('connects using ambient connected connection with transaction and non_atomic mode', async () => {
    const ambientPool = durableObjectsPool({
      sql,
      transactionOptions: { mode: 'non_atomic' },
    });
    const ambientConnection = await ambientPool.connection();
    await ambientConnection.open();

    try {
      await ambientConnection.withTransaction(async () => {
        const pool = durableObjectsPool({
          sql,
          connection: ambientConnection,
        });
        try {
          await pool.execute.query(SQL`SELECT 1`);

          return { success: true, result: undefined };
        } finally {
          await pool.close();
        }
      });
    } finally {
      await ambientConnection.close();
      await ambientPool.close();
    }
  });

  it('connects using ambient not-connected connection with transaction and non_atomic mode', async () => {
    const ambientPool = durableObjectsPool({
      sql,
      transactionOptions: { mode: 'non_atomic' },
    });
    const ambientConnection = await ambientPool.connection();

    try {
      await ambientConnection.withTransaction(async () => {
        const pool = durableObjectsPool({
          sql,
          connection: ambientConnection,
          transactionOptions: { mode: 'non_atomic' },
        });
        try {
          await pool.execute.query(SQL`SELECT 1`);

          return { success: true, result: undefined };
        } finally {
          await pool.close();
        }
      });
    } finally {
      await ambientConnection.close();
      await ambientPool.close();
    }
  });

  it('connects using ambient connection in withConnection scope', async () => {
    const ambientPool = durableObjectsPool({
      sql,
    });
    try {
      await ambientPool.withConnection(async (ambientConnection) => {
        const pool = durableObjectsPool({
          sql,
          connection: ambientConnection,
        });
        try {
          await pool.execute.query(SQL`SELECT 1`);

          return { success: true, result: undefined };
        } finally {
          await pool.close();
        }
      });
    } finally {
      await ambientPool.close();
    }
  });

  it('connects using ambient connection in withConnection and withTransaction scope and non_atomic mode', async () => {
    const ambientPool = durableObjectsPool({
      sql,
      transactionOptions: { mode: 'non_atomic' },
    });
    try {
      await ambientPool.withConnection((ambientConnection) =>
        ambientConnection.withTransaction(
          async () => {
            const pool = durableObjectsPool({
              sql,
              connection: ambientConnection,
            });
            try {
              await pool.execute.query(SQL`SELECT 1`);
            } finally {
              await pool.close();
            }
          },
          { mode: 'non_atomic' },
        ),
      );
    } finally {
      await ambientPool.close();
    }
  });
});
