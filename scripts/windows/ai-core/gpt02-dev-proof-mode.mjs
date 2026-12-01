// GPT02 DELL DEV native proof-source selector. No credentials or browser access.
// Passive capture is opt-in; it MUST pass its own pinned architecture and rate gate.
export function gpt02DevProofMode(env = process.env) {
  const mode = env.AI_CORE_GPT02_DEV_PROOF_MODE;
  return mode === undefined || mode === "" || mode === "cache" ? "cache" :
    mode === "passive" ? "passive" : null;
}
export function gpt02PassiveProofGate(architectureVerified, checkRate) {
  if (architectureVerified !== true)
    return { allowed: false, reason: "PASSIVE_SUBMIT_ARCHITECTURE_UNVERIFIED" };
  if (typeof checkRate !== "function")
    return { allowed: false, reason: "PASSIVE_SUBMIT_RATE_CHECK_UNAVAILABLE" };
  try {
    const rate = checkRate();
    return rate?.allowed === true && rate?.reason === "PASSIVE_SUBMIT_RATE_GATE_CLEAR"
      ? { allowed: true, reason: "PASSIVE_SUBMIT_CAPTURE_GATE_CLEAR" }
      : { allowed: false, reason: "PASSIVE_SUBMIT_" + String(rate?.reason || "RATE_GATE_BLOCKED") };
  } catch {
    return { allowed: false, reason: "PASSIVE_SUBMIT_RATE_CHECK_UNAVAILABLE" };
  }
}
