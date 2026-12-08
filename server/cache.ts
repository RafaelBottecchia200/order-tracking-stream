import { createClient } from "redis";
import type { Snapshot } from "./domain.js";

export function startCache(url: string, onError: () => void) {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 128,
    socket: {
      connectTimeout: 900,
      reconnectStrategy: (attempt) => Math.min(2000, 100 + attempt * 150),
    },
  });
  client.on("error", onError);
  void client.connect().catch(onError);
  return client;
}

export type Cache = ReturnType<typeof startCache>;

async function budget<T>(
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, 220);
  });
  try {
    return await Promise.race([
      action(controller.signal).catch(() => undefined),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function readCache(cache: Cache, id: string) {
  return budget(async (signal) => {
    const raw = await cache
      .withCommandOptions({ abortSignal: signal })
      .hGet("order:" + id, "snapshot");
    return raw ? (JSON.parse(raw) as Snapshot) : undefined;
  });
}

export function cacheSnapshot(cache: Cache, order: Snapshot) {
  return budget((signal) =>
    cache.withCommandOptions({ abortSignal: signal }).eval(
      `
    local current = redis.call('HGET', KEYS[1], 'version')
    if not current or tonumber(current) <= tonumber(ARGV[1]) then
      redis.call('HSET', KEYS[1], 'version', ARGV[1], 'snapshot', ARGV[2])
      redis.call('EXPIRE', KEYS[1], 15)
    end
    return 1`,
      {
        keys: ["order:" + order.id],
        arguments: [String(order.version), JSON.stringify(order)],
      },
    ),
  );
}
