# Order Tracking Stream

![Node.js](https://img.shields.io/badge/Node.js-24-44784c) ![NestJS](https://img.shields.io/badge/NestJS-11-bd3055) ![Verify](https://github.com/RafaelBottecchia200/order-tracking-stream/actions/workflows/ci.yml/badge.svg) ![License](https://img.shields.io/badge/license-MIT-4e6887)

Follow a simulated delivery through four stages. A customer who reconnects can recover the missed updates from the same ordered event history used by the live view.

![Delivery tracker after replay, showing all four stages and the older-event response](docs/delivery-tracker.png)

## Why I built this

Delivery tracking has to remain understandable while the kitchen, courier and customer are on different connections. I wanted to demonstrate that an interrupted stream can catch up and that a repeated or outdated update leaves the current delivery state intact.

## Run the demo

Install Docker with the Compose plugin, then run:

```sh
docker compose up --build
```

Open <http://localhost:8080> and select **Start demo order**. Use **Open second view** so both tabs follow the same order. Simulate a disconnected customer by choosing **Pause updates** in the second tab. Advance the order in the first tab, then resume the second. Both views show the same ordered history. After delivery, click **Replay old event** and confirm the order stays delivered.

The Compose setup includes PostgreSQL, Redis and Prometheus. The demo uses a loopback-only published port and fictional orders. Each order URL is shared by its viewers. Settings for the application are `DATABASE_URL`, `REDIS_URL`, `HOST` and `PORT`.

## Architecture

```mermaid
flowchart LR
    Dispatch["Dispatch simulator"] --> API["NestJS ingestion"]
    API --> DB[("PostgreSQL")]
    API --> Cache[("Redis snapshot cache")]
    DB --> Stream["SSE reader"]
    Stream --> Viewer["React delivery tracker"]
    Cache --> Viewer
```

| Decision | Rationale and trade-off |
| --- | --- |
| Atomic event append and snapshot | One PostgreSQL transaction locks the order row and records the next event plus its current state. The order version and the unique event key prevent two concurrent submissions from recording the same step. |
| Strict state transitions | The event version identifies its stage. Older valid events return a stale outcome and preserve the latest snapshot. A gap returns HTTP 409 so the producer can send the missing stage. |
| Durable SSE cursor | Each SSE event uses the order version as its ID. Native reconnects send Last-Event-ID. The pause control closes the connection and later supplies the same cursor through an explicit query parameter. Both paths replay newer rows in ascending order. |
| Shared storage across replicas | A stream checks PostgreSQL every 500 ms. This keeps replay and live delivery on the same path and avoids a subscription handover gap. Polling costs grow with open streams. A larger deployment could fan out wake-up notifications while retaining PostgreSQL for replay. |
| Best-effort Redis | Only snapshot reads use the cache. The snapshot and version update atomically with Lua. An older write cannot replace a newer cached version. Cache entries expire after 15 seconds and Redis operations have a short caller deadline. A failed cache write can leave a previously cached value visible until expiry. SSE and sequence validation always read PostgreSQL. |
| Delivery behavior | Heartbeats keep idle streams open. Backpressure pauses polling until the response can accept data again. A repeated delivery is ignored by its version in the browser. |

## API and observability

| Method and path | Behavior |
| --- | --- |
| `POST /api/orders` | Creates an order at version 1 and appends the placement event. |
| `GET /api/orders/{id}` | Reads the current snapshot through Redis with PostgreSQL fallback. |
| `POST /api/orders/{id}/events` | Accepts an event such as `{"version":2,"status":"PREPARING"}`. |
| `GET /api/orders/{id}/stream` | Streams versioned events and replays from Last-Event-ID or `?after=2`. |
| `GET /api/health` | Checks the PostgreSQL connection. |
| `GET /api/metrics` | Publishes metrics in Prometheus format. |

Open Prometheus at <http://localhost:9090>. Query `order_snapshot_reads_total` by source, `order_ingested_events_total` by outcome, `order_stream_connections` and `order_dependency_errors_total`. JSON application logs include the order ID, submitted version and outcome for ingestion events.

## Verification

Install Node.js 24 and start the Docker daemon.

```sh
npm ci
npm run lint
npm test
npm run build
npm run test:integration
```

Unit tests cover state transitions and replay cursor parsing. Integration tests use real PostgreSQL and Redis through Testcontainers. The suite exercises concurrent duplicate writes, HTTP 409 for gaps, SSE replay by header and query parameter, stale event handling and a Redis pause with database fallback. To use running services, supply both `TEST_DATABASE_URL` and `TEST_REDIS_URL`. GitHub Actions runs lint, both suites, the app build, Compose validation and the Docker image build.

## Screenshots and recordings

The screenshot above was captured from the production build. Update it at `docs/delivery-tracker.png`. To add a walkthrough, record both views during disconnect and replay, save it as `docs/reconnect.gif` and embed it using Markdown image syntax.

## License

[MIT](LICENSE)
