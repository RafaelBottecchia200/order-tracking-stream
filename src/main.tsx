import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  stages,
  type Snapshot,
  type OrderEvent,
  type Stage,
} from "../server/domain.js";
import "./style.css";

const labels: Record<Stage, string> = {
  PLACED: "Placed",
  PREPARING: "Preparing",
  ON_ROUTE: "On the way",
  DELIVERED: "Delivered",
};
const descriptions = [
  "The kitchen received the order.",
  "The kitchen is preparing the order.",
  "The courier picked up the order.",
  "The courier completed the delivery.",
];
const id = new URLSearchParams(location.search).get("order");

async function json(path: string, data?: object) {
  const response = await fetch(
    "/api" + path,
    data === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        },
  );
  if (!response.ok)
    throw new Error(`Order request failed (HTTP ${response.status}).`);
  return response.json();
}

async function newOrder() {
  const order: Snapshot = await json("/orders", {});
  const url = new URL(location.href);
  url.searchParams.set("order", order.id);
  location.assign(url);
}

function Tracker({ initial }: { initial: Snapshot }) {
  const [order, setOrder] = useState(initial);
  const [events, setEvents] = useState<OrderEvent[]>([]);
  const [paused, setPaused] = useState(false);
  const [connection, setConnection] = useState("Connecting");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const cursor = useRef(0);
  const path = "/orders/" + initial.id;
  useEffect(() => {
    if (paused) return;
    setConnection("Connecting");
    const source = new EventSource(
      "/api" + path + "/stream?after=" + cursor.current,
    );
    source.onopen = () => setConnection("Live");
    source.onerror = () => setConnection("Reconnecting");
    source.addEventListener("order", (message) => {
      const event: OrderEvent = JSON.parse(message.data);
      if (event.version <= cursor.current) return;
      cursor.current = event.version;
      setEvents((previous) => [...previous, event]);
      setOrder((previous) =>
        event.version > previous.version
          ? { ...previous, version: event.version, status: event.status }
          : previous,
      );
    });
    return () => source.close();
  }, [paused, path]);

  async function send(old: boolean) {
    setBusy(true);
    try {
      // Use the authoritative ingestion response when this client has paused its stream.
      const next = old ? 1 : order.version + 1;
      const result = await json(path + "/events", {
        version: next,
        status: stages[next - 1],
      });
      setOrder((previous) =>
        result.order.version > previous.version ? result.order : previous,
      );
      setNotice(
        result.outcome === "STALE"
          ? "Older event ignored. Current status preserved."
          : "Update accepted.",
      );
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header>
        <strong>Order Tracking Stream</strong>
        <span className="connection">{paused ? "Paused" : connection}</span>
      </header>
      <main>
        <div className="heading">
          <div>
            <small>ORDER {order.id.slice(0, 8).toUpperCase()}</small>
            <h1>Delivery tracker</h1>
          </div>
          <div className="actions">
            <a href={location.href} target="_blank" rel="noreferrer">
              Open second view ↗
            </a>
            <button
              onClick={() =>
                void newOrder().catch((e: Error) => setNotice(e.message))
              }
            >
              New order
            </button>
          </div>
        </div>
        <section className="overview">
          <div>
            <small>CURRENT STAGE</small>
            <h2>{labels[order.status]}</h2>
            <p>{descriptions[order.version - 1]}</p>
          </div>
          <ol className="timeline" aria-label="Delivery stages">
            {stages.map((stage, index) => (
              <li
                key={stage}
                className={index < order.version ? "complete" : ""}
                aria-current={index + 1 === order.version ? "step" : undefined}
              >
                <i />
                {labels[stage]}
              </li>
            ))}
          </ol>
        </section>
        <div className="grid">
          <section className="panel">
            <div className="heading">
              <h2>Event history</h2>
              <button onClick={() => setPaused(!paused)}>
                {paused ? "Resume updates" : "Pause updates"}
              </button>
            </div>
            <ol className="events">
              {[...events].reverse().map((event) => (
                <li key={event.version}>
                  <code>v{event.version}</code>
                  <b>{labels[event.status]}</b>
                  <time dateTime={event.occurred_at}>
                    {new Date(event.occurred_at).toLocaleTimeString("en-GB")}
                  </time>
                </li>
              ))}
            </ol>
            {events.length === 0 && <p>Waiting for order events.</p>}
          </section>
          <section className="panel">
            <h2>Dispatch simulator</h2>
            <p>Advance the order or replay its original placement event.</p>
            <div className="controls">
              <button
                className="primary"
                disabled={busy || order.version >= stages.length}
                onClick={() => void send(false)}
              >
                Advance status
              </button>
              <button
                disabled={busy || order.version === 1}
                onClick={() => void send(true)}
              >
                Replay old event
              </button>
            </div>
            <p role="status">{notice}</p>
          </section>
        </div>
      </main>
    </>
  );
}

function App() {
  const [order, setOrder] = useState<Snapshot>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (id)
      void json("/orders/" + encodeURIComponent(id))
        .then(setOrder)
        .catch((reason: Error) => setError(reason.message));
  }, []);
  if (order) return <Tracker initial={order} />;
  return (
    <main>
      <small>ORDER TRACKING STREAM</small>
      <h1>Delivery tracker</h1>
      <p>
        {error ||
          (id
            ? "Loading order…"
            : "Follow a simulated delivery from the kitchen to the door.")}
      </p>
      <button
        className="primary"
        onClick={() => void newOrder().catch((e: Error) => setError(e.message))}
      >
        Start demo order
      </button>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
