import test from "node:test";
import assert from "node:assert/strict";
import { isReadOnlySession, readOnlyBlocks } from "./read-only";

test("Consulta no puede escribir nada fuera de su propia cuenta", () => {
  assert.equal(readOnlyBlocks("POST", "/api/master/sales-orders/abc/cancel"), true);
  assert.equal(readOnlyBlocks("PATCH", "/api/master/treasury/bank-accounts/x"), true);
  assert.equal(readOnlyBlocks("DELETE", "/api/expenses/x"), true);
  assert.equal(readOnlyBlocks("POST", "/api/payroll/attendance/roll-call/x/confirm"), true);
  assert.equal(readOnlyBlocks("POST", "/api/users"), true);
  assert.equal(readOnlyBlocks("POST", "/api/auth/logout"), false);
  assert.equal(readOnlyBlocks("post", "/api/auth/change-password"), false);
});

test("Consulta lee dinero, ventas y asistencia, y nada más", () => {
  assert.equal(readOnlyBlocks("GET", "/api/master/command-center"), false);
  assert.equal(readOnlyBlocks("GET", "/api/master/sales-orders/abc"), false);
  assert.equal(readOnlyBlocks("GET", "/api/master/finance/summary"), false);
  assert.equal(readOnlyBlocks("GET", "/api/master/treasury/position"), false);
  assert.equal(readOnlyBlocks("GET", "/api/payroll/attendance/roll-call/pending"), false);
  assert.equal(readOnlyBlocks("GET", "/api/users"), true);
  assert.equal(readOnlyBlocks("GET", "/api/payroll/runs"), true);
  assert.equal(readOnlyBlocks("GET", "/api/employees"), true);
  assert.equal(readOnlyBlocks("GET", "/api/master/security/alerts"), true);
  // el prefijo cuenta por segmento: /api/finance no abre /api/finance-x
  assert.equal(readOnlyBlocks("GET", "/api/financex"), true);
});

test("solo el rol VIEWER es de consulta", () => {
  assert.equal(isReadOnlySession({ roleCode: "VIEWER", globalRoles: ["VIEWER"] }), true);
  assert.equal(isReadOnlySession({ roleCode: "MASTER", globalRoles: ["MASTER"] }), false);
  assert.equal(isReadOnlySession(null), false);
});

test("requireCsrf corta la escritura de Consulta aunque el middleware no corra", async () => {
  const { requireCsrf } = await import("@/modules/security/csrf");
  const viewer = { userId: "u1", username: "consulta", roleCode: "VIEWER", globalRoles: ["VIEWER"] } as never;
  await assert.rejects(
    requireCsrf(new Request("http://x/api/master/sales-orders/1/cancel", { method: "POST" }), viewer),
    /FORBIDDEN_READ_ONLY/,
  );
});

test("el middleware responde 403 a Consulta en escrituras y pantallas fuera de lo permitido", async () => {
  const { NextRequest } = await import("next/server");
  const { middleware } = await import("@/middleware");
  const { encodeSession, makeSessionCookieName } = await import("@/modules/auth/session");
  const token = encodeSession({
    userId: "u1", username: "consulta", roleCode: "VIEWER", globalRoles: ["VIEWER"],
    branchIds: [], branchMemberships: [], primaryBranchId: null, exp: Date.now() + 60_000,
  } as never);
  const call = (method: string, path: string) =>
    middleware(new NextRequest(`http://x${path}`, { method, headers: { cookie: `${makeSessionCookieName()}=${token}` } }));
  assert.equal(call("POST", "/api/master/sales-orders/1/cancel").status, 403);
  assert.equal(call("GET", "/api/users").status, 403);
  assert.notEqual(call("GET", "/api/master/command-center").status, 403);
  // sin sesión de Consulta no toca nada
  assert.notEqual(middleware(new NextRequest("http://x/api/users", { method: "POST" })).status, 403);
});
