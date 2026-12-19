/**
 * Estados de asistencia y lo que paga cada falta según la Ley 185 — la regla
 * de la nómina vive en hammer-api/src/modules/payroll/absence-pay.ts.
 */
export type AttendanceStatus = "PRESENT" | "PRESENT_LATE" | "JUSTIFIED" | "JUSTIFIED_HALF" | "SICK_LEAVE" | "UNJUSTIFIED";

export const ATTENDANCE_STATUS: Record<AttendanceStatus, { label: string; short: string; pay: string; color: string }> = {
  PRESENT: { label: "Presente", short: "Presente", pay: "", color: "var(--color-success-600)" },
  PRESENT_LATE: { label: "Llegó tarde", short: "Llegó tarde", pay: "", color: "var(--color-info-600)" },
  JUSTIFIED: { label: "Permiso pagado", short: "Permiso 100%", pay: "Se paga el día completo", color: "var(--color-warning-600)" },
  JUSTIFIED_HALF: { label: "Familiar enfermo", short: "Familiar 50%", pay: "Se paga la mitad del día", color: "var(--color-warning-700)" },
  SICK_LEAVE: { label: "Reposo INSS", short: "Reposo INSS", pay: "La empresa paga 3 días; desde el 4.º paga el INSS", color: "var(--color-primary-600)" },
  UNJUSTIFIED: { label: "Falta injustificada", short: "Falta injust.", pay: "No se paga el día", color: "var(--color-danger-600)" },
};

export const ATTENDANCE_STATUS_ORDER = Object.keys(ATTENDANCE_STATUS) as AttendanceStatus[];
export const ABSENCE_STATUS_ORDER = ATTENDANCE_STATUS_ORDER.filter((s) => s !== "PRESENT" && s !== "PRESENT_LATE");

/** Motivos de permiso pagado del Código del Trabajo: un toque llena la nota. */
export const PAID_LEAVE_REASONS = [
  "Consulta médica (constancia) — Art. 74",
  "Consulta médica de hijo (constancia) — Art. 74",
  "Muerte de familiar, hasta 3 días — Art. 73",
  "Matrimonio, hasta 5 días — Art. 73",
];

export function absenceNotePlaceholder(status: AttendanceStatus): string {
  if (status === "JUSTIFIED") return "Motivo (ej: consulta médica con constancia)";
  if (status === "JUSTIFIED_HALF") return "Quién está enfermo (hasta 6 días, Art. 74)";
  if (status === "SICK_LEAVE") return "Número de la orden de reposo del INSS";
  return "Nota (opcional)";
}
