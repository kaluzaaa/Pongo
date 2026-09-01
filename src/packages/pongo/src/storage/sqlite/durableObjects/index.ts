import type {
  DurableObjectsStorage,
  DurableObjectsTransactionOptions,
} from '@event-driven-io/dumbo/cloudflare';
import {
  DurableObjectsDriverType,
  durableObjectsPool,
  durableObjectsDumboDriver as dumboDriver,
} from '@event-driven-io/dumbo/cloudflare';
import {
  PongoDatabase,
  PongoError,
  pongoDriverRegistry,
  withPongoTransactionOptions,
  type PongoDb,
  type PongoDriver,
  type PongoDriverOptions,
} from '../../../core';
import { sqliteSQLBuilder } from '../core';

export type DurableObjectsDatabaseDriverOptions = PongoDriverOptions<
  typeof dumboDriver
> & {
  storage?: DurableObjectsStorage | undefined;
  transactionOptions?: DurableObjectsTransactionOptions | undefined;
};

const durableObjectsPongoDriver: PongoDriver<
  PongoDb<DurableObjectsDriverType>,
  typeof dumboDriver,
  DurableObjectsDatabaseDriverOptions
> = {
  driverType: DurableObjectsDriverType,
  dumboDriver,
  databaseFactory: (options) => {
    const { databaseName, defaultSchemaName } = options;
    const ambientConnectionOptions =
      options.connectionOptions && 'connection' in options.connectionOptions
        ? options.connectionOptions
        : undefined;

    if (ambientConnectionOptions) {
      const pongoConnectionOptions = withPongoTransactionOptions(
        ambientConnectionOptions,
      );

      return PongoDatabase({
        ...options,
        transactionOptions: pongoConnectionOptions.transactionOptions,
        pool: options.pool ?? durableObjectsPool(pongoConnectionOptions),
        sqlBuilderFor: (collection) =>
          sqliteSQLBuilder(collection, options.serializer),
        databaseName,
        defaultSchemaName,
      });
    }

    const storage =
      options.storage ??
      (options.connectionOptions && 'storage' in options.connectionOptions
        ? options.connectionOptions.storage
        : undefined);

    if (!storage) {
      throw new PongoError('Durable Objects storage or connection is required');
    }

    const pongoConnectionOptions = withPongoTransactionOptions({
      ...options,
      ...options.connectionOptions,
      storage,
    });

    return PongoDatabase({
      ...options,
      transactionOptions: pongoConnectionOptions.transactionOptions,
      pool: options.pool ?? durableObjectsPool(pongoConnectionOptions),
      sqlBuilderFor: (collection) =>
        sqliteSQLBuilder(collection, options.serializer),
      databaseName,
      defaultSchemaName,
    });
  },
};

export const useDurableObjectsPongoDriver = () => {
  pongoDriverRegistry.register(
    DurableObjectsDriverType,
    durableObjectsPongoDriver,
  );
};

useDurableObjectsPongoDriver();

export { durableObjectsPongoDriver as durableObjectsDriver };
