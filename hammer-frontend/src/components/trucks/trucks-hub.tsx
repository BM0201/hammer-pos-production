"use client";

import { useCallback, useEffect, useState } from "react";
import type { Route } from "next";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ChevronRight, Truck as TruckIcon, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { showToast } from "@/components/ui/toast";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { fmtDate, money } from "@/lib/format";

/**
 * Camiones: la flota en una portada (?sec=…), igual que RRHH. Cada camión
 * lleva sus datos y cómo se paga; cada pago es un gasto de Transporte ligado
 * al camión que sale de la gaveta o de una cuenta de banco (Tesorería).
 */

type Branch = { id: string; code: string; name: string };
type Employee = { id: string; fullName: string; isActive: boolean };
type Concept = { id: string; name: string };
type BankAccount = { id: string; bankName: string; accountAlias: string };
type Truck = {
  id: string;
  name: string;
  plate: string | null;
  brand: string | null;
  model: string | null;
  year: number | null;
  capacity: string | null;
  capacityUnit: "TON" | "M3" | null;
  truckType: string | null;
  branchId: string | null;
  driverEmployeeId: string | null;
  ownership: "OWN" | "RENTED";
  payee: string | null;
  paymentMethod: "CASH" | "BANK" | "CREDIT" | null;
  paymentAmount: string | null;
  paymentFrequency: "MONTHLY" | "PER_TRIP" | "OTHER" | null;
  notes: string | null;
  isActive: boolean;
  totalPaid: string;
  branch: { code: string; name: string } | null;
  driver: { fullName: string } | null;
};
type PaymentRow = { id: string; date: string; concept: string; description: string; payee: string | null; receiptNumber: string | null; amount: number; method: string };

const OWNERSHIP = { OWN: "Propio", RENTED: "Alquilado / fletado" } as const;
const PAY_METHOD = { CASH: "En efectivo", BANK: "Transferencia o banco", CREDIT: "A crédito con el proveedor" } as const;
const FREQUENCY = { MONTHLY: "al mes", PER_TRIP: "por viaje", OTHER: "" } as const;
const UNIT = { TON: "toneladas", M3: "m³" } as const;

const SECTIONS = [
  { key: "camiones", icon: TruckIcon, title: "Tus camiones", desc: "Placa, marca, capacidad, chofer, sucursal y cómo se paga cada uno. Agregar, editar o dar de baja." },
  { key: "pagos", icon: Wallet, title: "Pagos de los camiones", desc: "Cuota, alquiler, combustible, mantenimiento: con qué se pagó y cuánto va en total." },
] as const;
type SectionKey = (typeof SECTIONS)[number]["key"];

const selectClass = "hm-input w-full rounded-lg text-sm";

async function send(url: string, method: string, body: unknown) {
  const res = await apiFetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) {
    const raw = await res.json().catch(() => null);
    throw new Error(raw?.error?.message ?? "No se pudo guardar");
  }
  return res;
}

async function getList<T>(url: string): Promise<T[]> {
  const raw = await apiFetch(url).then((r) => r.json()).catch(() => null);
  const data = unwrapApiData(raw);
  return Array.isArray(data) ? (data as T[]) : [];
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1 text-xs font-medium text-[var(--color-text-secondary)]">
      <span>{label}</span>
      {children}
    </label>
  );
}

function howPaid(t: Truck) {
  if (!t.paymentMethod && !t.paymentAmount) return "Sin decir";
  const amount = t.paymentAmount && Number(t.paymentAmount) > 0 ? `${money(t.paymentAmount)} ${t.paymentFrequency ? FREQUENCY[t.paymentFrequency] : ""}`.trim() : "";
  return [t.paymentMethod ? PAY_METHOD[t.paymentMethod] : "", amount, t.payee ? `a ${t.payee}` : ""].filter(Boolean).join(" · ");
}

const emptyForm = {
  name: "", plate: "", brand: "", model: "", year: "", truckType: "", capacity: "", capacityUnit: "TON",
  branchId: "", driverEmployeeId: "", ownership: "OWN", payee: "", paymentMethod: "", paymentAmount: "", paymentFrequency: "MONTHLY", notes: "",
};

