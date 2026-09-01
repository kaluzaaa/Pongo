import type { DurableObjectStorage } from '@cloudflare/workers-types';
import type { DurableObjectsConnection } from '@event-driven-io/dumbo/cloudflare';
import { describe, expectTypeOf, it } from 'vitest';
import type { ExtractPongoDriverOptions } from '../../../core';
import type { durableObjectsDriver } from './index';

type DurableObjectsPongoDriverOptions = ExtractPongoDriverOptions<
  typeof durableObjectsDriver
>;

describe('typing the Durable Objects Pongo driver options', () => {
  it('allows an ambient connection without a storage option', () => {
    expectTypeOf<{
      driverType: 'SQLite:durable-objects';
      connectionOptions: { connection: DurableObjectsConnection };
    }>().toExtend<DurableObjectsPongoDriverOptions>();
  });

  it('allows a storage for a driver-created connection', () => {
    expectTypeOf<{
      driverType: 'SQLite:durable-objects';
      connectionOptions: { storage: DurableObjectStorage };
    }>().toExtend<DurableObjectsPongoDriverOptions>();
  });
});
