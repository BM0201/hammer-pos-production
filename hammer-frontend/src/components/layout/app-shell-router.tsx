"use client";

import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { useSelectedLayoutSegments, useRouter } from "next/navigation";
import type { Route } from "next";
import type { ReactNode } from "react";
import type { SessionPayload } from "@/types/auth";
import { AppSidebar } from "@/components/navigation/app-sidebar";
import { RoleBadge } from "@/components/ui/role-badge";
import { AppFooter } from "@/components/layout/app-footer";
import { BranchSelector } from "@/components/branch-selector";
import { ChevronLeft, Eye, LogOut } from "lucide-react";
import { isViewerRole } from "@/modules/rbac/role-routing";
import { Button } from "@/components/ui/button";
import { applyUserTheme } from "@/components/ui/theme-toggle";
import { apiFetch } from "@/lib/client/api";
import { getRoleColor } from "@/lib/role-colors";
import { useAuthHeartbeat } from "@/hooks/use-auth-heartbeat";

type ShellSession = Pick<
  SessionPayload,
  "userId" | "username" | "roleCode" | "globalRoles" | "branchMemberships" | "branchIds" | "primaryBranchId" | "effectiveCapabilities" | "themePreference"
>;

const MODULE_META: Record<string, { title: string; subtitle: string }> = {
  master: {
    title: "Centro Master",
    subtitle: "Control global de sucursales, usuarios, inventario y decisiones.",
  },
  branch: {
    title: "Operación de sucursal",
    subtitle: "Ventas, caja, despacho e inventario operativo.",
  },
  owner: {
    title: "Owner",
    subtitle: "Configuracion global de modulos y permisos.",
  },
  "system-admin": {
    title: "System Admin",
    subtitle: "Roles, permisos y salud tecnica del sistema.",
  },
};

const SECTION_META: Record<string, { title: string; subtitle: string }> = {
  branches: { title: "Sucursales", subtitle: "Estructura, estado y configuracion operativa." },
  users: { title: "RRHH", subtitle: "Tus trabajadores: asistencia, turnos, pagos y accesos." },
  // prompt-inventario-inicio-fix.md §1.3 — misma razón que "inventory" abajo: InventoryTopbar ya dice "Inventario".
  "catalog-inventory": { title: "", subtitle: "" },
  brain: { title: "Centro de Decisiones", subtitle: "Qué necesita tu atención hoy, en qué sucursal y dónde se resuelve." },
  reports: { title: "Reportes", subtitle: "Indicadores y consultas para seguimiento gerencial." },
  approvals: { title: "Aprobaciones", subtitle: "Solicitudes pendientes, evidencia y resoluciones." },
  audit: { title: "Auditoria", subtitle: "Bitacora de cambios y actividad sensible." },
  "cash-boxes": { title: "Cajas", subtitle: "Sesiones, diferencias y control de efectivo." },
  // prompt-inventario-inicio-fix.md §1.3 — InventoryTopbar (fila 1) ya
  // muestra "Inventario"; el encabezado global queda solo con lo global
  // (rol, sucursal, usuario, salir) para no repetir el título dos veces.
  inventory: { title: "", subtitle: "" },
  // Igual que inventory: la página trae su propio título; sin esto el
  // encabezado caía en "Centro Master", que es el nombre de la portada.
  treasury: { title: "", subtitle: "" },
  finance: { title: "", subtitle: "" },
  dispatch: { title: "Despacho", subtitle: "Preparacion, carga, ruta y entrega de ordenes." },
  payments: { title: "Pagos", subtitle: "Ordenes pendientes y confirmacion de cobro." },
  orders: { title: "Ventas", subtitle: "Ordenes, tickets y seguimiento comercial." },
  settings: { title: "Configuración", subtitle: "Ajustes globales del sistema." },
  "module-config": { title: "Modulos", subtitle: "Capacidades disponibles para la operacion." },
  "role-config": { title: "Roles y permisos", subtitle: "Matriz de acceso por perfil y modulo." },
};

