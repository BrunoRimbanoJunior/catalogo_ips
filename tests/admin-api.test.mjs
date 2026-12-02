import test from "node:test";
import assert from "node:assert/strict";
import { callAdmin } from "../src/lib/adminApi.mjs";

test("admin requests attach token and forbid caching", async (t) => {
  let request;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    request = { url, ...options };
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  assert.deepEqual(await callAdmin("secret", "/session"), { ok: true });
  assert.equal(request.url, "/support-api/admin/session");
  assert.equal(request.headers["X-Admin-Token"], "secret");
  assert.equal(request.cache, "no-store");
});

test("status action serializes only supplied payload", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { status: "block", expected_status: "approved" });
    return new Response(JSON.stringify({ ok: true }));
  });
  await callAdmin("secret", "/users/id/status", { method: "POST", body: { status: "block", expected_status: "approved" } });
});

test("unauthorized errors expose status for session termination", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ detail: "private upstream detail" }), { status: 401 }));
  await assert.rejects(callAdmin("secret", "/users"), (error) => error.status === 401 && !error.message.includes("private upstream"));
});

test("cooldown is reported without retrying credential generation", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(JSON.stringify({ detail: "Aguarde." }), { status: 429, headers: { "Retry-After": "50" } });
  });
  await assert.rejects(callAdmin("secret", "/support/otp", { method: "POST", body: {} }), /50 segundos/);
  assert.equal(calls, 1);
});

test("responses from a closed session cannot restore private data", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return new Response(JSON.stringify({ items: [{ email: "private@example.com" }] }));
  });
  await assert.rejects(callAdmin("secret", "/users", { signal: controller.signal }), { name: "AbortError" });
});

test("invalid responses explain local backend availability", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("proxy unavailable", { status: 502 }));
  await assert.rejects(callAdmin("secret", "/users"), /porta 8000/);
});
