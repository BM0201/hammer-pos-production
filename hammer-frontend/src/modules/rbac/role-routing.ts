import type { Route } from "next";
import { PAYMENT_QUEUE_SCREEN_ENABLED } from "@/lib/pos-ui";

export type AppRoleCode =
  | "SYSTEM_ADMIN"
  | "OWNER"
  | "MASTER"
  | "BRANCH_ADMIN"
  | "SALES"
  | "CASHIER"
  | "WAREHOUSE"
  | string;

export function isSystemAdminRole(roleCode: string, globalRoles?: readonly string[]) {
  return roleCode === "SYSTEM_ADMIN" || Boolean(globalRoles?.includes("SYSTEM_ADMIN"));
}

export function isOwnerRole(roleCode: string, globalRoles?: readonly string[]) {
  return roleCode === "OWNER" || Boolean(globalRoles?.includes("OWNER"));
}

export function isMasterRole(roleCode: string, globalRoles?: readonly string[]) {
  return roleCode === "MASTER" || Boolean(globalRoles?.includes("MASTER"));
}

/** Contador — rol global de solo-contabilidad. */
export function isAccountantRole(roleCode: string, globalRoles?: readonly string[]) {
  return roleCode === "ACCOUNTANT" || Boolean(globalRoles?.includes("ACCOUNTANT"));
}

/** Consulta — rol global de solo ver (dinero, ventas, asistencia). NO es master: los botones de master quedan ocultos. */
export function isViewerRole(roleCode: string, globalRoles?: readonly string[]) {
  return roleCode === "VIEWER" || Boolean(globalRoles?.includes("VIEWER"));
}

/** OWNER has at least MASTER-level access */
export function isMasterOrAbove(roleCode: string, globalRoles?: readonly string[]) {
  return isMasterRole(roleCode, globalRoles) || isOwnerRole(roleCode, globalRoles) || isSystemAdminRole(roleCode, globalRoles);
}

export function resolveRoleHome(roleCode: AppRoleCode, globalRoles: readonly string[] = []): Route {
  if (isSystemAdminRole(roleCode, globalRoles)) return "/app/system-admin";
  if (isOwnerRole(roleCode, globalRoles)) return "/app/owner";
  if (isMasterRole(roleCode, globalRoles)) return "/app/master";
  // Contador: aterriza directamente en Finanzas & Contabilidad (única área que ve).
  if (isAccountantRole(roleCode, globalRoles)) return "/app/master/finance";
  if (isViewerRole(roleCode, globalRoles)) return "/app/master";
  if (roleCode === "BRANCH_ADMIN" || roleCode === "SALES") return "/app/branch/sales/orders";
  // Con Cobros apagado (PAYMENT_QUEUE_SCREEN_ENABLED), caja entra a su hoja de caja.
  if (roleCode === "CASHIER") return PAYMENT_QUEUE_SCREEN_ENABLED ? "/app/branch/cashier/payments" : "/app/branch/cash";
  if (roleCode === "WAREHOUSE") return "/app/branch/warehouse/dispatch";
  return "/app/branch";
}
