"use client";

import { useState, useEffect, type ReactNode } from "react";
import { useRouter, usePathname } from "next/navigation";
import { Toaster } from "react-hot-toast";
import { apiFetch, unwrapApiData, type ApiResponse } from "@/lib/client/api";
import { SessionContext } from "@/lib/client/session";
import { AppShellRouter } from "@/components/layout/app-shell-router";
import { PosShell } from "@/components/pos/pos-shell";
import { HammerSplash } from "@/components/layout/hammer-splash";
import type { SessionPayload } from "@/types/auth";

/** Routes that bypass the management shell and use PosShell instead. */
function isPosRoute(pathname: string): boolean {
  return (
    pathname.startsWith("/app/branch/sales/orders") ||
    pathname.startsWith("/app/branch/cashier/payments") ||
    pathname.startsWith("/app/branch/cash") ||
    pathname.startsWith("/app/branch/cash-destination") ||
    pathname.startsWith("/app/branch/approvals") ||
    pathname === "/app/branch"
  );
}

export default function AppLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [session, setSession] = useState<SessionPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);

  // Una sola vez al abrir la app: antes dependía de pathname y volvía a pedir
  // la sesión (y re-dibujaba toda la app) en cada cambio de página.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Recarga completa, no router.replace: con la sesión anulada la navegación suave a veces no llegaba y la pantalla se quedaba cargando.
    const toLogin = () => window.location.replace("/login");
    // Solo "sin sesión" (401) saca a la entrada. Red caída o servidor lento NO es perder la sesión:
    // se reintenta aquí mismo. Antes cualquier fallo mandaba a /login y la tablet quedaba yendo y viniendo.
    const load = async (attempt: number) => {
      try {
        const r = await apiFetch("/api/auth/session");
        if (cancelled) return;
        if (r.status === 401) return toLogin();
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = unwrapApiData((await r.json()) as ApiResponse<{ authenticated: boolean; user: SessionPayload & { mustChangePassword?: boolean } }>);
        if (cancelled) return;
        if (!data?.authenticated || !data.user) return toLogin();
        setSession({
          ...data.user,
          sessionVersion: data.user.sessionVersion ?? 0,
          mustChangePassword: data.user.mustChangePassword ?? false,
          exp: data.user.exp ?? Math.floor(Date.now() / 1000) + 3600,
        } as SessionPayload);
        setLoading(false);
      } catch {
        if (cancelled) return;
        setRetrying(attempt >= 1);
        timer = setTimeout(() => void load(attempt + 1), Math.min(2000 * (attempt + 1), 10_000));
      }
    };
    void load(0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [router]);

  const mustChangePassword = Boolean(session?.mustChangePassword) && pathname !== "/app/change-password";
  useEffect(() => {
    if (mustChangePassword) router.replace("/app/change-password");
  }, [mustChangePassword, router]);

  if (loading || !session || mustChangePassword) {
    return (
      <>
        <HammerSplash />
        {retrying ? (
          <p role="alert" style={{ position: "fixed", insetInline: 0, bottom: "12%", zIndex: 201, textAlign: "center", padding: "0 1rem", fontSize: "0.95rem", fontWeight: 600, color: "var(--color-text-secondary)" }}>
            Sin conexión con el servidor. Reintentando solo…
          </p>
        ) : null}
      </>
    );
  }

  const usePosShell = isPosRoute(pathname);

  return (
    <>
      <Toaster
        position="top-right"
        toastOptions={{
          duration: 3500,
          style: { borderRadius: "0.75rem", padding: "12px 16px", fontSize: "0.875rem" },
          success: { iconTheme: { primary: "#16a34a", secondary: "#fff" } },
          error: { iconTheme: { primary: "#dc2626", secondary: "#fff" } },
        }}
      />
      <SessionContext.Provider value={session}>
        {usePosShell ? (
          <PosShell session={session}>{children}</PosShell>
        ) : (
          <AppShellRouter session={session}>{children}</AppShellRouter>
        )}
      </SessionContext.Provider>
    </>
  );
}
