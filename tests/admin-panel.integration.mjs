// Preparation: npm install --prefix tmp/admin-tests --no-audit --no-fund --no-package-lock react@19.2.0 react-test-renderer@19.2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "vite";

const testRequire = createRequire(new URL("../tmp/admin-tests/package.json", import.meta.url));
const projectRequire = createRequire(import.meta.url);
const React = projectRequire("react");
// The optional renderer must use the application's React instance for hooks.
testRequire.cache[testRequire.resolve("react")] = projectRequire.cache[projectRequire.resolve("react")];
const { act, create } = testRequire("react-test-renderer");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const server = await createServer({
  server: { middlewareMode: true },
});
const originalFetch = globalThis.fetch;
let renderer;
try {
  const { default: Panel } = await server.ssrLoadModule("/src/components/AdminUsersPanel.jsx");
  const id = "22222222-2222-4222-8222-222222222222";
  const profile = { id, user_id: "11111111-1111-4111-8111-111111111111", email: "person@example.com", full_name: "Pessoa de teste", status: "approved" };
  let devices = [{ fingerprint: "old-device", created_at: null }];
  let unauthorized = false;
  let conflict = false;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, ...options });
    const body = options.body ? JSON.parse(options.body) : null;
    const send = (value, status = 200) => new Response(JSON.stringify(value), { status });
    if (options.headers["X-Admin-Token"] !== "test-admin-token" || unauthorized) return send({ detail: "Unauthorized" }, 401);
    if (url === "/support-api/admin/session") return send({ ok: true });
    if (url.startsWith("/support-api/admin/users?")) return send({ items: [{ ...profile }], total: 1, page: 1, page_size: 25 });
    if (url === `/support-api/admin/users/${id}`) return send({ profile: { ...profile }, devices, auth: { auth_exists: true, email_confirmed: false } });
    if (url === `/support-api/admin/users/${id}/status`) {
      if (conflict) return send({ detail: "Cadastro alterado por outro administrador." }, 409);
      assert.equal(body.expected_status, profile.status);
      profile.status = body.status;
      return send({ ok: true });
    }
    if (url === `/support-api/admin/users/${id}/devices/remove`) {
      assert.equal(body.user_id, profile.user_id);
      assert.equal(body.fingerprint, "old-device");
      devices = [];
      return send({ ok: true });
    }
    if (url === "/support-api/admin/support/lookup") return send({ email: profile.email, user_id: profile.user_id, auth_exists: true, email_confirmed: false, profile_status: profile.status, can_generate: true });
    if (url === "/support-api/admin/support/otp") return send({ email: profile.email, code: "12345678", generated_at: "2026-12-02T18:00:00Z" });
    throw new Error(`Unexpected request: ${url}`);
  };
  const button = (label) => {
    const found = renderer.root.findAllByType("button").find((node) => node.children.join("") === label);
    assert.ok(found, `Button missing: ${label}`);
    return found;
  };
  const click = async (label) => act(async () => button(label).props.onClick());
  const content = () => JSON.stringify(renderer.toJSON());
  const enter = async (token) => {
    await act(async () => renderer.root.findByProps({ type: "password" }).props.onChange({ target: { value: token } }));
    await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  };

  await act(async () => { renderer = create(React.createElement(Panel)); });
  assert.ok(!content().includes(profile.email));
  await click("Abrir administra\u00e7\u00e3o");
  await enter("wrong-token");
  assert.equal(calls.filter((call) => call.url.includes("/users")).length, 0);
  assert.ok(renderer.root.findByProps({ role: "alert" }));
  await enter("test-admin-token");
  assert.ok(content().includes(profile.email));
  assert.equal(renderer.root.findAllByProps({ type: "password" }).length, 0);
  console.log("Login gates all user data and keeps token out of the logged-in form: OK");

  await act(async () => renderer.root.findByProps({ type: "search" }).props.onChange({ target: { value: "person@example.com" } }));
  await act(async () => renderer.root.findByType("select").props.onChange({ target: { value: "approved" } }));
  await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  const query = new URL(calls.at(-1).url, "http://localhost").searchParams;
  assert.equal(query.get("search"), profile.email);
  assert.equal(query.get("status"), "approved");
  await click("Gerenciar");
  assert.ok(content().includes("old-device"));
  const before = calls.length;
  await click("Bloquear cadastro");
  assert.equal(calls.length, before);
  await click("Confirmar altera\u00e7\u00e3o");
  assert.equal(profile.status, "block");
  await click("Aprovar cadastro");
  await click("Confirmar altera\u00e7\u00e3o");
  assert.equal(profile.status, "approved");
  conflict = true;
  await click("Bloquear cadastro");
  await click("Confirmar altera\u00e7\u00e3o");
  assert.ok(content().includes("Cadastro alterado por outro administrador."));
  conflict = false;
  await click("Remover dispositivo");
  await click("Confirmar altera\u00e7\u00e3o");
  assert.equal(devices.length, 0);
  console.log("Search, details, reviewed status actions, conflicts and scoped device removal: OK");

  await click("Atender autentica\u00e7\u00e3o");
  assert.equal(renderer.root.findByProps({ type: "email" }).props.value, profile.email);
  assert.equal(renderer.root.findAllByProps({ type: "password" }).length, 0);
  await act(async () => renderer.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  await click("Gerar c\u00f3digo de acesso");
  assert.equal(renderer.root.findByType("output").children.join(""), "12345678");
  assert.equal(calls.filter((call) => call.url.endsWith("/session") && call.headers["X-Admin-Token"] === "test-admin-token").length, 1);
  assert.ok(calls.slice(1).every((call) => call.headers["X-Admin-Token"] === "test-admin-token"));
  console.log("Support prefill, shared authenticated session and simulated OTP generation: OK");

  await click("Usu\u00e1rios");
  unauthorized = true;
  await click("Atualizar");
  assert.equal(renderer.root.findAllByProps({ type: "password" }).length, 1);
  assert.ok(!content().includes(profile.email));
  assert.ok(!content().includes("12345678"));
  unauthorized = false;
  await enter("test-admin-token");
  await click("Sair da administra\u00e7\u00e3o");
  assert.ok(!content().includes(profile.email));
  assert.equal(renderer.root.findByProps({ type: "password" }).props.value, "");
  console.log("401 and explicit logout clear private data and token: OK");
} finally {
  if (renderer) await act(async () => renderer.unmount());
  globalThis.fetch = originalFetch;
  await server.close();
}
