const DEFAULT_LEASE_SECONDS = 180;
const MIN_LEASE_SECONDS = 60;
const MAX_LEASE_SECONDS = 300;

export function openClawWorkHeartbeatIntervalMs(leaseSeconds) {
  const parsed = Number(leaseSeconds);
  const bounded = Number.isFinite(parsed)
    ? Math.max(MIN_LEASE_SECONDS, Math.min(MAX_LEASE_SECONDS, Math.floor(parsed)))
    : DEFAULT_LEASE_SECONDS;
  return Math.max(5_000, Math.min(60_000, Math.floor((bounded * 1_000) / 3)));
}

export function createOpenClawWorkLeaseHeartbeat(input) {
  const work = input.work ?? {};
  const commandId = String(work.commandId ?? '').trim();
  const claimToken = String(work.claimToken ?? '').trim();
  const clientId = String(input.clientId ?? '').trim();
  const leaseSecondsValue = Number(work.leaseSeconds ?? DEFAULT_LEASE_SECONDS);
  const leaseSeconds = Number.isFinite(leaseSecondsValue)
    ? Math.max(MIN_LEASE_SECONDS, Math.min(MAX_LEASE_SECONDS, Math.floor(leaseSecondsValue)))
    : DEFAULT_LEASE_SECONDS;
  const enabled = Boolean(commandId && claimToken && clientId) &&
    work.commandType !== 'DEV_CONTINUITY_WATCH';
  const now = input.now ?? (() => globalThis.performance.now());
  const setIntervalFn = input.setIntervalFn ?? setInterval;
  const clearIntervalFn = input.clearIntervalFn ?? clearInterval;
  const setTimeoutFn = input.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = input.clearTimeoutFn ?? clearTimeout;
  const intervalMs = input.intervalMs ?? openClawWorkHeartbeatIntervalMs(leaseSeconds);
  const request = input.request;
  const onLeaseLost = input.onLeaseLost ?? (() => undefined);
  const onError = input.onError ?? (() => undefined);

  let timer = null;
  let deadlineTimer = null;
  let started = false;
  let stopped = false;
  let inFlight = false;
  let lost = false;
  let progressUnavailable = false;
  let sequence = 0;
  let startedAt = 0;
  let lastRenewalAt = 0;

  function armLeaseDeadline() {
    if (deadlineTimer !== null) clearTimeoutFn(deadlineTimer);
    const remaining = Math.max(0, Math.floor(leaseSeconds * 1_000 * 0.75 - (now() - lastRenewalAt)));
    deadlineTimer = setTimeoutFn(() => {
      if (now() - lastRenewalAt >= leaseSeconds * 1_000 * 0.75) {
        loseLease('LEASE_RENEWAL_DEADLINE');
      }
    }, remaining);
    deadlineTimer?.unref?.();
  }

  function loseLease(reason) {
    if (lost) return;
    lost = true;
    stopped = true;
    if (timer !== null) clearIntervalFn(timer);
    if (deadlineTimer !== null) clearTimeoutFn(deadlineTimer);
    timer = null;
    deadlineTimer = null;
    try { onLeaseLost(reason); } catch { /* callback failures must not revive a lost claim */ }
  }

  async function heartbeatNow() {
    if (!enabled || !started || stopped || lost || inFlight) return { status: 'skipped' };
    inFlight = true;
    try {
      const renewalStartedAt = now();
      const renewResponse = await request(
        `/ai/agent-runtime/work/${encodeURIComponent(commandId)}/renew`,
        {
          method: 'POST',
          body: JSON.stringify({ clientId, claimToken, leaseSeconds }),
        },
      );
      if (stopped || lost || now() - lastRenewalAt >= leaseSeconds * 1_000 * 0.75 ||
          now() - renewalStartedAt >= leaseSeconds * 1_000 * 0.75) {
        loseLease('LATE_RENEWAL_AFTER_DEADLINE');
        return { status: 'lost' };
      }
      if (renewResponse.status === 409) {
        loseLease('CLAIM_REJECTED');
        return { status: 'lost' };
      }
      if (!renewResponse.ok) throw new Error(`claim renewal HTTP ${renewResponse.status}`);
      const renewBody = await renewResponse.json().catch(() => null);
      // The body can arrive after headers. Re-check the absolute deadline
      // after parsing and before renewing local state or reporting progress.
      if (stopped || lost || now() - lastRenewalAt >= leaseSeconds * 1_000 * 0.75 ||
          now() - renewalStartedAt >= leaseSeconds * 1_000 * 0.75) {
        loseLease('LATE_RENEWAL_BODY_AFTER_DEADLINE');
        return { status: 'lost' };
      }
      if (renewBody?.renewed !== true) {
        loseLease('CLAIM_NOT_RENEWED');
        return { status: 'lost' };
      }
      lastRenewalAt = now();
      armLeaseDeadline();

      if (!progressUnavailable) {
        sequence += 1;
        const elapsedSeconds = Math.max(0, Math.floor((now() - startedAt) / 1_000));
        const claimMarker = String(work.metadata?.claimedAt ?? work.receivedAt ?? startedAt);
        const progressMessage = `OpenClaw execution active; claim=${claimMarker}; elapsed=${elapsedSeconds}s; heartbeat=${sequence}.`;
        try {
          const progressResponse = await request(
            `/ai/agent-runtime/work/${encodeURIComponent(commandId)}/progress`,
            {
              method: 'POST',
              body: JSON.stringify({ clientId, claimToken, message: progressMessage }),
            },
          );
          if (progressResponse.status === 409) {
            loseLease('PROGRESS_REJECTED');
            return { status: 'lost' };
          }
          if (progressResponse.status === 404) {
            progressUnavailable = true;
            try { onError(new Error('progress endpoint is not available on the connected API version')); } catch { /* no-op */ }
          } else if (!progressResponse.ok) {
            progressUnavailable = true;
            try { onError(new Error(`progress report HTTP ${progressResponse.status}; lease renewal remains valid`)); } catch { /* no-op */ }
          }
        } catch (progressError) {
          // Progress is advisory. A successful claim renewal remains authoritative;
          // do not block a read-only review because the progress write timed out.
          progressUnavailable = true;
          try { onError(progressError); } catch { /* no-op */ }
        }
      }
      return { status: 'renewed' };
    } catch (error) {
      try { onError(error); } catch { /* no-op */ }
      if (now() - lastRenewalAt >= leaseSeconds * 1_000 * 0.75) {
        loseLease('LEASE_RENEWAL_TIMEOUT');
        return { status: 'lost' };
      }
      return { status: 'error' };
    } finally {
      inFlight = false;
    }
  }

  async function start() {
    if (!enabled) return { status: 'disabled' };
    if (started) return { status: 'already_started' };
    started = true;
    startedAt = now();
    lastRenewalAt = startedAt;
    armLeaseDeadline();
    const initial = await heartbeatNow();
    if (!stopped && !lost) {
      timer = setIntervalFn(() => { void heartbeatNow(); }, intervalMs);
      timer?.unref?.();
    }
    return initial;
  }

  function stop() {
    stopped = true;
    if (timer !== null) clearIntervalFn(timer);
    if (deadlineTimer !== null) clearTimeoutFn(deadlineTimer);
    timer = null;
    deadlineTimer = null;
  }

  return {
    start,
    stop,
    heartbeatNow,
    get enabled() { return enabled; },
    get leaseLost() { return lost; },
    get leaseValid() { return enabled && started && !stopped && !lost && now() - lastRenewalAt < leaseSeconds * 1_000 * 0.75; },
    get progressUnavailable() { return progressUnavailable; },
    get sequence() { return sequence; },
    intervalMs,
  };
}