function resolveHeaderMeta(segments: string[]) {
  const root = segments[0] ?? "master";

  // prompt-historial-sucursal.md Fase 2.3 — segments[1] === "sales" matchea
  // TANTO /branch/sales/orders (POS) como la nueva /branch/sales/history:
  // sin este caso más específico primero, el historial se mostraba con el
  // header sticky "Punto de Venta / Captura de tickets…", que no le
  // corresponde.
  if (root === "branch" && segments[1] === "sales" && segments[2] === "history") {
    return { title: "Historial de ventas", subtitle: "Ordenes, devoluciones y anulaciones de la sucursal." };
  }
  if (root === "branch" && segments[1] === "sales") {
    return { title: "Punto de Venta", subtitle: "Captura de tickets." };
  }
  // Esta pantalla no trae título propio: sin esto quedaría sin nombre.
  if (root === "branch" && segments[1] === "operations") {
    return { title: "Operación de hoy", subtitle: "Ventas, caja y pendientes del día." };
  }
  if (root === "branch" && segments[1] === "cashier") {
    return { title: "Caja & Cobros", subtitle: "Cobro operativo y control de caja en tiempo real." };
  }

  const section = [...segments].reverse().find((segment) => SECTION_META[segment]);
  if (section) return SECTION_META[section];
  // El título del módulo es el de su portada: en una pantalla de adentro salía "Centro Master" sobre Madera, Pedidos, etc.
  return segments.length > 1 ? { title: "", subtitle: "" } : MODULE_META[root] ?? MODULE_META.master;
}

