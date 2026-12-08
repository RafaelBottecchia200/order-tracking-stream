import "reflect-metadata";
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  HttpCode,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Headers,
  Res,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { NestExpressApplication } from "@nestjs/platform-express";
import type { Response } from "express";
import { Pool } from "pg";
import { collectDefaultMetrics, Counter, Gauge, Registry } from "prom-client";
import { resolve } from "node:path";
import { cacheSnapshot, readCache, startCache } from "./cache.js";
import { parseCursor, transition, type Stage } from "./domain.js";
import { migrate, OrderStore } from "./store.js";
import { startStream } from "./stream.js";

const db = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgres://orders:orders@127.0.0.1:5432/orders",
  connectionTimeoutMillis: 1800,
  statement_timeout: 2500,
  max: 16,
});
const registry = new Registry();
collectDefaultMetrics({ register: registry });
const reads = new Counter({
  name: "order_snapshot_reads_total",
  help: "Snapshot reads by source",
  labelNames: ["source"],
  registers: [registry],
});
const ingest = new Counter({
  name: "order_ingested_events_total",
  help: "Submitted events by outcome",
  labelNames: ["outcome"],
  registers: [registry],
});
const connections = new Gauge({
  name: "order_stream_connections",
  help: "Active tracking streams",
  registers: [registry],
});
const errors = new Counter({
  name: "order_dependency_errors_total",
  help: "Dependency errors",
  labelNames: ["dependency"],
  registers: [registry],
});
const log = (event: string, details: Record<string, unknown> = {}) =>
  console.log(
    JSON.stringify({ time: new Date().toISOString(), event, ...details }),
  );
db.on("error", () => errors.inc({ dependency: "postgres" }));
const cache = startCache(
  process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  () => errors.inc({ dependency: "redis" }),
);
const store = new OrderStore(db);

@Controller("api")
class Orders {
  @Post("orders")
  async create() {
    const order = await store.create();
    await cacheSnapshot(cache, order);
    return order;
  }

  @Get("orders/:id")
  @Header("Cache-Control", "no-store")
  async snapshot(@Param("id", ParseUUIDPipe) id: string) {
    const cached = await readCache(cache, id);
    if (cached) {
      reads.inc({ source: "redis" });
      return cached;
    }
    reads.inc({ source: "postgres" });
    const order = await store.get(id);
    if (!order) throw new NotFoundException();
    await cacheSnapshot(cache, order);
    return order;
  }

  @Post("orders/:id/events")
  @HttpCode(200)
  async add(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() event: { version: number; status: Stage },
  ) {
    if (transition(0, event?.version, event?.status) === "INVALID")
      throw new BadRequestException("Invalid event");
    const result = await store.ingest(id, event.version, event.status);
    if (!result) throw new NotFoundException();
    ingest.inc({ outcome: result.outcome });
    log("event_ingested", {
      id,
      version: event.version,
      outcome: result.outcome,
    });
    if (result.outcome === "GAP")
      throw new ConflictException("The previous stage is missing");
    await cacheSnapshot(cache, result.order);
    return result;
  }

  @Get("orders/:id/stream")
  async stream(
    @Param("id", ParseUUIDPipe) id: string,
    @Headers("last-event-id") header: string | undefined,
    @Query("after") fallback: string | undefined,
    @Res() response: Response,
  ) {
    const order = await store.get(id);
    if (!order) throw new NotFoundException();
    if (response.destroyed) return;
    connections.inc();
    startStream(
      response,
      store,
      id,
      Math.min(order.version, parseCursor(header ?? fallback)),
      () => connections.dec(),
      () => errors.inc({ dependency: "postgres" }),
    );
  }

  @Get("health")
  async health() {
    await db.query("SELECT 1");
    return { status: "ok" };
  }

  @Get("metrics")
  @Header("Content-Type", registry.contentType)
  metrics() {
    return registry.metrics();
  }
}

@Module({ controllers: [Orders] })
class AppModule {}

await migrate(db);
const app = await NestFactory.create<NestExpressApplication>(AppModule, {
  logger: false,
});
app.useStaticAssets(resolve("dist"));
await app.listen(
  Number(process.env.PORT ?? 8080),
  process.env.HOST ?? "127.0.0.1",
);
log("order_tracking_ready", { url: await app.getUrl() });
