export const stages = ["PLACED", "PREPARING", "ON_ROUTE", "DELIVERED"] as const;
export type Stage = (typeof stages)[number];
export type Snapshot = { id: string; version: number; status: Stage };
export type OrderEvent = {
  version: number;
  status: Stage;
  occurred_at: string;
};

export function transition(current: number, version: number, status: unknown) {
  if (
    !Number.isInteger(version) ||
    version < 1 ||
    version > stages.length ||
    stages[version - 1] !== status
  )
    return "INVALID";
  if (version <= current) return "STALE";
  return version === current + 1 ? "APPLY" : "GAP";
}

export function parseCursor(value: unknown): number {
  if (typeof value !== "string" || !/^\d{1,9}$/.test(value)) return 0;
  return Number(value);
}
