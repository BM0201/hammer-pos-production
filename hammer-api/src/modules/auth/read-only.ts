/**
 * Perfil "Consulta" (rol global VIEWER): ve dinero, ventas y asistencia de hoy;
 * no puede cambiar nada. Regla única que usan el middleware (src/middleware.ts)
 * y requireCsrf (segundo candado para escrituras, por si el middleware no corre).
 *
 * Deny-by-default: un GET fuera de VIEWER_READ_PREFIXES se rechaza, así una
 * pantalla nueva no queda abierta para Consulta sin que alguien lo decida.
 */

export const READ_ONLY_ROLE = "VIEWER";
export const READ_ONLY_MESSAGE = "Modo consulta: solo puedes ver, no cambiar nada.";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Lo que Consulta puede leer: dinero, ventas, asistencia y lo que el armazón de la app necesita. */
const VIEWER_READ_PREFIXES = [
  "/api/auth",
  "/api/account/mfa",
  "/api/branches",
  "/api/master/branches",
  "/api/master/command-center",
  "/api/master/sales-orders",
  "/api/master/finance",
  "/api/finance",
  "/api/expenses",
  "/api/internal-freight",
  "/api/master/treasury",
  "/api/treasury/cash-position",
  "/api/payroll/attendance",
  "/api/master/operations/live-blockers",
];

/** Únicas escrituras permitidas: su propia sesión y su propia cuenta. */
const VIEWER_WRITE_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/heartbeat",
  "/api/auth/change-password",
  "/api/auth/verify-password",
  "/api/auth/mfa",
  "/api/account/mfa",
]);

export function isReadOnlySession(session: { globalRoles?: readonly string[]; roleCode?: string } | null | undefined): boolean {
  if (!session) return false;
  return session.roleCode === READ_ONLY_ROLE || Boolean(session.globalRoles?.includes(READ_ONLY_ROLE));
}

/** ¿Debe rechazarse esta petición para un usuario de Consulta? */
export function readOnlyBlocks(method: string, pathname: string): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) {
    return !VIEWER_READ_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  }
  return !VIEWER_WRITE_PATHS.has(pathname);
}
