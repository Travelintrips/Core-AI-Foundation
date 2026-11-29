export type SubscriptionHealthState = "ACTIVE" | "EXPIRED" | "UNSUBSCRIBED" | "NOT_SUBSCRIBED";

/** Pure classification; a read must never renew a lease or acknowledge an event. */
export function classifySubscriptionLease(input: {
  leaseExpiresAt: Date | string | null | undefined;
  unsubscribedAt?: string | null;
}, now = Date.now()): { state: SubscriptionHealthState; renewalRequired: boolean; expiresAt: string | null } {
  if (input.leaseExpiresAt == null) {
    return { state: "NOT_SUBSCRIBED", renewalRequired: true, expiresAt: null };
  }
  const expires = input.leaseExpiresAt instanceof Date
    ? input.leaseExpiresAt : new Date(input.leaseExpiresAt);
  if (!Number.isFinite(expires.getTime())) {
    return { state: "EXPIRED", renewalRequired: true, expiresAt: null };
  }
  const expiresAt = expires.toISOString();
  if (input.unsubscribedAt) {
    return { state: "UNSUBSCRIBED", renewalRequired: true, expiresAt };
  }
  return expires.getTime() > now
    ? { state: "ACTIVE", renewalRequired: false, expiresAt }
    : { state: "EXPIRED", renewalRequired: true, expiresAt };
}


export type SubscriptionReceiverHeartbeat = "FRESH" | "STALE" | "UNKNOWN";

/**
 * Keep transport lease validity separate from evidence that the receiver has
 * recently checked in. A persistent lease can outlive the receiver process.
 * Seven days is the maximum supported subscription lease; older observations
 * are shown as stale, never used to renew or revoke the lease.
 */
export function classifySubscriptionReceiverHeartbeat(
  lastSeenAt: Date | string | null | undefined,
  now = Date.now(),
): SubscriptionReceiverHeartbeat {
  if (lastSeenAt == null) return "UNKNOWN";
  const observed = lastSeenAt instanceof Date ? lastSeenAt : new Date(lastSeenAt);
  if (!Number.isFinite(observed.getTime()) || observed.getTime() > now) return "UNKNOWN";
  const maximumFreshAgeMs = 7 * 24 * 60 * 60 * 1000;
  return now - observed.getTime() <= maximumFreshAgeMs ? "FRESH" : "STALE";
}


export type PersistentMcpDeliveryState = "CLIENT_RECENTLY_SEEN" | "WAITING_CLIENT" | "UNKNOWN";

/** Only expose server-recorded delivery state; never infer delivery from a lease. */
export function classifyPersistentMcpDeliveryState(value: unknown): PersistentMcpDeliveryState {
  return value === "CLIENT_RECENTLY_SEEN" || value === "WAITING_CLIENT" ? value : "UNKNOWN";
}
