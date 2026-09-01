import {
  Abort,
  createSingletonConnectionPool,
  executeInTransaction,
  InvalidOperationError,
  JSONSerializer,
  transactionFactoryWithAsyncAmbientConnection,
  type ConnectionPool,
  type JSONSerializationOptions,
} from '../../../../core';
import type {
  DurableObjectsClient,
  DurableObjectsConnectionOptions,
  DurableObjectsStorage,
} from '../connections';
import {
  durableObjectsConnection,
  DurableObjectsDriverType,
  type DurableObjectsConnection,
} from '../connections/durableObjectsConnection';
import {
  durableObjectsTransaction,
  durableObjectsTransactionScope,
  type DurableObjectsTransactionOptions,
} from '../transactions';

export type DurableObjectsPoolOptions = Omit<
  DurableObjectsConnectionOptions,
  'storage' | 'serializer' | 'connection'
> & {
  storage?: DurableObjectsStorage;
  client?: DurableObjectsClient;
  connection?: DurableObjectsConnection;
} & JSONSerializationOptions;

export type DurableObjectsConnectionPool =
  ConnectionPool<DurableObjectsConnection>;

export const durableObjectsPool = (
  options: DurableObjectsPoolOptions,
): DurableObjectsConnectionPool => {
  const serializer = JSONSerializer.from(options);

  const inner = createSingletonConnectionPool<DurableObjectsConnection>({
    driverType: DurableObjectsDriverType,
    getConnection: () => {
      if (options.connection) {
        const { client: _client, ...ambientOptions } = options;
        return durableObjectsConnection({
          ...ambientOptions,
          connection: options.connection,
          serializer,
        });
      }

      const { connection: _connection, client, ...clientOptions } = options;

      if (client) {
        return durableObjectsConnection({
          ...clientOptions,
          client,
          serializer,
        });
      }

      if (!options.storage) {
        throw new InvalidOperationError(
          'Durable Objects storage or connection is required',
        );
      }

      return durableObjectsConnection({
        ...clientOptions,
        storage: options.storage,
        serializer,
      });
    },
  });

  let closed = false;
  const closedError = () =>
    new InvalidOperationError('Singleton connection pool has been closed');

  // Every pool-level transaction gets its own transaction object, and with it
  // its own `storage.transaction()` closure. workerd serializes closures that
  // siblings start from one event and nests a closure started from inside
  // another one, so pool-level transactions never share a critical section.
  const freshTransaction = (
    connection: DurableObjectsConnection,
    transactionOptions?: DurableObjectsTransactionOptions,
  ) =>
    durableObjectsTransaction(
      () => connection,
      serializer,
      options.transactionOptions,
    )(connection.open(), {
      close: () => Promise.resolve(),
      ...transactionOptions,
    });

  const isolated = (
    connection: DurableObjectsConnection,
  ): DurableObjectsConnection => ({
    ...connection,
    transaction: (transactionOptions) =>
      freshTransaction(connection, transactionOptions),
    withTransaction: (handle, transactionOptions) => {
      const abortRejection = Abort.rejectIfAborted(transactionOptions);
      if (abortRejection) return abortRejection;

      return executeInTransaction(
        freshTransaction(connection, transactionOptions),
        handle,
        { abort: Abort.from(transactionOptions) },
      );
    },
  });

  const transactions =
    transactionFactoryWithAsyncAmbientConnection<DurableObjectsConnection>(
      DurableObjectsDriverType,
      async (context) => isolated(await inner.connection(context)),
    );

  // The scope marks the async flow of one pool-level transaction. workerd
  // tracks critical sections natively and leaves the scope `undefined`; the
  // Node test harness reads it to tell "inside this transaction" from "another
  // event", which is how it emulates the input gate.
  const scope = durableObjectsTransactionScope;

  return {
    ...inner,
    transaction: (transactionOptions) => {
      if (closed) throw closedError();
      return transactions.transaction(transactionOptions);
    },
    withTransaction: (handle, transactionOptions) => {
      // Through the singleton's operation guard, so close() waits for the
      // transaction and a forced close aborts its context.
      const run = () =>
        inner.withConnection(
          (connection, context) =>
            isolated(connection).withTransaction(
              (transaction) => handle(transaction, context),
              { ...transactionOptions, abort: context.abort },
            ),
          transactionOptions,
        );

      return scope ? scope.run({ parent: scope.current() }, run) : run();
    },
    close: async (closeOptions) => {
      closed = true;
      await inner.close(closeOptions);
    },
  };
};
