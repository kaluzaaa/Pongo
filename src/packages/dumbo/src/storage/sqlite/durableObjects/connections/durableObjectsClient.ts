import {
  BatchCommandNoChangesError,
  type BatchSQLCommandOptions,
  type JSONSerializer,
  type QueryResult,
  type QueryResultRow,
  type SQL,
  type SQLCommandOptions,
  type SQLQueryOptions,
} from '../../../../core';
import { sqliteFormatter, type SQLiteClient } from '../../core';

/**
 * Mirrors `SqlStorageValue` from `@cloudflare/workers-types`. It is redeclared
 * here so the driver types do not depend on that optional peer dependency.
 */
export type DurableObjectsSqlValue = ArrayBuffer | string | number | null;

export type DurableObjectsSqlRow = Record<string, DurableObjectsSqlValue>;

export type DurableObjectsSqlCursorLike<
  Row extends DurableObjectsSqlRow = DurableObjectsSqlRow,
> = {
  toArray(): Row[];
  columnNames?: string[];
  rowsRead?: number;
  rowsWritten?: number;
};

/**
 * Structural subset of the Durable Objects `SqlStorage` binding
 * (`ctx.storage.sql`) that this driver needs.
 *
 * The real `SqlStorage.exec` is synchronous. The return type also allows a
 * promise, so tests can drive a real Durable Object through an async RPC
 * facade using the same driver code.
 */
export type DurableObjectsSqlStorageLike = {
  exec<Row extends DurableObjectsSqlRow = DurableObjectsSqlRow>(
    query: string,
    ...bindings: unknown[]
  ):
    | DurableObjectsSqlCursorLike<Row>
    | Promise<DurableObjectsSqlCursorLike<Row>>;
};

export type DurableObjectsClientOptions = {
  sql: DurableObjectsSqlStorageLike;
  serializer: JSONSerializer;
};

export type DurableObjectsClient = SQLiteClient & {
  sql: DurableObjectsSqlStorageLike;
};

const hasReturningClause = (sql: string): boolean => /\bRETURNING\b/i.test(sql);

/**
 * Durable Objects `SqlStorage` binds only `ArrayBuffer | string | number |
 * null`, and rejects booleans. The node-sqlite3 and D1 drivers coerce them for
 * us, so the formatter passes booleans through unchanged and we map them here.
 */
const toSqlBindings = (params: unknown[] | undefined): unknown[] =>
  (params ?? []).map((param) =>
    typeof param === 'boolean' ? Number(param) : param,
  );

export const durableObjectsClient = (
  options: DurableObjectsClientOptions,
): DurableObjectsClient => {
  const { sql: storage, serializer } = options;

  // Commands run one at a time per client, the way the sqlite3 driver relies on
  // `db.serialize()`. Without it, two commands awaited concurrently (for
  // example under `Promise.all`) interleave at microtask boundaries, and one
  // command's write lands between another's statement and its
  // `SELECT changes()` read, corrupting the reported `rowCount`.
  let commandQueue: Promise<unknown> = Promise.resolve();

  const serializeCommand = <T>(run: () => Promise<T>): Promise<T> => {
    const result = commandQueue.then(run);
    // The queue swallows the failure so one rejected command does not poison
    // the ones behind it. The caller still gets the rejection through `result`.
    commandQueue = result.catch(() => undefined);
    return result;
  };

  const runQuery = async <Result extends QueryResultRow = QueryResultRow>(
    sql: SQL,
  ): Promise<QueryResult<Result>> => {
    const { query, params } = sqliteFormatter.format(sql, { serializer });
    const cursor = await storage.exec<Result>(query, ...toSqlBindings(params));
    const rows = cursor.toArray();
    return { rowCount: rows.length, rows };
  };

  const runCommand = async <Result extends QueryResultRow = QueryResultRow>(
    sql: SQL,
  ): Promise<QueryResult<Result>> => {
    const { query, params } = sqliteFormatter.format(sql, { serializer });
    const cursor = await storage.exec<Result>(query, ...toSqlBindings(params));
    const rows = cursor.toArray();

    if (hasReturningClause(query)) return { rowCount: rows.length, rows };

    // SQLite does not report the changes count on the statement cursor, so we
    // read it with a separate `SELECT changes()`, the same workaround the
    // sqlite3 driver uses. The pairing of the two `exec` calls is protected by
    // this client's command serialization, not by the Durable Object's
    // synchronous execution: concurrent commands on one client would otherwise
    // interleave between them.
    const changesCursor = await storage.exec<{ changes: number }>(
      'SELECT changes() AS changes',
    );
    const changesRow = changesCursor.toArray()[0];

    return { rowCount: changesRow?.changes ?? 0, rows };
  };

  return {
    sql: storage,
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),

    query: <Result extends QueryResultRow = QueryResultRow>(
      sql: SQL,
      _options?: SQLQueryOptions,
    ): Promise<QueryResult<Result>> => runQuery<Result>(sql),

    batchQuery: async <Result extends QueryResultRow = QueryResultRow>(
      sqls: SQL[],
      _options?: SQLQueryOptions,
    ): Promise<QueryResult<Result>[]> => {
      const results: QueryResult<Result>[] = [];

      for (const sql of sqls) {
        results.push(await runQuery<Result>(sql));
      }

      return results;
    },

    command: <Result extends QueryResultRow = QueryResultRow>(
      sql: SQL,
      _options?: SQLCommandOptions,
    ): Promise<QueryResult<Result>> =>
      serializeCommand(() => runCommand<Result>(sql)),

    batchCommand: <Result extends QueryResultRow = QueryResultRow>(
      sqls: SQL[],
      options?: BatchSQLCommandOptions,
    ): Promise<QueryResult<Result>[]> =>
      serializeCommand(async () => {
        // Unlike D1's platform `batch()`, this is NOT atomic: statements run
        // one by one, so a failure mid-batch leaves the earlier writes in
        // place. Durable Objects only coalesce writes within a single
        // synchronous task.
        const results: QueryResult<Result>[] = [];

        for (const sql of sqls) {
          results.push(await runCommand<Result>(sql));
        }

        return results.map((result, i) => {
          if (options?.assertChanges && (result.rowCount ?? 0) === 0) {
            throw new BatchCommandNoChangesError(i);
          }

          return result;
        });
      }),
  };
};
