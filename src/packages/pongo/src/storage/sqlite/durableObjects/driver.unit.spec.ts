import { DumboError, JSONSerializer } from '@event-driven-io/dumbo';
import assert from 'node:assert';
import { describe, expect, it } from 'vitest';
import { durableObjectsDriver } from './index';

describe('Durable Objects Pongo driver', () => {
  it('exposes the Durable Objects driver identity and Dumbo driver', () => {
    expect(durableObjectsDriver.driverType).toBe('SQLite:durable-objects');
    expect(durableObjectsDriver.dumboDriver.driverType).toBe(
      'SQLite:durable-objects',
    );
  });

  it('rejects missing SQL storage and connection options', () => {
    assert.throws(
      () =>
        durableObjectsDriver.databaseFactory({
          databaseName: 'requested',
          defaultSchemaName: 'public',
          serializer: JSONSerializer,
        }),
      (error: unknown) => {
        assert.ok(DumboError.isInstanceOf(error));
        assert.strictEqual(error.errorType, 'PongoError');
        assert.strictEqual(error.errorCode, 500);
        assert.strictEqual(
          error.message,
          'Durable Objects SQL storage or connection is required',
        );
        return true;
      },
    );
  });
});
