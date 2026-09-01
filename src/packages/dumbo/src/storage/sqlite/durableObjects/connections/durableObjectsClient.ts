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
import type {
  DurableObjectsSqlCursor,
  DurableObjectsSqlRow,
  DurableObjectsStorage,
} from './durableObjectsStorage';

export type DurableObjectsClientOptions = {
  storage: DurableObjectsStorage;
  serializer: JSONSerializer;
};

export type DurableObjectsClient = SQLiteClient & {
  storage: DurableObjectsStorage;
};

const isPromise = <T>(value: T | Promise<T>): value is Promise<T> =>
  typeof (value as { then?: unknown })?.then === 'function';

/** workerd binds booleans as the text `'true'` / `'false'`, SQLite wants 0/1. */
const toBinding = (value: unknown): unknown =>
  typeof value === 'boolean' ? (value ? 1 : 0) : value;

export const durableObjectsClient = (
  options: DurableObjectsClientOptions,
): DurableObjectsClient => {
  const { storage, serializer } = options;

  const exec = (
    query: string,
    params: unknown[],
  ): DurableObjectsSqlCursor | Promise<DurableObjectsSqlCursor> =>
    storage.sql.exec<DurableObjectsSqlRow>(query, ...params.map(toBinding));

  const changes = (): number | Promise<number> => {
    const cursor = storage.sql.exec<{ changes: number }>(
      'SELECT changes() AS changes',
    );

    return isPromise(cursor)
      ? cursor.then((c) => c.one().changes)
      : cursor.one().changes;
  };

  const query = async <Result extends QueryResultRow = QueryResultRow>(
    sql: SQL,
  ): Promise<QueryResult<Result>> => {
    const { query, params } = sqliteFormatter.format(sql, { serializer });
    const cursor = await exec(query, params);
    const rows = cursor.toArray() as unknown as Result[];

    return { rowCount: rows.length, rows };
  };

  const command = async <Result extends QueryResultRow = QueryResultRow>(
    sql: SQL,
  ): Promise<QueryResult<Result>> => {
    const { query, params } = sqliteFormatter.format(sql, { serializer });
    const result = exec(query, params);

    if (isPromise(result)) {
      // Node test harness: the object counts the changes in the statement's own
      // event and sends the count with the rows.
      const cursor = await result;
      return {
        rowCount:
          typeof cursor.changes === 'number' ? cursor.changes : await changes(),
        rows: cursor.toArray() as unknown as Result[],
      };
    }

    // Inside a Durable Object `exec` is synchronous, so the statement and its
    // `SELECT changes()` run back to back without an await in between: no other
    // statement can slip between them.
    const rows = result.toArray() as unknown as Result[];
    const rowCount =
      typeof result.changes === 'number' ? result.changes : changes();

    return { rowCount: await rowCount, rows };
  };

  return {
    storage,
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),

    query: <Result extends QueryResultRow = QueryResultRow>(
      sql: SQL,
      _options?: SQLQueryOptions,
    ): Promise<QueryResult<Result>> => query<Result>(sql),

    batchQuery: async <Result extends QueryResultRow = QueryResultRow>(
      sqls: SQL[],
      _options?: SQLQueryOptions,
    ): Promise<QueryResult<Result>[]> => {
      const results: QueryResult<Result>[] = [];
      for (const sql of sqls) results.push(await query<Result>(sql));
      return results;
    },

    command: <Result extends QueryResultRow = QueryResultRow>(
      sql: SQL,
      _options?: SQLCommandOptions,
    ): Promise<QueryResult<Result>> => command<Result>(sql),

    batchCommand: async <Result extends QueryResultRow = QueryResultRow>(
      sqls: SQL[],
      options?: BatchSQLCommandOptions,
    ): Promise<QueryResult<Result>[]> => {
      const results: QueryResult<Result>[] = [];

      for (const [i, sql] of sqls.entries()) {
        const result = await command<Result>(sql);

        if (options?.assertChanges && (result.rowCount ?? 0) === 0) {
          throw new BatchCommandNoChangesError(i);
        }

        results.push(result);
      }

      return results;
    },
  };
};
