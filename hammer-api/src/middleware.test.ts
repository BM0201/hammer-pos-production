import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import { encodeSession, makeSessionCookieName } from "@/modules/auth/session";

const cookieFor = (roleCode: string) =>
  `${makeSessionCookieName()}=${encodeSession({
    userId: "u1", username: "x", roleCode, globalRoles: [roleCode],
    branchIds: [], branchMemberships: [], primaryBranchId: null, sessionVersion: 1, exp: Date.now() + 60_000,
  } as never)}`;

const call = (method: string, path: string, headers: Record<string, string> = {}) =>
  middleware(new NextRequest(`http://x${path}`, { method, headers }));

test("sin sesión: 401, salvo las rutas que se autentican solas", () => {
  assert.equal(call("GET", "/api/master/command-center").status, 401);
  assert.equal(call("POST", "/api/branch/expenses").status, 401);
  for (const path of [
    "/api/auth/login", "/api/auth/session", "/api/auth/csrf", "/api/auth/mfa",
    "/api/agent/cameras/heartbeat", "/api/branch/receipt-upload",
    "/api/cron/cleanup", "/api/system/cron/operational-automation",
  ]) {
    assert.equal(call("POST", path).status, 200, path);
  }
});

test("con sesión: escrituras sin x-csrf-token se rechazan como CSRF inválido", async () => {
  const cookie = cookieFor("MASTER");
  const res = call("POST", "/api/branch/expenses", { cookie });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, "INVALID_CSRF_TOKEN");
  assert.equal(call("POST", "/api/branch/expenses", { cookie, "x-csrf-token": "t" }).status, 200);
  assert.equal(call("GET", "/api/master/command-center", { cookie }).status, 200);
});

test("envíos de más de 10 MB: 413", () => {
  assert.equal(call("POST", "/api/auth/login", { "content-length": String(11 * 1024 * 1024) }).status, 413);
  assert.equal(call("POST", "/api/auth/login", { "content-length": String(1024) }).status, 200);
});

test("Consulta tampoco puede subir recibos por la ruta sin sesión", () => {
  assert.equal(call("POST", "/api/branch/receipt-upload", { cookie: cookieFor("VIEWER") }).status, 403);
});
