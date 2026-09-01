import assert from 'assert';
import { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { dumbo } from '../../../all';
import { JSONSerializer, SQL } from '../../../../core';
import {
  durableObjectsClient,
  useDurableObjectsDumboDriver,
  type DurableObjectsDumboOptions,
} from '..';
import {
  durableObjectsMiniflare,
  type DurableObjectsMiniflareEnvironment,
} from '../testing';
import type { DurableObjectsStorage } from './durableObjectsStorage';

describe('Durable Objects SQLite pool', () => {
  let env: DurableObjectsMiniflareEnvironment;
  let storage: DurableObjectsStorage;
  useDurableObjectsDumboDriver();

  beforeEach(async () => {
    env = await durableObjectsMiniflare(Miniflare);
    storage = env.storage;
  });

  afterEach(async () => {
    await env.dispose();
  });

  it('returns the new connection each time', async () => {
    const pool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
    });
    const connection = await pool.connection();
    const otherConnection = await pool.connection();

    try {
      // Won't work for now as it's lazy loaded
      // assert.notDeepStrictEqual(connection, otherConnection);

      const client = await connection.open();
      const otherClient = await otherConnection.open();
      assert.notDeepStrictEqual(client, otherClient);
    } finally {
      await connection.close();
      await otherConnection.close();
      await pool.close();
    }
  });

  it('for singleton setting returns the singleton connection', async () => {
    const pool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
      singleton: true,
    });
    const connection = await pool.connection();
    const otherConnection = await pool.connection();

    try {
      // Won't work for now as it's lazy loaded
      // assert.strictEqual(connection, otherConnection);

      const client = await connection.open();
      const otherClient = await otherConnection.open();
      assert.strictEqual(client, otherClient);
    } finally {
      await connection.close();
      await otherConnection.close();
      await pool.close();
    }
  });

  it('connects using default pool', async () => {
    const pool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
    });
    const connection = await pool.connection();

    try {
      await connection.execute.query(SQL`SELECT 1`);
    } catch (error) {
      console.log(error);
      assert.fail(error as Error);
    } finally {
      await connection.close();
      await pool.close();
    }
  });

  it('connects using client', async () => {
    const options: DurableObjectsDumboOptions = {
      driverType: `SQLite:durable-objects`,
      storage,
    };

    const pool = dumbo(options);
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

    const pool = dumbo({
      driverType: `SQLite:durable-objects`,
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

  it('connects using connected ambient connected connection', async () => {
    const ambientPool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
    });
    const ambientConnection = await ambientPool.connection();
    await ambientConnection.open();

    const pool = dumbo({
      driverType: `SQLite:durable-objects`,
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

  it('connects using connected ambient not-connected connection', async () => {
    const ambientPool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
    });
    const ambientConnection = await ambientPool.connection();

    const pool = dumbo({
      driverType: `SQLite:durable-objects`,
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
    const ambientPool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
    });
    const ambientConnection = await ambientPool.connection();
    await ambientConnection.open();

    try {
      await ambientConnection.withTransaction<void>(async () => {
        const pool = dumbo({
          driverType: `SQLite:durable-objects`,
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
    const ambientPool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
    });
    const ambientConnection = await ambientPool.connection();

    try {
      await ambientConnection.withTransaction<void>(async () => {
        const pool = dumbo({
          driverType: `SQLite:durable-objects`,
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
    const ambientPool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
    });
    try {
      await ambientPool.withConnection(async (ambientConnection) => {
        const pool = dumbo({
          driverType: `SQLite:durable-objects`,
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
    const ambientPool = dumbo({
      driverType: `SQLite:durable-objects`,
      storage,
    });
    try {
      await ambientPool.withConnection((ambientConnection) =>
        ambientConnection.withTransaction<void>(async () => {
          const pool = dumbo({
            driverType: `SQLite:durable-objects`,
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
