import { test, expect } from "vitest";
import { classifySubscriptionLease, classifySubscriptionReceiverHeartbeat, classifyPersistentMcpDeliveryState } from "./subscriptionLeaseHealth.js";

const now = Date.parse("2026-10-25T21:30:00.000Z");

test("expired MCP subscription requires authenticated resubscribe", () => {
  expect(classifySubscriptionLease({ leaseExpiresAt: "2026-10-22T21:00:38.446Z" }, now)).toEqual({
    state: "EXPIRED", renewalRequired: true,
    expiresAt: "2026-10-22T21:00:38.446Z",
  });
});
test("active lease remains active", () => {
  expect(classifySubscriptionLease({ leaseExpiresAt: "2026-10-26T21:00:38.446Z" }, now).state).toBe("ACTIVE");
});
test("unsubscribed lease cannot be silently renewed on reads", () => {
  expect(classifySubscriptionLease({
    leaseExpiresAt: "2026-10-26T21:00:38.446Z",
    unsubscribedAt: "2026-10-25T20:00:00.000Z",
  }, now)).toMatchObject({ state: "UNSUBSCRIBED", renewalRequired: true });
});
test("missing or invalid lease fails closed", () => {
  expect(classifySubscriptionLease({ leaseExpiresAt: null }, now).state).toBe("NOT_SUBSCRIBED");
  expect(classifySubscriptionLease({ leaseExpiresAt: "not-a-date" }, now).state).toBe("EXPIRED");
});


test("receiver heartbeat is reported separately from a still-valid persistent lease", () => {
  const now = Date.parse("2026-11-29T00:00:00.000Z");
  expect(classifySubscriptionReceiverHeartbeat("2026-11-28T00:00:00.000Z", now)).toBe("FRESH");
  expect(classifySubscriptionReceiverHeartbeat("2026-11-22T00:00:00.000Z", now)).toBe("FRESH");
  expect(classifySubscriptionReceiverHeartbeat("2026-11-21T23:59:59.000Z", now)).toBe("STALE");
  expect(classifySubscriptionReceiverHeartbeat("2026-10-21T21:00:38.446Z", now)).toBe("STALE");
  expect(classifySubscriptionReceiverHeartbeat(null, now)).toBe("UNKNOWN");
  expect(classifySubscriptionReceiverHeartbeat("invalid", now)).toBe("UNKNOWN");
  expect(classifySubscriptionReceiverHeartbeat("2026-11-30T00:00:00.000Z", now)).toBe("UNKNOWN");
  expect(classifySubscriptionLease({ leaseExpiresAt: "2026-11-30T00:00:00.000Z" }, now).state).toBe("ACTIVE");
});


test("persistent MCP delivery state is exposed only from recognized runtime values", () => {
  expect(classifyPersistentMcpDeliveryState("CLIENT_RECENTLY_SEEN")).toBe("CLIENT_RECENTLY_SEEN");
  expect(classifyPersistentMcpDeliveryState("WAITING_CLIENT")).toBe("WAITING_CLIENT");
  expect(classifyPersistentMcpDeliveryState(undefined)).toBe("UNKNOWN");
  expect(classifyPersistentMcpDeliveryState(null)).toBe("UNKNOWN");
  expect(classifyPersistentMcpDeliveryState("ACTIVE")).toBe("UNKNOWN");
});
