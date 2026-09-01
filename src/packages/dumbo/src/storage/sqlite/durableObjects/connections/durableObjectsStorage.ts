import type { DurableObjectStorage } from '@cloudflare/workers-types';

/**
 * Structural subset of the Durable Objects SQL storage API that Dumbo uses.
 *
 * The driver and the Node test harness both program against these types, so the
 * harness can stand in for the real `ctx.storage` without importing workerd.
 */
export type DurableObjectsSqlValue = ArrayBuffer | string | number | null;

export type DurableObjectsSqlRow = Record<string, DurableObjectsSqlValue>;

export type DurableObjectsSqlCursor<
  Row extends DurableObjectsSqlRow = DurableObjectsSqlRow,
> = {
  toArray: () => Row[];
  one: () => Row;
  /**
   * Change count of the statement, when the storage computed it in the same
   * event as the statement (the Node test harness does). workerd cursors do not
   * carry it; the client then runs `SELECT changes()` right after the statement.
   */
  changes?: number | undefined;
};

export type DurableObjectsSqlStorage = {
  exec: <Row extends DurableObjectsSqlRow = DurableObjectsSqlRow>(
    query: string,
    ...bindings: unknown[]
  ) => DurableObjectsSqlCursor<Row> | Promise<DurableObjectsSqlCursor<Row>>;
};

export type DurableObjectsStorage = {
  sql: DurableObjectsSqlStorage;
  transaction: <Result>(closure: () => Promise<Result>) => Promise<Result>;
};

// Type-level check: the real workerd storage satisfies the structural types.
const _durableObjectStorageIsAssignable: DurableObjectsStorage =
  {} as DurableObjectStorage;
void _durableObjectStorageIsAssignable;
