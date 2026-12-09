import { NextResponse, type NextRequest } from "next/server";
import { decodeSession, makeSessionCookieName } from "@/modules/auth/session";
import { isReadOnlySession, readOnlyBlocks, READ_ONLY_MESSAGE } from "@/modules/auth/read-only";
import { fail } from "@/lib/api/response";

/**
 * Puerta de todo /api/*. Vive en src/ porque con un directorio src/ Next.js
 * ignora el middleware.ts de la raíz (el viejo nunca corrió: manifest vacío).
 * Corre en Node (Next 15.5) porque decodeSession usa node:crypto.
 *
 * Solo descarta lo obvio antes de llegar a la ruta; cada ruta sigue validando
 * su sesión y su CSRF de verdad (requireCsrf: BD + hash + vencimiento).
 * Sin rate limit general: el dueño lo dejó apagado (2026-12-09).
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024; // importes de Excel deben quedar ≤ 10 MB

/** Rutas que llegan sin cookie de sesión y se autentican solas. */
const NO_SESSION_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/session",
  "/api/auth/csrf",
  "/api/auth/mfa", // segundo paso del login: aún no hay sesión, valida su pendingToken
  "/api/agent/cameras/heartbeat", // agente de cámaras: Bearer token de la sucursal
  "/api/branch/receipt-upload", // Vercel Blob llama de vuelta sin cookie; la ruta valida sesión al pedir el token
]);

function isNoSessionPath(pathname: string): boolean {
  // Los cron validan Authorization: Bearer <CRON_SECRET> en la ruta.
  return NO_SESSION_PATHS.has(pathname) || pathname.startsWith("/api/cron/") || pathname.startsWith("/api/system/cron/");
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();
  const isMutation = !SAFE_METHODS.has(method);

  const contentLength = Number(request.headers.get("content-length"));
  if (isMutation && Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
    return fail("PAYLOAD_TOO_LARGE", "El envío es demasiado grande (máximo 10 MB).", 413);
  }

  const token = request.cookies.get(makeSessionCookieName())?.value;
  const session = token ? decodeSession(token) : null;

  // Candado del perfil Consulta (VIEWER): va antes de las excepciones para que tampoco suba recibos.
  if (isReadOnlySession(session) && readOnlyBlocks(method, pathname)) {
    return fail("FORBIDDEN_READ_ONLY", READ_ONLY_MESSAGE, 403);
  }

  if (isNoSessionPath(pathname)) return NextResponse.next();

  if (!session) return fail("UNAUTHENTICATED", "Unauthorized", 401);

  // Chequeo superficial (solo que venga el encabezado); mismo código que requireCsrf para que apiFetch reintente.
  if (isMutation && !request.headers.get("x-csrf-token")) {
    return fail("INVALID_CSRF_TOKEN", "CSRF invalido", 403);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/api/:path*"],
  runtime: "nodejs",
};
