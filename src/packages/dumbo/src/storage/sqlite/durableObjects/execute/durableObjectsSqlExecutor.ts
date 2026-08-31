import type {
  BatchSQLCommandOptions,
  DbSQLExecutor,
  QueryResult,
  QueryResultRow,
  SQL,
  SQLCommandOptions,
  SQLQueryOptions,
} from '../../../../core';
import { tracer } from '../../../../core';
import { sqliteFormatter } from '../../core';
import type {
  DurableObjectsClient,
  DurableObjectsDriverType,
} from '../connections';
import { mapDurableObjectsError } from '../errors/errorMapper';

export const durableObjectsSQLExecutor = (): DbSQLExecutor<
  DurableObjectsDriverType,
  DurableObjectsClient
> => ({
  driverType: 'SQLite:durable-objects',
  formatter: sqliteFormatter,

  query: async <Result extends QueryResultRow>(
    client: DurableObjectsClient,
    sql: SQL,
    options?: SQLQueryOptions,
  ): Promise<QueryResult<Result>> => {
    try {
      return await client.query<Result>(sql, options);
    } catch (error) {
      tracer.error('db:sql:query:execute:error', { error });
      throw mapDurableObjectsError(error);
    }
  },

  batchQuery: async <Result extends QueryResultRow>(
    client: DurableObjectsClient,
    sqls: SQL[],
    options?: SQLQueryOptions,
  ): Promise<QueryResult<Result>[]> => {
    try {
      return await client.batchQuery<Result>(sqls, options);
    } catch (error) {
      tracer.error('db:sql:batch_query:execute:error', { error });
      throw mapDurableObjectsError(error);
    }
  },

  command: async <Result extends QueryResultRow>(
    client: DurableObjectsClient,
    sql: SQL,
    options?: SQLCommandOptions,
  ): Promise<QueryResult<Result>> => {
    try {
      return await client.command<Result>(sql, options);
    } catch (error) {
      tracer.error('db:sql:command:execute:error', { error });
      throw mapDurableObjectsError(error);
    }
  },

  batchCommand: async <Result extends QueryResultRow>(
    client: DurableObjectsClient,
    sqls: SQL[],
    options?: BatchSQLCommandOptions,
  ): Promise<QueryResult<Result>[]> => {
    try {
      return await client.batchCommand<Result>(sqls, options);
    } catch (error) {
      tracer.error('db:sql:batch_command:execute:error', { error });
      throw mapDurableObjectsError(error);
    }
  },
});
