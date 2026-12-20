import { test } from "node:test";
import assert from "node:assert/strict";
import { unsettledCallNames, completedToolNames } from "../dist/tools.js";

test("unsettledCallNames lists calls requested but not settled", () => {
  const events = [
    { type: "call.requested", data: { callId: "a", capability: { kind: "tool", name: "eve__search" } } },
    { type: "call.settled", data: { callId: "a", outcome: "completed" } },
    { type: "call.requested", data: { callId: "b", capability: { kind: "agent", name: "peer" } } },
    { type: "call.requested", data: { callId: "c", capability: { kind: "control" } } },
  ];
  assert.deepEqual(unsettledCallNames(events), ["peer", "control"]);
  assert.deepEqual(completedToolNames(events), ["eve__search"]);
});

test("unsettledCallNames is empty when every call settled", () => {
  const events = [
    { type: "call.requested", data: { callId: "a", capability: { name: "open_browser" } } },
    { type: "call.settled", data: { callId: "a", outcome: "failed" } },
  ];
  assert.deepEqual(unsettledCallNames(events), []);
});
