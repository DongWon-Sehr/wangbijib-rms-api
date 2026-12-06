import { EventEmitter } from 'node:events';

export type AppEventType =
  | 'RESERVATION_CHANGED'
  | 'PAYMENT_CHANGED'
  | 'NOTIFICATION_CHANGED'
  | 'SLOT_CHANGED'
  | 'USER_APPROVAL_CHANGED'
  /** Internal only (never sent to SSE clients): makes open streams re-check their session. */
  | 'SESSION_REVOKED';

export interface AppEventPayload {
  type: AppEventType;
  branchId?: string | null;
  reservationId?: string | null;
  changeType?: 'CREATED' | 'UPDATED' | 'CANCELLED';
  occurredAt: string;
}

export class AppEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  emit(event: AppEventPayload): void {
    this.emitter.emit('event', event);
  }

  subscribe(handler: (event: AppEventPayload) => void): () => void {
    this.emitter.on('event', handler);
    return () => {
      this.emitter.off('event', handler);
    };
  }
}
