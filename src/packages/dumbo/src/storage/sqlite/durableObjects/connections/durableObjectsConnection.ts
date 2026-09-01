import type { Connection, JSONSerializer } from '../../../../core';
import {
  sqliteAmbientClientConnection,
  type SQLiteConnectionOptions,
  type SQLiteDriverType,
} from '../../core';
import { mapDurableObjectsError } from '../errors/errorMapper';
import {
  durableObjectsTransaction,
  type DurableObjectsTransaction,
} from '../transactions';
import {
  durableObjectsClient,
  type DurableObjectsClient,
  type DurableObjectsClientOptions,
} from './durableObjectsClient';
import type { DurableObjectsStorage } from './durableObjectsStorage';

export type DurableObjectsDriverType = SQLiteDriverType<'durable-objects'>;
export const DurableObjectsDriverType: DurableObjectsDriverType =
  'SQLite:durable-objects';

export type DurableObjectsConnection = Connection<
  DurableObjectsConnection,
  DurableObjectsDriverType,
  DurableObjectsClient,
  DurableObjectsTransaction
>;

export type DurableObjectsConnectionOptions =
  | (SQLiteConnectionOptions<DurableObjectsConnection> & {
      connection: DurableObjectsConnection;
      client?: never;
      storage?: DurableObjectsStorage;
      serializer: JSONSerializer;
      transaction?: DurableObjectsTransaction;
    })
  | (SQLiteConnectionOptions<DurableObjectsConnection> & {
      client: DurableObjectsClient;
      connection?: never;
      storage?: DurableObjectsStorage | undefined;
      serializer: JSONSerializer;
      transaction?: DurableObjectsTransaction;
    })
  | (SQLiteConnectionOptions<DurableObjectsConnection> &
      DurableObjectsClientOptions & {
        client?: never;
        connection?: never;
        transaction?: DurableObjectsTransaction;
      });

export const durableObjectsConnection = (
  options: DurableObjectsConnectionOptions,
) =>
  options.connection ??
  options.transaction?.connection ??
  sqliteAmbientClientConnection<DurableObjectsConnection>({
    driverType: DurableObjectsDriverType,
    client: options.client ?? durableObjectsClient(options),
    initTransaction: (connection) =>
      durableObjectsTransaction(
        connection,
        options.serializer,
        options.transactionOptions,
      ),
    serializer: options.serializer,
    errorMapper: mapDurableObjectsError,
  });
