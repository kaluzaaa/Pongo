import assert from 'assert';
import { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { JSONSerializer, SQL } from '../../../../core';
import { durableObjectsPool } from '../pool';
import {
  durableObjectsMiniflare,
  type DurableObjectsMiniflareEnvironment,
} from '../testing';
import { durableObjectsClient } from './durableObjectsClient';
import { durableObjectsConnection } from './durableObjectsConnection';
import type { DurableObjectsStorage } from './durableObjectsStorage';

describe('Durable Objects pool', () => {
  let env: DurableObjectsMiniflareEnvironment;
  let storage: DurableObjectsStorage;

  beforeEach(async () => {
    env = await durableObjectsMiniflare(Miniflare);
    storage = env.storage;
  });

  afterEach(async () => {
    await env.dispose();
  });

  it('returns the singleton connection', async () => {
    const pool = durableObjectsPool({
      storage,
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
      storage,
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
      storage,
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
      storage,
      serializer: JSONSerializer,
    });
    await existingClient.connect();

    const pool = durableObjectsPool({
      storage,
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
      storage,
    });
    const ambientConnection = await ambientPool.connection();
    await ambientConnection.open();

    const pool = durableObjectsPool({
      storage,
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
      storage,
      serializer: JSONSerializer,
    });
    await ambientConnection.open();

    try {
      const pool = durableObjectsPool({
        storage,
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
      storage,
      serializer: JSONSerializer,
    });
    await ambientConnection.open();

    try {
      const pool = durableObjectsPool({
        storage,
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
      storage,
    });
    const ambientConnection = await ambientPool.connection();

    const pool = durableObjectsPool({
      storage,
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

  it('connects using ambient connected connection with transaction', async () => {
    const ambientPool = durableObjectsPool({
      storage,
    });
    const ambientConnection = await ambientPool.connection();
    await ambientConnection.open();

    try {
      await ambientConnection.withTransaction(async () => {
        const pool = durableObjectsPool({
          storage,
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

  it('connects using ambient not-connected connection with transaction', async () => {
    const ambientPool = durableObjectsPool({
      storage,
    });
    const ambientConnection = await ambientPool.connection();

    try {
      await ambientConnection.withTransaction(async () => {
        const pool = durableObjectsPool({
          storage,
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

  it('connects using ambient connection in withConnection scope', async () => {
    const ambientPool = durableObjectsPool({
      storage,
    });
    try {
      await ambientPool.withConnection(async (ambientConnection) => {
        const pool = durableObjectsPool({
          storage,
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

  it('connects using ambient connection in withConnection and withTransaction scope', async () => {
    const ambientPool = durableObjectsPool({
      storage,
    });
    try {
      await ambientPool.withConnection((ambientConnection) =>
        ambientConnection.withTransaction(async () => {
          const pool = durableObjectsPool({
            storage,
            connection: ambientConnection,
          });
          try {
            await pool.execute.query(SQL`SELECT 1`);
          } finally {
            await pool.close();
          }
        }),
      );
    } finally {
      await ambientPool.close();
    }
  });
});
