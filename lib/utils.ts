import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// Hora local sin zona ("2026-12-08T10:00:00"): el backend la guarda como
// LocalDateTime, igual que la fechaHora de los tickets.
export function fechaHoraLocal(d = new Date()): string {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
}

// Cuenta días naturales, no bloques de 24 h: un ticket de anoche a las 23:00
// visto hoy a las 10:00 es «Ayer».
export function formatRelativeDate(dateStr: string): string {
  const date = new Date(dateStr)
  const inicioDia = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((inicioDia(new Date()) - inicioDia(date)) / 86_400_000)
  if (days === 0) return "Hoy"
  if (days === 1) return "Ayer"
  if (days > 1 && days < 7) return `Hace ${days} días`
  if (days >= 7 && days < 14) return "Hace 1 semana"
  if (days >= 14 && days < 30) return `Hace ${Math.floor(days / 7)} semanas`
  return date.toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" })
}

// estadoCotejo del ticket (EstadoCotejo del backend), en minúsculas.
const ESTADOS_TICKET: Record<string, { label: string; className: string }> = {
  pendiente: { label: "Pendiente", className: "bg-warning/15 text-warning border-warning/30" },
  cotejado: { label: "Cotejado", className: "bg-success/15 text-success border-success/30" },
  incidencia: { label: "Incidencia", className: "bg-destructive/15 text-destructive border-destructive/30" },
  sin_coincidencia: { label: "Sin coincidencia", className: "bg-destructive/15 text-destructive border-destructive/30" },
  multiple: { label: "Varias coincidencias", className: "bg-destructive/15 text-destructive border-destructive/30" },
}

export function estadoTicketLabel(estado: string): string {
  return ESTADOS_TICKET[estado.toLowerCase()]?.label ?? estado
}

export function estadoTicketClass(estado: string): string {
  return ESTADOS_TICKET[estado.toLowerCase()]?.className ?? "bg-muted text-muted-foreground border-border"
}

// tipoAlerta de AlertaDTO (TipoAlertaPrestamo del backend). nivel 0 = urgente.
const TIPOS_ALERTA: Record<string, { label: string; nivel: 0 | 1 | 2 }> = {
  VENCIDO: { label: "Vencido", nivel: 0 },
  MISMO_DIA: { label: "Vence hoy", nivel: 0 },
  UN_DIA_ANTES: { label: "Vence mañana", nivel: 1 },
  TRES_DIAS_ANTES: { label: "Vence en 3 días", nivel: 2 },
}

export function tipoAlerta(tipo?: string | null): { label: string; nivel: 0 | 1 | 2 } {
  return TIPOS_ALERTA[tipo ?? ""] ?? { label: "Aviso", nivel: 2 }
}
