import type pg from 'pg';

/**
 * Runs `work` in one transaction on a client checked out from the shared pool.
 * Every hand-written transactional query uses this, so the subtle parts live
 * in one place:
 *
 * - A checked-out client emits 'error' when its connection dies (Postgres
 *   restarts, the backend is killed). The pool only listens on idle clients,
 *   and an unhandled 'error' event crashes the whole process. The failure is
 *   already reported by the rejected query, so the event is acknowledged and
 *   ignored here. (Found in M1.4 by killing a backend mid-transaction.)
 * - If ROLLBACK itself fails, the connection is unusable: release(error)
 *   destroys it instead of returning it to the pool.
 *
 * Keep `work` short and free of network I/O other than this client: no
 * transaction is held across Redis or HTTP calls (invariant 2).
 */
export async function withTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  const ignoreConnectionError = (): void => undefined;
  client.on('error', ignoreConnectionError);
  let destroy: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    const rolledBack = await client.query('ROLLBACK').then(
      () => true,
      () => false,
    );
    if (!rolledBack) destroy = error instanceof Error ? error : new Error(String(error));
    throw error;
  } finally {
    client.off('error', ignoreConnectionError);
    client.release(destroy);
  }
}
