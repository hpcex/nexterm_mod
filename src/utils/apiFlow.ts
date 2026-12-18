// The frontend half of the flow control of streamed messages (`src-tauri/src/api/flow.rs`):
// gRPC / WebSocket events arrive in batches `{type: "batch", seq, events}` with `{type: "skipped",
// count}` where the backend left messages out; each handled batch is acknowledged by its `seq`.
// Acknowledging after the next frame (so rendering keeps up), or at once while the window is
// hidden (nothing renders then, and a stream must not be held back by a minimized window).
import type { ApiSkipped, ApiStreamBatch } from "../types/api";

/** Hands a channel message's events to `onEvent` (`onSkipped` for skipped runs); returns the batch's `seq`. */
export function unpackBatch<E>(msg: ApiStreamBatch<E> | E, onEvent: (e: E) => void, onSkipped?: (count: number) => void): number | undefined {
  const m = msg as { type?: unknown };
  if (!m || m.type !== "batch") {
    onEvent(msg as E);
    return undefined;
  }
  const batch = msg as ApiStreamBatch<E>;
  for (const e of batch.events) {
    const s = e as Partial<ApiSkipped>;
    if (s && s.type === "skipped" && typeof s.count === "number") onSkipped?.(s.count);
    else onEvent(e as E);
  }
  return batch.seq;
}

export interface Acker {
  /** A batch up to `seq` was handled. */
  saw: (seq: number) => void;
  /** The stream's id is known (acknowledgements wait for it). */
  bind: (id: string) => void;
}

export type Scheduler = (fn: () => void) => void;

/** After the next frame, or soon when no frame comes; at once while the window is hidden. */
export const afterFrame: Scheduler = (fn) => {
  if (typeof document === "undefined" || document.hidden || typeof requestAnimationFrame !== "function") {
    fn();
    return;
  }
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    fn();
  };
  requestAnimationFrame(run);
  setTimeout(run, 250);
};

/** Acknowledges the highest `seq` seen, at most once per scheduled turn. */
export function createAcker(ack: (id: string, seq: number) => void, schedule: Scheduler = afterFrame, id?: string): Acker {
  let bound = id ?? null;
  let latest = 0;
  let acked = 0;
  let pending = false;
  const fire = () => {
    pending = false;
    if (bound !== null && latest > acked) {
      acked = latest;
      ack(bound, latest);
    }
  };
  return {
    saw: (seq) => {
      if (seq > latest) latest = seq;
      if (!pending) {
        pending = true;
        schedule(fire);
      }
    },
    bind: (i) => {
      bound = i;
      fire();
    },
  };
}
