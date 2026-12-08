import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, Wait } from "testcontainers";
import { createClient } from "redis";
import type { OrderEvent, Stage } from "../server/domain.js";

test(
  "HTTP ingestion, SSE replay, concurrent duplicates and Redis fallback",
  { timeout: 180_000 },
  async (t) => {
    const cleanup: Array<() => unknown> = [];
    t.after(async () => {
      for (const dispose of cleanup.reverse()) await dispose();
    });
    let database = process.env.TEST_DATABASE_URL;
    let redisUrl = process.env.TEST_REDIS_URL;
    if (!database || !redisUrl) {
      const postgres = await new PostgreSqlContainer(
        "postgres:17-alpine",
      ).start();
      cleanup.push(() => postgres.stop());
      const redis = await new GenericContainer("redis:8-alpine")
        .withExposedPorts(6379)
        .withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
        .start();
      cleanup.push(() => redis.stop());
      database = postgres.getConnectionUri();
      redisUrl = `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`;
    }

    const app = spawn(process.execPath, ["build/server/main.js"], {
      env: {
        ...process.env,
        DATABASE_URL: database,
        REDIS_URL: redisUrl,
        PORT: "0",
        HOST: "127.0.0.1",
      },
    });
    cleanup.push(async () => {
      if (app.exitCode === null && app.signalCode === null) {
        app.kill();
        await once(app, "exit");
      }
    });
    const url = await new Promise<string>((resolve, reject) => {
      let output = "";
      app.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) resolve(match[0]);
      });
      app.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      app.once("exit", () => reject(new Error(output)));
    });

    const make = await fetch(url + "/api/orders", { method: "POST" });
    assert.equal(make.status, 201);
    const { id } = await make.json();
    const order = url + "/api/orders/" + id;
    const post = (version: number, status: Stage) =>
      fetch(order + "/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version, status }),
      });

    async function listen(
      count: number,
      after: number,
      explicitCursor = false,
    ) {
      const response = await fetch(
        order + "/stream" + (explicitCursor ? "?after=" + after : ""),
        {
          headers: explicitCursor ? {} : { "Last-Event-ID": String(after) },
          signal: AbortSignal.timeout(6000),
        },
      );
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const events: OrderEvent[] = [];
      let buffer = "";
      try {
        while (events.length < count) {
          const next = await reader.read();
          if (next.done) break;
          buffer += decoder.decode(next.value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = frame
              .split("\n")
              .find((line) => line.startsWith("data: "));
            if (data) {
              const event: OrderEvent = JSON.parse(data.slice(6));
              assert.match(frame, new RegExp("^id: " + event.version + "\\n"));
              events.push(event);
            }
          }
        }
      } finally {
        await reader.cancel();
      }
      return events.map((event) => event.version);
    }

    assert.deepEqual(await listen(1, 0), [1]);
    assert.equal((await post(3, "ON_ROUTE")).status, 409);
    const replies = await Promise.all([
      post(2, "PREPARING"),
      post(2, "PREPARING"),
    ]);
    const outcomes = await Promise.all(
      replies.map(async (response) => (await response.json()).outcome),
    );
    assert.deepEqual(outcomes.sort(), ["APPLY", "STALE"]);
    const live = listen(3, 1);
    assert.equal((await post(3, "ON_ROUTE")).status, 200);
    assert.equal((await post(4, "DELIVERED")).status, 200);
    assert.deepEqual(await live, [2, 3, 4]);
    assert.deepEqual(await listen(2, 2, true), [3, 4]);
    assert.equal((await (await post(1, "PLACED")).json()).outcome, "STALE");

    const redis = createClient({ url: redisUrl });
    cleanup.push(() => {
      if (redis.isOpen) redis.destroy();
    });
    await redis.connect();
    const snapshot = () => fetch(order).then((response) => response.json());
    assert.equal((await snapshot()).status, "DELIVERED");
    assert.equal(Number(await redis.hGet("order:" + id, "version")), 4);
    await redis.sendCommand(["CLIENT", "PAUSE", "1000", "ALL"]);
    await delay(30);
    assert.equal((await snapshot()).status, "DELIVERED");
    const metrics = await fetch(url + "/api/metrics").then((response) =>
      response.text(),
    );
    assert.match(metrics, /order_snapshot_reads_total\{source="redis"\} [1-9]/);
    assert.match(
      metrics,
      /order_snapshot_reads_total\{source="postgres"\} [1-9]/,
    );
  },
);
