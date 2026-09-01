import {
  dumboDatabaseDriverRegistry,
  type DumboConnectionOptions,
  type DumboDatabaseDriver,
} from '../../../core';
import {
  DefaultSQLiteMigratorOptions,
  sqliteFormatter,
  sqliteMetadata,
} from '../core';
import {
  DurableObjectsDriverType,
  type DurableObjectsConnection,
  type DurableObjectsStorage,
} from './connections';
import {
  durableObjectsPool,
  type DurableObjectsConnectionPool,
  type DurableObjectsPoolOptions,
} from './pool';

export type DurableObjectsDumboOptions = DurableObjectsPoolOptions;

export const durableObjectsDumboDriver: DumboDatabaseDriver<
  DurableObjectsConnection,
  DurableObjectsDumboOptions,
  DurableObjectsConnectionPool
> = {
  driverType: DurableObjectsDriverType,
  createPool: (options) => durableObjectsPool(options),
  sqlFormatter: sqliteFormatter,
  defaultMigratorOptions: DefaultSQLiteMigratorOptions,
  canHandle: (options) => {
    return (
      options.driverType === DurableObjectsDriverType && 'storage' in options
    );
  },
  databaseMetadata: sqliteMetadata,
};

export const useDurableObjectsDumboDriver = () => {
  dumboDatabaseDriverRegistry.register(
    DurableObjectsDriverType,
    durableObjectsDumboDriver,
  );
};

export type DurableObjectsDumboConnectionOptions = DumboConnectionOptions<
  typeof durableObjectsDumboDriver
> & { storage: DurableObjectsStorage };

useDurableObjectsDumboDriver();

export * from './connections';
export * from './errors';
export * from './formatter';
export * from './pool';
export * from './testing';
export * from './transactions';
