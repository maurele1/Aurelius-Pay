import type { Log } from './log.js';

export interface OutboxEvent {
  id: string;
  topic: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

/** Delivers user notifications (push, email…). Real providers arrive with DEC-11. */
export interface NotificationConnector {
  readonly simulation: boolean;
  send(event: OutboxEvent): Promise<void>;
}

/**
 * SIMULATION: records that a notification would be sent; nothing leaves the machine. Refuses to
 * exist when APP_ENV=production (CLAUDE.md "Current stage").
 */
export class SimulatedNotificationConnector implements NotificationConnector {
  readonly simulation = true;
  readonly delivered: OutboxEvent[] = [];

  constructor(
    appEnv: string,
    private readonly log: Log,
  ) {
    if (appEnv === 'production') {
      throw new Error('SimulatedNotificationConnector must not run in production');
    }
  }

  send(event: OutboxEvent): Promise<void> {
    this.delivered.push(event);
    this.log.info('SIMULATION notification', {
      topic: event.topic,
      outbox_id: event.id,
      aggregate_id: event.aggregateId,
    });
    return Promise.resolve();
  }
}
