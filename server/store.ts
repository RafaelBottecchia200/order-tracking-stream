import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  transition,
  type Snapshot,
  type Stage,
  type OrderEvent,
} from "./domain.js";

export async function migrate(db: Pool) {
  const connection = await db.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("SELECT pg_advisory_xact_lock(784012)");
    await connection.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id UUID PRIMARY KEY,
        version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 4),
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS order_events (
        order_id UUID NOT NULL REFERENCES orders(id),
        version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 4),
        status TEXT NOT NULL,
        occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (order_id, version)
      );`);
    await connection.query("COMMIT");
  } catch (error) {
    await connection.query("ROLLBACK");
    throw error;
  } finally {
    connection.release();
  }
}

export class OrderStore {
  constructor(private readonly db: Pool) {}

  async create(): Promise<Snapshot> {
    const { rows } = await this.db.query<Snapshot>(
      `
      WITH created AS (
        INSERT INTO orders(id, version, status) VALUES ($1, 1, 'PLACED') RETURNING *
      ), appended AS (
        INSERT INTO order_events(order_id, version, status)
        SELECT id, version, status FROM created
      ) SELECT * FROM created
    `,
      [randomUUID()],
    );
    return rows[0];
  }

  async get(id: string): Promise<Snapshot | undefined> {
    const { rows } = await this.db.query<Snapshot>(
      "SELECT * FROM orders WHERE id=$1",
      [id],
    );
    return rows[0];
  }

  async events(id: string, after: number): Promise<OrderEvent[]> {
    const { rows } = await this.db.query<OrderEvent>(
      `
      SELECT version, status, occurred_at FROM order_events
      WHERE order_id=$1 AND version>$2 ORDER BY version
    `,
      [id, after],
    );
    return rows;
  }

  async ingest(id: string, version: number, status: Stage) {
    const connection = await this.db.connect();
    try {
      await connection.query("BEGIN");
      const result = await connection.query<Snapshot>(
        "SELECT * FROM orders WHERE id=$1 FOR UPDATE",
        [id],
      );
      const order = result.rows[0];
      if (!order) {
        await connection.query("ROLLBACK");
        return undefined;
      }
      const outcome = transition(order.version, version, status);
      if (outcome === "APPLY") {
        await connection.query(
          "INSERT INTO order_events(order_id, version, status) VALUES ($1,$2,$3)",
          [id, version, status],
        );
        await connection.query(
          "UPDATE orders SET version=$2, status=$3 WHERE id=$1",
          [id, version, status],
        );
      }
      await connection.query("COMMIT");
      return {
        outcome,
        order: outcome === "APPLY" ? { id, version, status } : order,
      };
    } catch (error) {
      await connection.query("ROLLBACK");
      throw error;
    } finally {
      connection.release();
    }
  }
}
