/**
 * The database service is not there for a moment: a restart, a handover to a new revision, or a cold start behind the
 * ingress (502/503/504, a reset or refused connection, a closed stream). The libSQL client does not retry; the caller
 * gets StoreUnavailableError, which the server answers with 503 and `Retry-After` (apps/server/src/app.ts), as it does
 * for a copy that is not the writer with the file store.
 *
 * The shapes (@libsql/client 0.18 on Bun): a reset is an Error with code ECONNRESET, a refused connection one with
 * code ConnectionRefused; a gateway status is a LibsqlError (SERVER_ERROR) whose cause, an HttpServerError, has
 * `status`. Thus the check walks the causes.
 */
export class StoreUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds = 1,
  ) {
    super(message);
    this.name = "StoreUnavailableError";
  }
}

const UNAVAILABLE_STATUS = new Set([502, 503, 504]);
const UNAVAILABLE_TEXT =
  /ECONNRESET|ECONNREFUSED|ConnectionRefused|socket connection was closed|HTTP status 50[234]|STREAM_EXPIRED|stream .*closed/i;

/** The error as StoreUnavailableError when the service is not reachable now; any other error as it is. */
export function unavailable(error: unknown): unknown {
  if (error instanceof StoreUnavailableError) return error;
  const seen = new Set<unknown>();
  for (let current = error; typeof current === "object" && current !== null && !seen.has(current); ) {
    seen.add(current);
    const e = current as { code?: unknown; message?: unknown; cause?: unknown; status?: unknown };
    const text = `${String(e.code ?? "")} ${String(e.message ?? "")}`;
    if (UNAVAILABLE_STATUS.has(Number(e.status)) || UNAVAILABLE_TEXT.test(text)) {
      return new StoreUnavailableError(`the database is not available now: ${String(e.message ?? error)}`);
    }
    current = e.cause;
  }
  return error;
}

export async function guard<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw unavailable(error);
  }
}
