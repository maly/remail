import type { EventBus, ServerEvent } from './types.ts';

// In-process pub/sub for SSE invalidations. Delivery is synchronous; a failing
// listener never breaks the emitter or the other listeners.
export function createEventBus(onListenerError: (e: unknown) => void = () => {}): EventBus {
  const listeners = new Set<(e: ServerEvent) => void>();
  return {
    emit(e) {
      for (const fn of [...listeners]) {
        try {
          fn(e);
        } catch (err) {
          onListenerError(err);
        }
      }
    },
    on(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}
