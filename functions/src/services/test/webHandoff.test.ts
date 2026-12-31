/*
 * Unit tests for the app -> website sign-in hand-off: expiry, single use,
 * replay, malformed codes. In-memory store; no emulator, no network.
 *   npm run test:billing
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HandoffStore, StoredHandoff, HANDOFF_TTL_MS, hashHandoffCode, isWellFormedCode, issueHandoff, maskEmail,
  newHandoffCode, redeemHandoff,
} from "../webHandoff";

function memoryStore(): HandoffStore & { size: () => number; keys: () => string[] } {
  const m = new Map<string, StoredHandoff>();
  return {
    async put(h, v) {
      if (m.has(h)) throw new Error("exists");
      m.set(h, v);
    },
    async take(h) {
      const v = m.get(h) ?? null;
      m.delete(h);
      return v;
    },
    size: () => m.size,
    keys: () => [...m.keys()],
  };
}

const T0 = Date.UTC(2027, 0, 1, 12);

test("codes are 43-char base64url, random, and only their hash is stored", async () => {
  const store = memoryStore();
  const { code } = await issueHandoff(store, "uid1", T0);
  assert.ok(isWellFormedCode(code));
  assert.notEqual(code, newHandoffCode());
  assert.deepEqual(store.keys(), [hashHandoffCode(code)]);
  assert.ok(!store.keys().includes(code));
});

test("a fresh code redeems once for its uid", async () => {
  const store = memoryStore();
  const { code } = await issueHandoff(store, "uid1", T0);
  assert.deepEqual(await redeemHandoff(store, code, T0 + 1000), { ok: true, uid: "uid1" });
  assert.equal(store.size(), 0);
});

test("replay: the second redeem of the same code fails", async () => {
  const store = memoryStore();
  const { code } = await issueHandoff(store, "uid1", T0);
  await redeemHandoff(store, code, T0 + 1000);
  assert.deepEqual(await redeemHandoff(store, code, T0 + 2000), { ok: false, reason: "not_found" });
});

test("expiry: a code past 2 minutes fails and is still consumed", async () => {
  const store = memoryStore();
  const { code, expiresAtMs } = await issueHandoff(store, "uid1", T0);
  assert.equal(expiresAtMs, T0 + HANDOFF_TTL_MS);
  assert.deepEqual(await redeemHandoff(store, code, T0 + HANDOFF_TTL_MS), { ok: false, reason: "expired" });
  assert.equal(store.size(), 0);
  assert.deepEqual(await redeemHandoff(store, code, T0), { ok: false, reason: "not_found" });
});

test("just before expiry still works", async () => {
  const store = memoryStore();
  const { code } = await issueHandoff(store, "uid1", T0);
  assert.deepEqual(await redeemHandoff(store, code, T0 + HANDOFF_TTL_MS - 1), { ok: true, uid: "uid1" });
});

test("codes are bound to their own uid", async () => {
  const store = memoryStore();
  const a = await issueHandoff(store, "alice", T0);
  const b = await issueHandoff(store, "bob", T0);
  assert.deepEqual(await redeemHandoff(store, b.code, T0), { ok: true, uid: "bob" });
  assert.deepEqual(await redeemHandoff(store, a.code, T0), { ok: true, uid: "alice" });
});

test("malformed or guessed codes never reach the store", async () => {
  const store = memoryStore();
  await issueHandoff(store, "uid1", T0);
  for (const bad of [undefined, null, 42, "", "short", "x".repeat(44), "../../etc/passwd".padEnd(43, "a"), { code: "x" }]) {
    assert.deepEqual(await redeemHandoff(store, bad, T0), { ok: false, reason: "malformed" });
  }
  assert.deepEqual(await redeemHandoff(store, newHandoffCode(), T0), { ok: false, reason: "not_found" });
  assert.equal(store.size(), 1);
});

test("concurrent redeems: only one wins", async () => {
  const store = memoryStore();
  const { code } = await issueHandoff(store, "uid1", T0);
  const results = await Promise.all([redeemHandoff(store, code, T0), redeemHandoff(store, code, T0)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
});

test("account hint never contains the full email", () => {
  assert.equal(maskEmail("swathi@example.com"), "s****i@example.com");
  assert.equal(maskEmail("ab@x.io"), "a*@x.io");
  assert.equal(maskEmail("a@x.io"), "a*@x.io");
  assert.equal(maskEmail("Very.Long.Name@Example.COM"), "v******e@example.com");
  assert.equal(maskEmail(null), null);
  assert.equal(maskEmail("not-an-email"), null);
});
