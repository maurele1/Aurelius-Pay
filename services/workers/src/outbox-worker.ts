import type pg from 'pg';
import type { Log } from './log.js';
import type { NotificationConnector, OutboxEvent } from './notification.connector.js';

export interface OutboxOptions {
  batchSize: number;
  /** Retry delay after a failed delivery: base × 2^(attempts-1), capped. */
  retryBaseSeconds: number;
  retryMaxSeconds: number;
}

export const DEFAULT_OUTBOX_OPTIONS: OutboxOptions = {
  batchSize: 50,
  retryBaseSeconds: 5,
  retryMaxSeconds: 3600,
};

/**
 * Delivers one batch of pending outbox events (spec ch. 19). Several workers can run at once:
 * rows are claimed with FOR UPDATE SKIP LOCKED. A failed delivery is retried later and never
 * touches the payment that produced it (spec ch. 7: a failed notification does not undo a payment).
 * Returns the number of events delivered.
 */
export async function processOutboxBatch(
  pool: pg.Pool,
  connector: NotificationConnector,
  log: Log,
  options: OutboxOptions = DEFAULT_OUTBOX_OPTIONS,
): Promise<number> {
  const client = await pool.connect();
  let delivered = 0;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{
      id: string;
      topic: string;
      aggregate_type: string;
      aggregate_id: string;
      payload: Record<string, unknown>;
      attempts: number;
    }>(
      `SELECT id, topic, aggregate_type, aggregate_id, payload, attempts FROM app.outbox_events
        WHERE processed_at IS NULL AND available_at <= now()
        ORDER BY available_at, id
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [options.batchSize],
    );
    for (const row of rows) {
      const event: OutboxEvent = {
        id: row.id,
        topic: row.topic,
        aggregateType: row.aggregate_type,
        aggregateId: row.aggregate_id,
        payload: row.payload,
      };
      try {
        await connector.send(event);
        await client.query(
          'UPDATE app.outbox_events SET processed_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1',
          [row.id],
        );
        delivered += 1;
      } catch (err) {
        const attempts = row.attempts + 1;
        const delay = Math.min(
          options.retryMaxSeconds,
          options.retryBaseSeconds * 2 ** Math.min(attempts - 1, 20),
        );
        // Only the error class: a provider message could echo personal data.
        const errorName = err instanceof Error ? err.name : 'Error';
        await client.query(
          `UPDATE app.outbox_events
              SET attempts = $2, last_error = $3, available_at = now() + make_interval(secs => $4)
            WHERE id = $1`,
          [row.id, attempts, errorName.slice(0, 200), delay],
        );
        log.warn('notification delivery failed; will retry', { outbox_id: row.id, attempts });
      }
    }
    await client.query('COMMIT');
    return delivered;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
