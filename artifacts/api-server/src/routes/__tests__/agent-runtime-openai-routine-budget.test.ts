import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consumeOpenClawRoutineDevRequest,
  OPENCLAW_ROUTINE_DEV_COUNTER_KEY,
  OPENCLAW_ROUTINE_DEV_DATE_KEY,
  OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY,
} from "../agentRuntimeOpenAiRoutineBudget.js";

const SERVICE = {
  id: "0866d8d1-ee56-4d08-a457-804c0daf73cf",
  name: "openclaw-pc-worker-99",
  scopes: ["model:chat"],
  authenticatedTokenHash: "a".repeat(64),
};

function fakeDatabase(metadata: unknown, rowId = SERVICE.id) {
  let updated: Record<string, unknown> | null = null;
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ for: () => ({ limit: async () => [{ id: rowId, metadata }] }) }) }) }),
    update: () => ({ set: (value: Record<string, unknown>) => ({ where: () => ({ returning: async () => { updated = value; return [{ id: rowId }]; } }) }) }),
  };
  return {
    database: { transaction: async (fn: (value: typeof tx) => Promise<boolean>) => fn(tx) } as never,
    updated: () => updated,
  };
}

describe("routine OpenAI daily budget state validation", () => {
  afterEach(() => { delete process.env["APP_ENV"]; });
  it("initializes only a wholly absent counter pair", async () => {
    process.env["APP_ENV"] = "development";
    const fake = fakeDatabase({ retained: "value" });
    expect(await consumeOpenClawRoutineDevRequest(SERVICE, fake.database)).toBe(true);
    expect(fake.updated()?.metadata).toMatchObject({
      retained: "value",
      [OPENCLAW_ROUTINE_DEV_DATE_KEY]: new Date().toISOString().slice(0, 10),
      [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 1,
    });
  });
  it("rejects malformed, partial, future, and string-valued budget state", async () => {
    process.env["APP_ENV"] = "development";
    const today = new Date().toISOString().slice(0, 10);
    const future = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    for (const metadata of [
      null,
      [],
      { [OPENCLAW_ROUTINE_DEV_DATE_KEY]: today },
      { [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 1 },
      { [OPENCLAW_ROUTINE_DEV_DATE_KEY]: "yesterday-ish", [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 1 },
      { [OPENCLAW_ROUTINE_DEV_DATE_KEY]: future, [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 1 },
      { [OPENCLAW_ROUTINE_DEV_DATE_KEY]: today, [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: "1" },
      { [OPENCLAW_ROUTINE_DEV_DATE_KEY]: today, [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 31 },
    ]) {
      const fake = fakeDatabase(metadata);
      expect(await consumeOpenClawRoutineDevRequest(SERVICE, fake.database)).toBe(false);
      expect(fake.updated()).toBeNull();
    }
  });
  it("resets a valid prior-day counter and denies an exhausted current-day counter", async () => {
    process.env["APP_ENV"] = "development";
    const prior = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const rollover = fakeDatabase({ [OPENCLAW_ROUTINE_DEV_DATE_KEY]: prior, [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 30 });
    expect(await consumeOpenClawRoutineDevRequest(SERVICE, rollover.database)).toBe(true);
    expect(rollover.updated()?.metadata).toMatchObject({ [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: 1 });
    const today = new Date().toISOString().slice(0, 10);
    const exhausted = fakeDatabase({ [OPENCLAW_ROUTINE_DEV_DATE_KEY]: today, [OPENCLAW_ROUTINE_DEV_COUNTER_KEY]: OPENCLAW_ROUTINE_DEV_MAX_REQUESTS_PER_UTC_DAY });
    expect(await consumeOpenClawRoutineDevRequest(SERVICE, exhausted.database)).toBe(false);
    expect(exhausted.updated()).toBeNull();
  });
  it("fails closed for invalid service identity and non-DEV environment", async () => {
    process.env["APP_ENV"] = "production";
    const fake = fakeDatabase({});
    expect(await consumeOpenClawRoutineDevRequest(SERVICE, fake.database)).toBe(false);
    process.env["APP_ENV"] = "development";
    expect(await consumeOpenClawRoutineDevRequest({ ...SERVICE, authenticatedTokenHash: "bad" }, fake.database)).toBe(false);
  });
});
