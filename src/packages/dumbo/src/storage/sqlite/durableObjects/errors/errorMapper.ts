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
  UniqueConstraintError,
} from '../../../../core/errors';

const getErrorMessage = (error: unknown): string | undefined =>
  error instanceof Error ? error.message : undefined;

const asError = (error: unknown): Error | undefined =>
  error instanceof Error ? error : undefined;

/**
 * Determines the constraint subtype from the error message.
 *
 * workerd embeds the SQLite constraint detail in the message string, e.g.:
 *   "UNIQUE constraint failed: users.email: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)"
 *   "FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)"
 */
const mapConstraintError = (
  message: string | undefined,
  innerError: Error | undefined,
): DumboError => {
  const upperMessage = message?.toUpperCase() ?? '';

  if (upperMessage.includes('UNIQUE') || upperMessage.includes('PRIMARY KEY'))
    return new UniqueConstraintError(message, innerError);

  if (upperMessage.includes('FOREIGN KEY'))
    return new ForeignKeyViolationError(message, innerError);

  if (upperMessage.includes('NOT NULL'))
    return new NotNullViolationError(message, innerError);

  if (upperMessage.includes('CHECK'))
    return new CheckViolationError(message, innerError);

  return new IntegrityConstraintViolationError(message, innerError);
};

const isConstraintMessage = (upper: string): boolean =>
  upper.includes('CONSTRAINT') ||
  upper.includes('UNIQUE') ||
  upper.includes('PRIMARY KEY') ||
  upper.includes('FOREIGN KEY') ||
  upper.includes('NOT NULL');

/** Extracts the first `SQLITE_<CODE>` token from a message string. */
const SQLITE_CODE_RE = /SQLITE_([A-Z]+)/;

const extractEmbeddedSqliteCode = (message: string): string | undefined => {
  const match = SQLITE_CODE_RE.exec(message);
  return match ? `SQLITE_${match[1]}` : undefined;
};

/**
 * Maps a `SQLITE_*` code found in the workerd message to a DumboError.
 *
 * Durable Objects append the SQLite result code to the message, e.g.:
 *   "database is locked: SQLITE_BUSY"
 *   "no such table: missing: SQLITE_ERROR"
 *
 * See https://www.sqlite.org/rescode.html for the full code list.
 */
const mapEmbeddedSqliteCode = (
  code: string,
  message: string | undefined,
  innerError: Error | undefined,
): DumboError | undefined => {
  switch (code) {
    case 'SQLITE_CONSTRAINT':
      return mapConstraintError(message, innerError);
    case 'SQLITE_BUSY':
      return new LockNotAvailableError(message, innerError);
    case 'SQLITE_LOCKED':
      return new DeadlockError(message, innerError);
    case 'SQLITE_PROTOCOL':
      return new LockNotAvailableError(message, innerError);
    case 'SQLITE_CANTOPEN':
      return new ConnectionError(message, innerError);
    case 'SQLITE_NOTADB':
      return new ConnectionError(message, innerError);
    case 'SQLITE_NOMEM':
      return new InsufficientResourcesError(message, innerError);
    case 'SQLITE_FULL':
      return new InsufficientResourcesError(message, innerError);
    case 'SQLITE_IOERR':
      return new SystemError(message, innerError);
    case 'SQLITE_CORRUPT':
      return new SystemError(message, innerError);
    case 'SQLITE_INTERNAL':
      return new SystemError(message, innerError);
    case 'SQLITE_NOLFS':
      return new SystemError(message, innerError);
    case 'SQLITE_TOOBIG':
      return new DataError(message, innerError);
    case 'SQLITE_MISMATCH':
      return new DataError(message, innerError);
    case 'SQLITE_RANGE':
      return new DataError(message, innerError);
    case 'SQLITE_ERROR':
      return new InvalidOperationError(message, innerError);
    case 'SQLITE_READONLY':
      return new InvalidOperationError(message, innerError);
    case 'SQLITE_MISUSE':
      return new InvalidOperationError(message, innerError);
    case 'SQLITE_AUTH':
      return new InvalidOperationError(message, innerError);
    case 'SQLITE_PERM':
      return new InvalidOperationError(message, innerError);
    case 'SQLITE_SCHEMA':
      return new InvalidOperationError(message, innerError);
    case 'SQLITE_ABORT':
      return new SerializationError(message, innerError);
    case 'SQLITE_INTERRUPT':
      return new SerializationError(message, innerError);
  }
  return undefined;
};

/**
 * Maps a Cloudflare Durable Objects (workerd) error to a typed DumboError.
 *
 * Like D1, workerd throws **plain `Error` objects** with no `code` property.
 * All error information is embedded in `error.message`. SQL failures end with
 * the SQLite result code and an optional extended code:
 *
 * ```
 * UNIQUE constraint failed: rl.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)
 * near "SELEC": syntax error at offset 0: SQLITE_ERROR
 * not authorized: SQLITE_AUTH
 * ```
 *
 * The platform also reports object-level failures with plain prose, checked
 * before the SQL codes:
 *   - the `state.storage.transaction()` guidance for SQL `BEGIN` / `SAVEPOINT`
 *   - "A call to blockConcurrencyWhile() ... waited for too long ... reset."
 *   - "Durable Object storage operation exceeded timeout"
 *   - memory limit messages
 *
 * Reference:
 *   - https://developers.cloudflare.com/durable-objects/api/storage-api/
 *   - https://github.com/cloudflare/workerd (src/workerd/api/actor-state.c++)
 *
 * Falls back to a generic DumboError (500) for an unrecognized message.
 */
export const mapDurableObjectsError = (error: unknown): DumboError => {
  if (DumboError.isInstanceOf<DumboError>(error)) return error;

  const message = getErrorMessage(error);
  if (!message)
    return new DumboError({
      errorCode: 500,
      message: error instanceof Error ? error.message : String(error),
      innerError: asError(error),
    });

  const innerError = asError(error);
  const upper = message.toUpperCase();

  // Platform messages are checked first: they carry no SQLite code, and some
  // (e.g. the transaction guidance) mention SQL keywords with other semantics.
  if (
    message.startsWith(
      'To execute a transaction, please use the state.storage.transaction()',
    )
  )
    return new InvalidOperationError(message, innerError);

  if (
    (upper.includes('BLOCKCONCURRENCYWHILE()') &&
      upper.includes('WAITED FOR TOO LONG')) ||
    upper.includes('DURABLE OBJECT RESET') ||
    upper.includes('DURABLE OBJECT STORAGE OPERATION EXCEEDED TIMEOUT')
  )
    return new ConnectionError(message, innerError);

  if (
    upper.includes('EXCEEDED ITS MEMORY LIMIT') ||
    upper.includes('MEMORY LIMIT WOULD BE EXCEEDED')
  )
    return new InsufficientResourcesError(message, innerError);

  if (isConstraintMessage(upper)) {
    return mapConstraintError(message, innerError);
  }

  const embeddedCode = extractEmbeddedSqliteCode(message);
  if (embeddedCode) {
    // A SQLite result code marks a statement-level failure; an unknown code is
    // still an invalid operation, like D1's `D1_ERROR` fallback.
    return (
      mapEmbeddedSqliteCode(embeddedCode, message, innerError) ??
      new InvalidOperationError(message, innerError)
    );
  }

  return new DumboError({
    errorCode: 500,
    message,
    innerError,
  });
};
