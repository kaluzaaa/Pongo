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
  type DurableObjectsSqlStorageLike,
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
    return options.driverType === DurableObjectsDriverType && 'sql' in options;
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
> & { sql: DurableObjectsSqlStorageLike };

useDurableObjectsDumboDriver();

export * from './connections';
export * from './errors';
export * from './execute';
export * from './formatter';
export * from './pool';
export * from './transactions';
