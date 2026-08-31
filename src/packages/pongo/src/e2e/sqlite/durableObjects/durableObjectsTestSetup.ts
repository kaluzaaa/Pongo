import type {
  DurableObjectsSqlCursorLike,
  DurableObjectsSqlRow,
  DurableObjectsSqlStorageLike,
} from '@event-driven-io/dumbo/cloudflare';
import { Miniflare } from 'miniflare';

/**
 * Test-only harness. It duplicates Dumbo's own harness on purpose: Pongo
 * resolves Dumbo through the built dist, which must not ship the testing module
 * (it imports `miniflare`, a devDependency that stays out of the shipped graph).
 *
 * It runs a real Durable Object inside `workerd` and exposes its
 * `ctx.storage.sql` over RPC, so the driver is exercised against the real
 * storage engine instead of a hand-written fake.
 */
const testWorkerScript = /* js */ `
import { DurableObject, RpcTarget } from 'cloudflare:workers';

class SqlFacade extends RpcTarget {
  #sql;

  constructor(sql) {
    super();
    this.#sql = sql;
  }

  exec(query, params = []) {
    const cursor = this.#sql.exec(query, ...params);
    const rows = cursor.toArray();
    return {
      rows,
      columnNames: cursor.columnNames,
      rowsRead: cursor.rowsRead,
      rowsWritten: cursor.rowsWritten,
    };
  }
}

export class TestSqlDurableObject extends DurableObject {
  getFacade() {
    return new SqlFacade(this.ctx.storage.sql);
  }
}

export default { fetch() { return new Response('ok'); } };
`;

type DurableObjectsExecResult = {
  rows: DurableObjectsSqlRow[];
  columnNames: string[];
  rowsRead: number;
  rowsWritten: number;
};

export type DurableObjectsSqlRpcFacade = {
  exec(query: string, params: unknown[]): Promise<DurableObjectsExecResult>;
};

/**
 * Adapts the async RPC facade to the synchronous-or-async
 * `DurableObjectsSqlStorageLike` contract the driver consumes.
 */
export const sqlStorageFromRpcFacade = (
  facade: DurableObjectsSqlRpcFacade,
): DurableObjectsSqlStorageLike => ({
  exec: async <Row extends DurableObjectsSqlRow = DurableObjectsSqlRow>(
    query: string,
    ...bindings: unknown[]
  ): Promise<DurableObjectsSqlCursorLike<Row>> => {
    const result = await facade.exec(query, bindings);

    return {
      toArray: () => result.rows as Row[],
      columnNames: result.columnNames,
      rowsRead: result.rowsRead,
      rowsWritten: result.rowsWritten,
    };
  },
});

export type MiniflareDurableObjectSql = {
  mf: Miniflare;
  sql: DurableObjectsSqlStorageLike;
};

/**
 * Starts Miniflare with a single SQLite-backed Durable Object and returns its
 * SQL storage. Each call gets a fresh in-memory database.
 */
export const miniflareWithDurableObjectSql =
  async (): Promise<MiniflareDurableObjectSql> => {
    const mf = new Miniflare({
      modules: true,
      compatibilityDate: '2025-04-01',
      script: testWorkerScript,
      durableObjects: {
        TEST_DO: { className: 'TestSqlDurableObject', useSQLite: true },
      },
    });

    const namespace = await mf.getDurableObjectNamespace('TEST_DO');
    const stub = namespace.get(namespace.idFromName('test')) as unknown as {
      getFacade(): Promise<DurableObjectsSqlRpcFacade>;
    };
    const facade = await stub.getFacade();

    return { mf, sql: sqlStorageFromRpcFacade(facade) };
  };
