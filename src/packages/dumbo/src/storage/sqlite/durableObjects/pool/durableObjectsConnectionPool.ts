import {
  createSingletonConnectionPool,
  InvalidOperationError,
  JSONSerializer,
  type ConnectionPool,
  type JSONSerializationOptions,
} from '../../../../core';
import {
  durableObjectsConnection,
  DurableObjectsDriverType,
  type DurableObjectsConnection,
} from '../connections/durableObjectsConnection';
import type {
  DurableObjectsClient,
  DurableObjectsConnectionOptions,
  DurableObjectsSqlStorageLike,
} from '../connections';

export type DurableObjectsPoolOptions = Omit<
  DurableObjectsConnectionOptions,
  'sql' | 'serializer' | 'connection'
> & {
  sql?: DurableObjectsSqlStorageLike;
  client?: DurableObjectsClient;
  connection?: DurableObjectsConnection;
} & JSONSerializationOptions;

export type DurableObjectsConnectionPool =
  ConnectionPool<DurableObjectsConnection>;

export const durableObjectsPool = (
  options: DurableObjectsPoolOptions,
): DurableObjectsConnectionPool =>
  createSingletonConnectionPool<DurableObjectsConnection>({
    driverType: DurableObjectsDriverType,
    getConnection: () => {
      const serializer = JSONSerializer.from(options);
      if (options.connection) {
        const { client: _client, ...ambientOptions } = options;
        return durableObjectsConnection({
          ...ambientOptions,
          connection: options.connection,
          serializer,
        });
      }

      if (!options.sql) {
        throw new InvalidOperationError(
          'Durable Objects SQL storage or connection is required',
        );
      }

      const { connection: _connection, ...clientOptions } = options;
      return durableObjectsConnection({
        ...clientOptions,
        sql: options.sql,
        serializer,
      });
    },
  });
