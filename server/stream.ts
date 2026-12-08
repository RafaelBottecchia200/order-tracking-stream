import type { Response } from "express";
import type { OrderStore } from "./store.js";

export function startStream(
  response: Response,
  store: OrderStore,
  id: string,
  after: number,
  onClose: () => void,
  onError: () => void,
) {
  response.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  response.flushHeaders();
  response.write("retry: 1000\n\n");
  let cursor = after;
  let timer: NodeJS.Timeout;
  let closed = false;
  let heartbeat = Date.now();
  response.once("close", () => {
    closed = true;
    clearTimeout(timer);
    onClose();
  });
  const poll = async () => {
    if (closed) return;
    try {
      // Wait for backpressure to clear before loading another batch.
      if (!response.writableNeedDrain) {
        for (const event of await store.events(id, cursor)) {
          if (closed) return;
          const ready = response.write(
            `id: ${event.version}\nevent: order\ndata: ${JSON.stringify(event)}\n\n`,
          );
          cursor = event.version;
          if (!ready) break;
        }
        if (
          !closed &&
          !response.writableNeedDrain &&
          Date.now() - heartbeat >= 12000
        ) {
          response.write(": heartbeat\n\n");
          heartbeat = Date.now();
        }
      }
    } catch {
      onError();
    }
    if (!closed) timer = setTimeout(poll, 500);
  };
  void poll();
}
