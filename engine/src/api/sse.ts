import type { ServerResponse } from 'node:http';
import type { EditionQueries, EventBus, ServerEvent, StatusDto } from '../types.ts';

// Server-Sent Events (architecture §12): invalidations with a small payload only, never message text or codes. The
// UI keeps no state that REST cannot restore: after every (re)connect it reloads /api/status, the editions and the
// authentication messages. Every frame is a named event (`event: <type>`, `data: <payload JSON>`).
//
// WP5 emits build, edition_published, editions_expired and auth_message; the saved-items service emits saved_changed. The `status` event is emitted here by the
// status publisher: after any other event (debounced) and on a short interval, but only when the status changed
// (pending counts after a sync, account state, budget, active build …).

export const HEARTBEAT_MS = 25_000;
export const STATUS_INTERVAL_MS = 5_000;
export const STATUS_DEBOUNCE_MS = 100;

// Explicit allow-list of payload fields per event type: whatever a producer puts on the bus, only these leave the server.
export function ssePayload(e: ServerEvent): unknown {
  switch (e.type) {
    case 'status': return e.data;
    case 'build': {
      const { id, status, phase, failReason } = e.data;
      return failReason ? { id, status, phase, failReason } : { id, status, phase };
    }
    case 'edition_published': return { id: e.data.id, publishedAt: e.data.publishedAt };
    case 'auth_message': return { account: e.data.account, gmailId: e.data.gmailId, receivedAt: e.data.receivedAt };
    case 'editions_expired': return { ids: e.data.ids.filter((x) => Number.isInteger(x)) };
    case 'saved_changed': {
      const { editionId, itemId, saved } = e.data;
      return Number.isInteger(editionId) && typeof itemId === 'string' && /^[a-z_]{1,16}.[0-9]{1,4}$/.test(itemId)
        ? { editionId, itemId, saved: saved === true } : null;
    }
    case 'research_changed': {
      const { editionId, itemId, status } = e.data;
      return Number.isInteger(editionId) && typeof itemId === 'string' && /^[a-z_]{1,16}.[0-9]{1,4}$/.test(itemId)
        && /^(queued|running|ok|failed|cancelled|interrupted|deleted)$/.test(String(status))
        ? { editionId, itemId, status } : null;
    }
    case 'done_changed': {
      const { editionId, itemId, status } = e.data;
      return Number.isInteger(editionId) && typeof itemId === 'string' && /^[a-z_]{1,16}.[0-9]{1,4}$/.test(itemId)
        && /^(archiving|done|partial|restoring|undo_partial|undone)$/.test(String(status))
        ? { editionId, itemId, status } : null;
    }
    // V0.2 "Kalibrace redakce": invalidation only, the UI reloads GET /api/policy.
    case 'policy_changed': {
      const { what } = e.data;
      return /^(analysis|proposal|version|feedback)$/.test(String(what)) ? { what } : null;
    }
    default: return null;
  }
}

export function sseFrame(e: ServerEvent): string | null {
  const data = ssePayload(e);
  return data === null ? null : `event: ${e.type}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface SseHub {
  attach(res: ServerResponse): void;
  clients(): number;
  close(): void;                           // ends every stream (shutdown)
}

export function createSseHub(o: { events: EventBus; status: () => StatusDto; heartbeatMs?: number;
  onError?(e: unknown): void }): SseHub {
  const clients = new Set<ServerResponse>();
  const heartbeatMs = o.heartbeatMs ?? HEARTBEAT_MS;

  const send = (res: ServerResponse, chunk: string) => {
    try {
      res.write(chunk);
    } catch (e) {
      clients.delete(res);
      o.onError?.(e);
    }
  };

  const off = o.events.on((e) => {
    const frame = sseFrame(e);
    if (frame) for (const res of [...clients]) send(res, frame);
  });

  const beat = setInterval(() => {
    for (const res of [...clients]) send(res, ': ping\n\n');
  }, heartbeatMs);
  beat.unref();

  return {
    attach(res) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      clients.add(res);
      res.on('close', () => clients.delete(res));
      send(res, 'retry: 3000\n\n');
      // The current status right away, so a reconnecting client is consistent even before its REST reload finishes.
      try {
        send(res, sseFrame({ type: 'status', data: o.status() })!);
      } catch (e) {
        o.onError?.(e);
      }
    },
    clients: () => clients.size,
    close() {
      off();
      clearInterval(beat);
      for (const res of clients) {
        try { res.end(); } catch { /* already closed */ }
      }
      clients.clear();
    },
  };
}

// Emits `status` on the bus when the status changed: debounced after any other event and on an interval (sync results
// do not raise events of their own). serverNow is ignored in the comparison.
export interface StatusPublisher { check(): void; stop(): void }

export function createStatusPublisher(o: { events: EventBus; queries: Pick<EditionQueries, 'status'>;
  intervalMs?: number; debounceMs?: number; onError?(e: unknown): void }): StatusPublisher {
  let last: string | null = null;
  let pending: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  function check(): void {
    if (stopped) return;
    try {
      const s = o.queries.status();
      const { serverNow: _now, ...rest } = s;
      const key = JSON.stringify(rest);
      if (key === last) return;
      last = key;
      o.events.emit({ type: 'status', data: s });
    } catch (e) {
      o.onError?.(e);
    }
  }

  const off = o.events.on((e) => {
    if (e.type === 'status' || stopped || pending) return;
    pending = setTimeout(() => {
      pending = null;
      check();
    }, o.debounceMs ?? STATUS_DEBOUNCE_MS);
    pending.unref();
  });
  const timer = setInterval(check, o.intervalMs ?? STATUS_INTERVAL_MS);
  timer.unref();
  // Baseline without emitting: clients get the status on connect.
  try {
    const { serverNow: _now, ...rest } = o.queries.status();
    last = JSON.stringify(rest);
  } catch (e) {
    o.onError?.(e);
  }

  return {
    check,
    stop() {
      stopped = true;
      off();
      clearInterval(timer);
      if (pending) clearTimeout(pending);
      pending = null;
    },
  };
}