export function AppShellRouter({
  session,
  children,
}: {
  session: ShellSession;
  children: ReactNode;
}) {
  const router = useRouter();
  const segments = useSelectedLayoutSegments();
  const headerMeta = useMemo(() => resolveHeaderMeta(segments), [segments]);
  const canReturnToModules = segments[0] !== "branch" && segments.length > 1;
  const [loggingOut, setLoggingOut] = useState(false);

  const roleCfg = getRoleColor(session.roleCode);

  // Apply this user's stored theme once the session is known — useLayoutEffect
  // (no useEffect) porque el login es una navegación cliente (router.push, no
  // reload): el script pre-paint de layout.tsx no vuelve a correr, así que
  // este es el único punto donde se corrige el tema antes de que el usuario
  // vea el primer paint del shell real. useEffect deja un frame con el tema
  // del usuario anterior (terminal compartida); useLayoutEffect corre
  // sincrónico ANTES de que el navegador pinte.
  useLayoutEffect(() => {
    applyUserTheme(session.userId, session.themePreference);
  }, [session.userId, session.themePreference]);

  const handleLogout = useCallback(async () => {
    setLoggingOut(true);
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* redirect anyway */
    } finally {
      // Navegación dura: descarta el estado en memoria del SPA (caches de
      // CSRF/sesión) en lugar de mantener el shell vivo con datos del usuario.
      window.location.assign("/login");
    }
  }, []);

  useAuthHeartbeat({ branchId: session.primaryBranchId, currentModule: segments[0] ?? "app" });

  return (
    <div className="flex min-h-screen bg-[var(--color-page-bg)]">
      <AppSidebar
        roleCode={session.roleCode}
        globalRoles={session.globalRoles}
        branchMemberships={session.branchMemberships}
        effectiveCapabilities={session.effectiveCapabilities}
        branchIds={session.branchIds}
        primaryBranchId={session.primaryBranchId}
        username={session.username}
        userId={session.userId}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* ── Sticky top header ── */}
        <header className="sticky top-0 z-30 border-b border-[var(--color-border)] bg-[var(--color-surface)]/96 shadow-[0_1px_3px_rgba(15,23,42,0.04)] backdrop-blur-md">
          {/* Role accent bar — 2px gradient strip tied to current user role */}
          <div
            className="h-[2px]"
            style={{
              background: `linear-gradient(90deg, var(--color-${roleCfg.cssPrefix}-500), var(--color-${roleCfg.cssPrefix}-300), transparent)`,
            }}
          />

          <div className="flex min-h-[3.5rem] items-center justify-between gap-4 px-5 py-2.5 lg:px-8">
            {/* Left — back btn + title */}
            <div className="ml-12 flex min-w-0 items-center gap-3 md:ml-0">
              {canReturnToModules && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  title="Volver a modulos"
                  onClick={() => router.push(`/app/${segments[0]}` as Route)}
                  icon={<ChevronLeft className="h-4 w-4" />}
                >
                  <span className="sr-only">Volver a modulos</span>
                </Button>
              )}

              {/* Role icon dot */}
              <div
                className="hidden h-8 w-8 items-center justify-center rounded-lg sm:flex flex-shrink-0"
                style={{
                  background: `color-mix(in srgb, var(--color-${roleCfg.cssPrefix}-100) 70%, transparent)`,
                }}
              >
                <div
                  className="h-3 w-3 rounded-full"
                  style={{ background: `var(--color-${roleCfg.cssPrefix}-500)` }}
                />
              </div>

              {headerMeta.title ? (
                <div className="hidden min-w-0 sm:block">
                  <div className="flex items-center gap-2">
                    <h1 className="truncate text-sm font-bold text-[var(--color-text)] sm:text-[0.9375rem]">
                      {headerMeta.title}
                    </h1>
                    <RoleBadge roleCode={session.roleCode} size="sm" />
                  </div>
                  <p className="hidden truncate text-xs text-[var(--color-text-muted)] md:block leading-tight">
                    {headerMeta.subtitle}
                  </p>
                </div>
              ) : (
                // prompt-inventario-inicio-fix.md §1.3 — "o queda solo lo
                // global (usuario, salir)": sin título/subtítulo acá
                // (InventoryTopbar ya lo muestra), solo el rol.
                <span className="hidden sm:inline-flex"><RoleBadge roleCode={session.roleCode} size="sm" /></span>
              )}
            </div>

            {/* Right — branch selector + theme toggle + user + logout */}
            <div className="flex shrink-0 items-center gap-2 sm:gap-2.5">
              <BranchSelector
                branchIds={session.branchIds}
                primaryBranchId={session.primaryBranchId}
              />

              {/* Username chip */}
              <div className="hidden max-w-[140px] truncate rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-alt)] px-2.5 py-1.5 lg:flex items-center gap-2">
                <div
                  className="h-5 w-5 rounded-full flex items-center justify-center text-[0.5625rem] font-bold text-white flex-shrink-0"
                  style={{ background: `var(--color-${roleCfg.cssPrefix}-600)` }}
                >
                  {session.username.charAt(0).toUpperCase()}
                </div>
                <span className="text-xs text-[var(--color-text-muted)] truncate">{session.username}</span>
              </div>

              {/* Logout */}
              <Button
                variant="ghost"
                size="sm"
                type="button"
                disabled={loggingOut}
                onClick={handleLogout}
                title="Cerrar sesion"
                className="text-[var(--color-text-soft)] hover:text-[var(--color-danger-600)] hover:bg-[var(--color-danger-50)]"
                icon={<LogOut className="h-4 w-4" />}
              >
                <span className="hidden sm:inline text-xs">{loggingOut ? "Saliendo..." : "Salir"}</span>
              </Button>
            </div>
          </div>
        </header>

        <main className="flex-1 p-5 lg:p-8 animate-fade-in-up">
          {isViewerRole(session.roleCode, session.globalRoles) && (
            <p
              role="status"
              className="mb-4 flex items-center gap-2 rounded-lg border border-[var(--color-accountant-200)] bg-[var(--color-accountant-50)] px-3 py-2 text-[12.5px] font-medium text-[var(--color-accountant-700)]"
            >
              <Eye className="h-4 w-4 flex-shrink-0" aria-hidden />
              Modo consulta: puedes ver dinero, ventas y quién vino; no puedes cambiar nada.
            </p>
          )}
          {children}
        </main>

        <AppFooter />
      </div>
    </div>
  );
}