function TruckFormDialog({ truck, branches, employees, onClose, onSaved }: {
  truck: Truck | null; branches: Branch[]; employees: Employee[]; onClose: () => void; onSaved: () => void;
}) {
  const [form, setForm] = useState(() =>
    truck
      ? Object.fromEntries(Object.keys(emptyForm).map((k) => [k, String((truck as Record<string, unknown>)[k] ?? (emptyForm as Record<string, string>)[k])])) as typeof emptyForm
      : emptyForm,
  );
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof emptyForm) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  async function save() {
    if (!form.name.trim()) { showToast("error", "Ponle un nombre al camión"); return; }
    const num = (v: string) => (v.trim() ? Number(v) : null);
    setBusy(true);
    try {
      await send(truck ? `/api/internal-freight/trucks/${truck.id}` : "/api/internal-freight/trucks", truck ? "PATCH" : "POST", {
        name: form.name, plate: form.plate || null, brand: form.brand || null, model: form.model || null, year: num(form.year),
        truckType: form.truckType || null, capacity: num(form.capacity), capacityUnit: form.capacity ? form.capacityUnit : null,
        branchId: form.branchId || null, driverEmployeeId: form.driverEmployeeId || null, ownership: form.ownership, payee: form.payee || null,
        paymentMethod: form.paymentMethod || null, paymentAmount: num(form.paymentAmount), paymentFrequency: form.paymentAmount ? form.paymentFrequency : null,
        notes: form.notes || null,
      });
      showToast("success", truck ? "Camión guardado" : "Camión agregado");
      onSaved();
    } catch (e) {
      showToast("error", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={truck ? `Editar ${truck.name}` : "Agregar camión"}
      onClose={onClose}
      busy={busy}
      size="lg"
      footer={<><Button variant="secondary" onClick={onClose} disabled={busy}>Cancelar</Button><Button onClick={save} loading={busy}>Guardar</Button></>}
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Nombre"><Input data-autofocus value={form.name} onChange={set("name")} placeholder="Volquete blanco" /></Field>
          <Field label="Placa"><Input value={form.plate} onChange={set("plate")} placeholder="M 123-456" /></Field>
          <Field label="Tipo"><Input value={form.truckType} onChange={set("truckType")} placeholder="Volquete, plataforma, pick-up…" /></Field>
          <Field label="Marca"><Input value={form.brand} onChange={set("brand")} /></Field>
          <Field label="Modelo"><Input value={form.model} onChange={set("model")} /></Field>
          <Field label="Año"><Input type="number" inputMode="numeric" value={form.year} onChange={set("year")} /></Field>
          <Field label="Capacidad"><Input type="number" inputMode="decimal" min="0" step="0.01" value={form.capacity} onChange={set("capacity")} /></Field>
          <Field label="En">
            <select className={selectClass} value={form.capacityUnit} onChange={set("capacityUnit")}>
              <option value="TON">Toneladas</option><option value="M3">Metros cúbicos (m³)</option>
            </select>
          </Field>
          <Field label="Sucursal">
            <select className={selectClass} value={form.branchId} onChange={set("branchId")}>
              <option value="">Ninguna</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </select>
          </Field>
          <Field label="Chofer de siempre">
            <select className={selectClass} value={form.driverEmployeeId} onChange={set("driverEmployeeId")}>
              <option value="">Ninguno</option>
              {employees.filter((e) => e.isActive || e.id === form.driverEmployeeId).map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
          </Field>
        </div>

        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Cómo se paga</h3>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="El camión es">
              <select className={selectClass} value={form.ownership} onChange={set("ownership")}>
                <option value="OWN">Propio</option><option value="RENTED">Alquilado / fletado</option>
              </select>
            </Field>
            <Field label="Se paga">
              <select className={selectClass} value={form.paymentMethod} onChange={set("paymentMethod")}>
                <option value="">Sin decir</option>
                {Object.entries(PAY_METHOD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </Field>
            <Field label="A quién se le paga"><Input value={form.payee} onChange={set("payee")} placeholder="Dueño, banco, financiera…" /></Field>
            <Field label="Cuota o pago (C$)"><Input type="number" inputMode="decimal" min="0" step="0.01" value={form.paymentAmount} onChange={set("paymentAmount")} /></Field>
            <Field label="Cada cuánto">
              <select className={selectClass} value={form.paymentFrequency} onChange={set("paymentFrequency")}>
                <option value="MONTHLY">Al mes</option><option value="PER_TRIP">Por viaje</option><option value="OTHER">Otro</option>
              </select>
            </Field>
          </div>
        </div>
        <Field label="Notas"><Input value={form.notes} onChange={set("notes")} /></Field>
      </div>
    </Dialog>
  );
}

function TrucksList({ trucks, branches, employees, reload, openPayments }: {
  trucks: Truck[]; branches: Branch[]; employees: Employee[]; reload: () => void; openPayments: (id: string) => void;
}) {
  const [editing, setEditing] = useState<Truck | "new" | null>(null);

  async function toggleActive(t: Truck) {
    if (t.isActive && !window.confirm(`¿Dar de baja ${t.name}? Sus pagos se quedan guardados.`)) return;
    try {
      await send(`/api/internal-freight/trucks/${t.id}`, "PATCH", { isActive: !t.isActive });
      showToast("success", t.isActive ? "Camión dado de baja" : "Camión activo otra vez");
      reload();
    } catch (e) {
      showToast("error", (e as Error).message);
    }
  }

  return (
    <div className="space-y-3">
      <Button onClick={() => setEditing("new")}>Agregar camión</Button>
      {trucks.length === 0 && <p className="text-sm text-[var(--color-text-secondary)]">Todavía no hay camiones. Toca <b>Agregar camión</b>.</p>}
      <div className="grid gap-2 lg:grid-cols-2">
        {trucks.map((t) => (
          <div key={t.id} className={`hm-module-card space-y-2 p-3 ${t.isActive ? "" : "opacity-60"}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-sm font-semibold text-[var(--color-text)]">
                {t.name}{t.plate ? ` · ${t.plate}` : ""}{t.isActive ? "" : " · De baja"}
              </span>
              <span className="text-xs text-[var(--color-text-secondary)]">{OWNERSHIP[t.ownership]}</span>
            </div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
              <dt className="text-[var(--color-text-muted)]">Camión</dt>
              <dd>{[t.truckType, t.brand, t.model, t.year].filter(Boolean).join(" ") || "—"}</dd>
              <dt className="text-[var(--color-text-muted)]">Capacidad</dt>
              <dd>{t.capacity ? `${Number(t.capacity)} ${t.capacityUnit ? UNIT[t.capacityUnit] : ""}` : "—"}</dd>
              <dt className="text-[var(--color-text-muted)]">Sucursal</dt>
              <dd>{t.branch?.code ?? "—"}</dd>
              <dt className="text-[var(--color-text-muted)]">Chofer</dt>
              <dd>{t.driver?.fullName ?? "—"}</dd>
              <dt className="text-[var(--color-text-muted)]">Cómo se paga</dt>
              <dd>{howPaid(t)}</dd>
              <dt className="text-[var(--color-text-muted)]">Pagado en total</dt>
              <dd className="font-semibold">{money(t.totalPaid)}</dd>
            </dl>
            {t.notes && <p className="text-xs text-[var(--color-text-secondary)]">{t.notes}</p>}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => openPayments(t.id)}>Ver pagos</Button>
              <Button size="sm" variant="secondary" onClick={() => setEditing(t)}>Editar</Button>
              <Button size="sm" variant="ghost" onClick={() => toggleActive(t)}>{t.isActive ? "Dar de baja" : "Activar"}</Button>
            </div>
          </div>
        ))}
      </div>
      {editing && (
        <TruckFormDialog
          truck={editing === "new" ? null : editing}
          branches={branches}
          employees={employees}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); reload(); }}
        />
      )}
    </div>
  );
}

function PaymentDialog({ truck, branches, onClose, onSaved }: { truck: Truck; branches: Branch[]; onClose: () => void; onSaved: () => void }) {
  const [concepts, setConcepts] = useState<Concept[]>([]);
  const [accounts, setAccounts] = useState<BankAccount[]>([]);
  const [form, setForm] = useState({
    conceptId: "", amount: truck.paymentAmount ? String(Number(truck.paymentAmount)) : "", method: truck.paymentMethod === "BANK" ? "BANK" : "CASH_DRAWER",
    branchId: truck.branchId ?? "", accountId: "", payee: truck.payee ?? "", receiptNumber: "", description: "",
  });
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  useEffect(() => {
    void getList<Concept>("/api/master/finance/expense-concepts?category=TRANSPORT").then(setConcepts);
    void getList<BankAccount>("/api/master/treasury/bank-accounts?forPayments=true").then(setAccounts);
  }, []);

  async function save() {
    if (!form.conceptId) { showToast("error", "Elige qué se pagó"); return; }
    if (!(Number(form.amount) > 0)) { showToast("error", "Escribe cuánto se pagó"); return; }
    if (form.method === "CASH_DRAWER" && !form.branchId) { showToast("error", "Elige de qué sucursal sale el dinero"); return; }
    if (form.method === "BANK" && !form.accountId) { showToast("error", "Elige la cuenta de banco"); return; }
    setBusy(true);
    try {
      await send(`/api/internal-freight/trucks/${truck.id}/payments`, "POST", {
        method: form.method, amount: Number(form.amount), conceptId: form.conceptId, branchId: form.branchId || null,
        accountId: form.method === "BANK" ? form.accountId : null, payee: form.payee || null,
        receiptNumber: form.receiptNumber || null, description: form.description || null,
      });
      showToast("success", "Pago registrado");
      onSaved();
    } catch (e) {
      showToast("error", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={`Pago de ${truck.name}`}
      subtitle="Sale de verdad: baja la gaveta o la cuenta de banco, y queda como gasto de Transporte."
      onClose={onClose}
      busy={busy}
      footer={<><Button variant="secondary" onClick={onClose} disabled={busy}>Cancelar</Button><Button onClick={save} loading={busy}>Registrar pago</Button></>}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Qué se pagó">
          <select data-autofocus className={selectClass} value={form.conceptId} onChange={set("conceptId")}>
            <option value="">Elegir…</option>
            {concepts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
        <Field label="Cuánto (C$)"><Input type="number" inputMode="decimal" min="0" step="0.01" value={form.amount} onChange={set("amount")} /></Field>
        <Field label="Con qué se paga">
          <select className={selectClass} value={form.method} onChange={set("method")}>
            <option value="CASH_DRAWER">Efectivo de la gaveta (caja abierta)</option>
            <option value="BANK">Cuenta de banco</option>
          </select>
        </Field>
        <Field label="Sucursal del gasto">
          <select className={selectClass} value={form.branchId} onChange={set("branchId")}>
            <option value="">Elegir…</option>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
          </select>
        </Field>
        {form.method === "BANK" && (
          <Field label="Cuenta">
            <select className={selectClass} value={form.accountId} onChange={set("accountId")}>
              <option value="">Elegir…</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.bankName} · {a.accountAlias}</option>)}
            </select>
          </Field>
        )}
        <Field label="A quién"><Input value={form.payee} onChange={set("payee")} /></Field>
        <Field label="Número de factura o recibo"><Input value={form.receiptNumber} onChange={set("receiptNumber")} /></Field>
        <Field label="Nota"><Input value={form.description} onChange={set("description")} placeholder="Opcional" /></Field>
      </div>
      {truck.paymentMethod === "CREDIT" && (
        <p className="mt-3 text-xs text-[var(--color-text-secondary)]">Este camión se paga a crédito: registra aquí cada abono cuando le pagues al proveedor.</p>
      )}
    </Dialog>
  );
}

function TruckPayments({ trucks, branches, truckId, pickTruck, reload }: {
  trucks: Truck[]; branches: Branch[]; truckId: string | null; pickTruck: (id: string) => void; reload: () => void;
}) {
  const truck = trucks.find((t) => t.id === truckId) ?? null;
  const [data, setData] = useState<{ rows: PaymentRow[]; total: number } | null>(null);
  const [paying, setPaying] = useState(false);

  const load = useCallback(async () => {
    if (!truckId) { setData(null); return; }
    const raw = await apiFetch(`/api/internal-freight/trucks/${truckId}/payments`).then((r) => r.json()).catch(() => null);
    setData((unwrapApiData(raw) as { rows: PaymentRow[]; total: number } | null) ?? { rows: [], total: 0 });
  }, [truckId]);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Camión">
          <select className={selectClass} value={truckId ?? ""} onChange={(e) => pickTruck(e.target.value)}>
            <option value="">Elegir…</option>
            {trucks.map((t) => <option key={t.id} value={t.id}>{t.name}{t.plate ? ` · ${t.plate}` : ""}{t.isActive ? "" : " (de baja)"}</option>)}
          </select>
        </Field>
        {truck?.isActive && <Button onClick={() => setPaying(true)}>Registrar pago</Button>}
      </div>

      {truck && (
        <div className="hm-module-card p-3 text-sm">
          <span className="text-[var(--color-text-secondary)]">{OWNERSHIP[truck.ownership]} · {howPaid(truck)}</span>
          <span className="float-right font-semibold">Total pagado: {money(data?.total ?? 0)}</span>
        </div>
      )}

      {truck && data && (data.rows.length === 0 ? (
        <p className="text-sm text-[var(--color-text-secondary)]">Este camión no tiene pagos todavía.</p>
      ) : (
        <div className="hm-module-card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-[var(--color-text-muted)]">
              <tr><th className="p-2">Fecha</th><th className="p-2">Qué</th><th className="p-2">Con qué se pagó</th><th className="p-2">A quién</th><th className="p-2 text-right">Monto</th></tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.id} className="border-t border-[var(--color-border)]">
                  <td className="p-2 whitespace-nowrap">{fmtDate(r.date)}</td>
                  <td className="p-2">{r.concept}<span className="block text-xs text-[var(--color-text-secondary)]">{r.description}{r.receiptNumber ? ` · Recibo ${r.receiptNumber}` : ""}</span></td>
                  <td className="p-2">{r.method}</td>
                  <td className="p-2">{r.payee ?? "—"}</td>
                  <td className="p-2 text-right whitespace-nowrap">{money(r.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}

      {paying && truck && (
        <PaymentDialog truck={truck} branches={branches} onClose={() => setPaying(false)} onSaved={() => { setPaying(false); void load(); reload(); }} />
      )}
    </div>
  );
}

export function TrucksHub() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const sec = params.get("sec") as SectionKey | null;
  const current = SECTIONS.find((s) => s.key === sec) ?? null;

  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loaded, setLoaded] = useState(false);

  const reload = useCallback(() => {
    void getList<Truck>("/api/internal-freight/trucks").then((t) => { setTrucks(t); setLoaded(true); });
  }, []);
  useEffect(() => {
    reload();
    void getList<Branch>("/api/branches").then(setBranches);
    void getList<Employee>("/api/employees").then(setEmployees);
  }, [reload]);

  const go = (key: SectionKey | null, truckId?: string) =>
    router.push((key ? `${pathname}?sec=${key}${truckId ? `&truck=${truckId}` : ""}` : pathname) as Route);

  if (!current) {
    return (
      <section className="grid gap-2 sm:grid-cols-2">
        {SECTIONS.map((s) => (
          <button
            key={s.key}
            type="button"
            onClick={() => go(s.key)}
            className="hm-module-card flex min-h-[72px] items-start gap-3 p-3 text-left transition-colors hover:border-[var(--color-master-500)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-master-500)]"
          >
            <s.icon className="mt-0.5 h-5 w-5 shrink-0 text-[var(--color-master-500)]" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-[var(--color-text)]">{s.title}</span>
              <span className="block text-xs leading-snug text-[var(--color-text-secondary)]">{s.desc}</span>
            </span>
            <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-text-soft)]" aria-hidden />
          </button>
        ))}
      </section>
    );
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => go(null)} className="hm-module-card flex min-h-[40px] items-center gap-1.5 px-3 text-sm font-medium text-[var(--color-text)]">
          <ArrowLeft className="h-4 w-4" aria-hidden /> Camiones
        </button>
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-base font-bold text-[var(--color-text)]">
            <current.icon className="h-4 w-4 text-[var(--color-master-500)]" aria-hidden /> {current.title}
          </h2>
          <p className="text-xs text-[var(--color-text-secondary)]">{current.desc}</p>
        </div>
      </div>

      {!loaded ? (
        <p className="text-sm text-[var(--color-text-muted)]">Cargando…</p>
      ) : current.key === "camiones" ? (
        <TrucksList trucks={trucks} branches={branches} employees={employees} reload={reload} openPayments={(id) => go("pagos", id)} />
      ) : (
        <TruckPayments trucks={trucks} branches={branches} truckId={params.get("truck")} pickTruck={(id) => go("pagos", id)} reload={reload} />
      )}
    </section>
  );
}
