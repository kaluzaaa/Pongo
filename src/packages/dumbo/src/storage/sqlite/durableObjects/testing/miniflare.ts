import type { DurableObjectsStorage } from '../connections/durableObjectsStorage';
import { durableObjectsStorageRelay } from './relay';
import {
  remoteDurableObjectsStorage,
  type DurableObjectsTestStub,
} from './remoteStorage';
import { durableObjectsTestWorkerScript } from './workerScript';

type DurableObjectsTestNamespace = {
  idFromName: (name: string) => unknown;
  get: (id: unknown) => DurableObjectsTestStub;
};

export type DurableObjectsMiniflareInstance = {
  getDurableObjectNamespace: (name: string) => Promise<unknown>;
  dispose: () => Promise<void>;
};

/** Structural view of the `Miniflare` class, so this module never imports it. */
export type DurableObjectsMiniflareConstructor = new (
  options: Record<string, unknown>,
) => DurableObjectsMiniflareInstance;

export type DurableObjectsMiniflareOptions = {
  compatibilityDate?: string;
  objectName?: string;
};

export type DurableObjectsMiniflareEnvironment = {
  storage: DurableObjectsStorage;
  dispose: () => Promise<void>;
};

export const durableObjectsMiniflare = async (
  Miniflare: DurableObjectsMiniflareConstructor,
  options?: DurableObjectsMiniflareOptions,
): Promise<DurableObjectsMiniflareEnvironment> => {
  const relay = durableObjectsStorageRelay();

  const miniflare = new Miniflare({
    modules: true,
    script: durableObjectsTestWorkerScript,
    compatibilityDate: options?.compatibilityDate ?? '2026-07-01',
    durableObjects: {
      DB: { className: 'DumboDurableObject', useSQLite: true },
    },
    serviceBindings: { RELAY: relay.handler },
  });

  const namespace = (await miniflare.getDurableObjectNamespace(
    'DB',
  )) as DurableObjectsTestNamespace;
  const stub = namespace.get(
    namespace.idFromName(options?.objectName ?? 'dumbo'),
  );

  return {
    storage: remoteDurableObjectsStorage({ stub, relay }),
    dispose: () => miniflare.dispose(),
  };
};
