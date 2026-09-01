import assert from 'assert';
import { describe, it } from 'vitest';
import {
  CheckViolationError,
  ConnectionError,
  DataError,
  DeadlockError,
  DumboError,
  ForeignKeyViolationError,
  InsufficientResourcesError,
  IntegrityConstraintViolationError,
  InvalidOperationError,
  LockNotAvailableError,
  NotNullViolationError,
  SerializationError,
  SystemError,
  TransientDatabaseError,
  UniqueConstraintError,
} from '../../../../core/errors';
import { mapDurableObjectsError } from './errorMapper';

/**
 * Creates a plain Error matching the shape thrown by workerd's SQL storage.
 * Durable Objects errors have **no `code` property** — all information is in
 * the message, which ends with `: SQLITE_<CODE>` and an optional extended code.
 */
const durableObjectsError = (message: string): Error => new Error(message);

describe('mapDurableObjectsError', () => {
  describe('returns DumboError(500) for unrecognized errors', () => {
    it('returns DumboError(500) for a plain Error without SQLite content', () => {
      const result = mapDurableObjectsError(new Error('plain error'));
      assert.ok(result instanceof DumboError);
      assert.ok(DumboError.isInstanceOf(result));
      assert.strictEqual(result.errorCode, 500);
    });

    it('returns DumboError(500) for a non-Error value', () => {
      for (const value of ['string', 42, null, undefined]) {
        const result = mapDurableObjectsError(value);
        assert.ok(result instanceof DumboError);
        assert.ok(DumboError.isInstanceOf(result));
        assert.strictEqual(result.errorCode, 500);
      }
    });

    it('returns DumboError(500) for an error with unrelated message', () => {
      const result = mapDurableObjectsError(
        new Error('Something completely unrelated happened'),
      );
      assert.ok(result instanceof DumboError);
      assert.ok(DumboError.isInstanceOf(result));
      assert.strictEqual(result.errorCode, 500);
    });
  });

  describe('constraint violations', () => {
    it('maps UNIQUE constraint to UniqueConstraintError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'UNIQUE constraint failed: users.email: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)',
        ),
      );
      assert.ok(result instanceof UniqueConstraintError);
      assert.ok(result instanceof IntegrityConstraintViolationError);
      assert.ok(result instanceof DumboError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: UniqueConstraintError.ErrorType,
        }),
      );
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorCode: IntegrityConstraintViolationError.ErrorCode,
        }),
      );
    });

    it('maps PRIMARY KEY constraint to UniqueConstraintError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'UNIQUE constraint failed: rl.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)',
        ),
      );
      assert.ok(result instanceof UniqueConstraintError);
      assert.ok(result instanceof IntegrityConstraintViolationError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: UniqueConstraintError.ErrorType,
        }),
      );
    });

    it('maps FOREIGN KEY constraint to ForeignKeyViolationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)',
        ),
      );
      assert.ok(result instanceof ForeignKeyViolationError);
      assert.ok(result instanceof IntegrityConstraintViolationError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: ForeignKeyViolationError.ErrorType,
        }),
      );
    });

    it('maps NOT NULL constraint to NotNullViolationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'NOT NULL constraint failed: t.value: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)',
        ),
      );
      assert.ok(result instanceof NotNullViolationError);
      assert.ok(result instanceof IntegrityConstraintViolationError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: NotNullViolationError.ErrorType,
        }),
      );
    });

    it('maps CHECK constraint to CheckViolationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'CHECK constraint failed: value > 0: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)',
        ),
      );
      assert.ok(result instanceof CheckViolationError);
      assert.ok(result instanceof IntegrityConstraintViolationError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: CheckViolationError.ErrorType,
        }),
      );
    });

    it('maps generic constraint to IntegrityConstraintViolationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('constraint failed: SQLITE_CONSTRAINT'),
      );
      assert.ok(result instanceof IntegrityConstraintViolationError);
      assert.ok(result instanceof DumboError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: IntegrityConstraintViolationError.ErrorType,
        }),
      );
    });
  });

  describe('Durable Objects platform errors', () => {
    it('maps the SQL transaction guidance message to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          "To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements. The JavaScript API is safer because it will automatically roll back on exceptions, and because it interacts correctly with Durable Objects' automatic atomic write coalescing.",
        ),
      );
      assert.ok(result instanceof InvalidOperationError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: InvalidOperationError.ErrorType,
        }),
      );
      assert.strictEqual(result.errorCode, 400);
    });

    it('maps a reset object to ConnectionError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'A call to blockConcurrencyWhile() in a Durable Object waited for too long. The call was canceled and the Durable Object was reset.',
        ),
      );
      assert.ok(result instanceof ConnectionError);
      assert.ok(result instanceof TransientDatabaseError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: ConnectionError.ErrorType,
        }),
      );
    });

    it('maps a storage operation timeout to ConnectionError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'Durable Object storage operation exceeded timeout',
        ),
      );
      assert.ok(result instanceof ConnectionError);
      assert.ok(result instanceof TransientDatabaseError);
    });

    it('maps memory limit to InsufficientResourcesError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'Memory limit would be exceeded by this operation.',
        ),
      );
      assert.ok(result instanceof InsufficientResourcesError);
      assert.ok(result instanceof TransientDatabaseError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: InsufficientResourcesError.ErrorType,
        }),
      );
    });

    it('maps an object over its memory limit to InsufficientResourcesError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'Durable Object exceeded its memory limit and was reset.',
        ),
      );
      assert.ok(result instanceof InsufficientResourcesError);
      assert.ok(result instanceof TransientDatabaseError);
    });
  });

  describe('embedded SQLITE_* codes', () => {
    it('maps SQLITE_BUSY to LockNotAvailableError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('database is locked: SQLITE_BUSY'),
      );
      assert.ok(result instanceof LockNotAvailableError);
      assert.ok(result instanceof TransientDatabaseError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: LockNotAvailableError.ErrorType,
        }),
      );
    });

    it('maps SQLITE_LOCKED to DeadlockError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('database table is locked: SQLITE_LOCKED'),
      );
      assert.ok(result instanceof DeadlockError);
      assert.ok(result instanceof TransientDatabaseError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: DeadlockError.ErrorType,
        }),
      );
    });

    it('maps SQLITE_CANTOPEN to ConnectionError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('unable to open database file: SQLITE_CANTOPEN'),
      );
      assert.ok(result instanceof ConnectionError);
      assert.ok(result instanceof TransientDatabaseError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: ConnectionError.ErrorType,
        }),
      );
    });

    it('maps SQLITE_NOMEM to InsufficientResourcesError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('out of memory: SQLITE_NOMEM'),
      );
      assert.ok(result instanceof InsufficientResourcesError);
      assert.ok(result instanceof TransientDatabaseError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: InsufficientResourcesError.ErrorType,
        }),
      );
    });

    it('maps SQLITE_IOERR to SystemError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('disk I/O error: SQLITE_IOERR'),
      );
      assert.ok(result instanceof SystemError);
      assert.ok(result instanceof TransientDatabaseError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: SystemError.ErrorType,
        }),
      );
    });

    it('maps SQLITE_CORRUPT to SystemError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('database disk image is malformed: SQLITE_CORRUPT'),
      );
      assert.ok(result instanceof SystemError);
      assert.ok(result instanceof TransientDatabaseError);
    });

    it('maps SQLITE_TOOBIG to DataError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('string or blob too big: SQLITE_TOOBIG'),
      );
      assert.ok(result instanceof DataError);
      assert.ok(
        DumboError.isInstanceOf(result, { errorType: DataError.ErrorType }),
      );
      assert.strictEqual(result.errorCode, 400);
    });

    it('maps SQLITE_MISMATCH to DataError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('datatype mismatch: SQLITE_MISMATCH'),
      );
      assert.ok(result instanceof DataError);
    });

    it('maps SQLITE_RANGE to DataError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('column index out of range: SQLITE_RANGE'),
      );
      assert.ok(result instanceof DataError);
    });

    it('maps SQLITE_ERROR to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('no such table: missing: SQLITE_ERROR'),
      );
      assert.ok(result instanceof InvalidOperationError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: InvalidOperationError.ErrorType,
        }),
      );
      assert.strictEqual(result.errorCode, 400);
    });

    it('maps a syntax error to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'near "SELEC": syntax error at offset 0: SQLITE_ERROR',
        ),
      );
      assert.ok(result instanceof InvalidOperationError);
    });

    it('falls back to InvalidOperationError for an unknown SQLITE code', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('some notice: SQLITE_NOTICE'),
      );
      assert.ok(result instanceof InvalidOperationError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: InvalidOperationError.ErrorType,
        }),
      );
    });

    it('maps SQLITE_READONLY to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'attempt to write a readonly database: SQLITE_READONLY',
        ),
      );
      assert.ok(result instanceof InvalidOperationError);
    });

    it('maps SQLITE_AUTH to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('not authorized: SQLITE_AUTH'),
      );
      assert.ok(result instanceof InvalidOperationError);
    });

    it('maps an unauthorized function to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'not authorized to use function: sqlite_version at offset 7: SQLITE_ERROR',
        ),
      );
      assert.ok(result instanceof InvalidOperationError);
    });

    it('maps SQLITE_PERM to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('access permission denied: SQLITE_PERM'),
      );
      assert.ok(result instanceof InvalidOperationError);
    });

    it('maps SQLITE_SCHEMA to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('database schema has changed: SQLITE_SCHEMA'),
      );
      assert.ok(result instanceof InvalidOperationError);
    });

    it('maps SQLITE_ABORT to SerializationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('callback requested query abort: SQLITE_ABORT'),
      );
      assert.ok(result instanceof SerializationError);
      assert.ok(result instanceof TransientDatabaseError);
      assert.ok(
        DumboError.isInstanceOf(result, {
          errorType: SerializationError.ErrorType,
        }),
      );
    });

    it('maps SQLITE_INTERRUPT to SerializationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('interrupted: SQLITE_INTERRUPT'),
      );
      assert.ok(result instanceof SerializationError);
      assert.ok(result instanceof TransientDatabaseError);
    });

    it('maps SQLITE_FULL to InsufficientResourcesError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('database or disk is full: SQLITE_FULL'),
      );
      assert.ok(result instanceof InsufficientResourcesError);
      assert.ok(result instanceof TransientDatabaseError);
    });

    it('maps SQLITE_PROTOCOL to LockNotAvailableError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('locking protocol: SQLITE_PROTOCOL'),
      );
      assert.ok(result instanceof LockNotAvailableError);
      assert.ok(result instanceof TransientDatabaseError);
    });

    it('maps SQLITE_NOTADB to ConnectionError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('file is not a database: SQLITE_NOTADB'),
      );
      assert.ok(result instanceof ConnectionError);
      assert.ok(result instanceof TransientDatabaseError);
    });

    it('maps SQLITE_INTERNAL to SystemError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('internal error: SQLITE_INTERNAL'),
      );
      assert.ok(result instanceof SystemError);
    });

    it('maps SQLITE_NOLFS to SystemError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError('large file support is disabled: SQLITE_NOLFS'),
      );
      assert.ok(result instanceof SystemError);
    });

    it('maps SQLITE_MISUSE to InvalidOperationError', () => {
      const result = mapDurableObjectsError(
        durableObjectsError(
          'library routine called out of sequence: SQLITE_MISUSE',
        ),
      );
      assert.ok(result instanceof InvalidOperationError);
    });
  });

  describe('preserves inner error', () => {
    it('sets innerError to original error', () => {
      const original = durableObjectsError(
        'UNIQUE constraint failed: users.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)',
      );
      const result = mapDurableObjectsError(original);
      assert.ok(result instanceof DumboError);
      assert.ok(DumboError.isInstanceOf(result));
      assert.strictEqual(result.innerError, original);
      assert.strictEqual(result.cause, original);
    });

    it('preserves original error message', () => {
      const msg =
        'UNIQUE constraint failed: users.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)';
      const result = mapDurableObjectsError(durableObjectsError(msg));
      assert.ok(result);
      assert.strictEqual(result.message, msg);
    });
  });

  describe('DumboError passthrough', () => {
    it('returns the same DumboError if error is already a DumboError', () => {
      const original = new UniqueConstraintError('already mapped');
      const result = mapDurableObjectsError(original);
      assert.strictEqual(result, original);
    });

    it('returns the same IntegrityConstraintViolationError', () => {
      const original = new IntegrityConstraintViolationError('already mapped');
      const result = mapDurableObjectsError(original);
      assert.strictEqual(result, original);
    });

    it('returns the same generic DumboError', () => {
      const original = new DumboError({
        errorCode: 409,
        message: 'already mapped',
      });
      const result = mapDurableObjectsError(original);
      assert.strictEqual(result, original);
    });

    it('returns the same custom DumboError', () => {
      const original = new CustomDumboError('dunno!');
      const result = mapDurableObjectsError(original);
      assert.strictEqual(result, original);
    });
  });
});

export class CustomDumboError extends DumboError {
  constructor(reason: string) {
    super({
      errorCode: 409,
      message: `CUSTOM ERROR: ${reason}`,
    });
    this.name = 'CustomDumboError';

    Object.setPrototypeOf(this, CustomDumboError.prototype);
  }
}
