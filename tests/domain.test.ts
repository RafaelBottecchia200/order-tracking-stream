import assert from "node:assert/strict";
import test from "node:test";
import { parseCursor, transition } from "../server/domain.js";

test("validates stage, version, previous stage and stale replay", () => {
  assert.equal(transition(1, 2, "PREPARING"), "APPLY");
  assert.equal(transition(1, 3, "ON_ROUTE"), "GAP");
  assert.equal(transition(4, 1, "PLACED"), "STALE");
  assert.equal(transition(2, 3, "DELIVERED"), "INVALID");
  assert.equal(transition(2, 2.5, "PREPARING"), "INVALID");
});

test("accepts only bounded numeric replay cursors", () => {
  assert.equal(parseCursor("2"), 2);
  assert.equal(parseCursor("-1"), 0);
  assert.equal(parseCursor("1e3"), 0);
  assert.equal(parseCursor(["2"]), 0);
});
