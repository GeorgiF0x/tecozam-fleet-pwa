"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Info,
  Loader2,
  AlertCircle,
  CheckCircle,
  Check,
  CheckCheck,
} from "lucide-react";
import { MobileShell } from "@/components/layout/mobile-shell";
import { apiClient } from "@/lib/api-client";
import { cn, formatRelativeDate, tipoAlerta } from "@/lib/utils";
import { toast } from "sonner";

// ─── Types ────────────────────────────────────────────────────────────────────

// AlertaDTO del backend.
interface Alerta {
  id: number;
  tipoAlerta?: string;
  mensaje?: string;
  fechaAlerta?: string;
  creadoEn?: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function badgeClass(nivel: number): string {
  if (nivel === 0) return "bg-destructive/15 text-destructive border-destructive/30";
  if (nivel === 1) return "bg-warning/15 text-warning border-warning/30";
  return "bg-muted text-muted-foreground border-border";
}

function sortAlertas(alertas: Alerta[]): Alerta[] {
  return [...alertas].sort((a, b) => tipoAlerta(a.tipoAlerta).nivel - tipoAlerta(b.tipoAlerta).nivel);
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function AlertasPage() {
  const queryClient = useQueryClient();

  const { data, isLoading, isError, refetch } = useQuery<Alerta[]>({
    queryKey: ["alertas-pendientes"],
    queryFn: () => apiClient.get<Alerta[]>("/alertas/mis-pendientes"),
    staleTime: 30_000,
  });

  const marcarUna = useMutation({
    mutationFn: (id: number) => apiClient.patch(`/alertas/${id}/leida`, {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["alertas-pendientes"] });
      queryClient.invalidateQueries({ queryKey: ["alertas-count"] });
    },
    onError: () => toast.error("No se pudo marcar como leída"),
  });

  const marcarTodas = useMutation({
    mutationFn: () => apiClient.patch("/alertas/leer-todas", {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["alertas-pendientes"] });
      queryClient.invalidateQueries({ queryKey: ["alertas-count"] });
      toast.success("Alertas marcadas como leídas");
    },
    onError: () => toast.error("No se pudieron marcar las alertas"),
  });

  const alertas = sortAlertas(data ?? []);

  return (
    <MobileShell>
      <div className="flex flex-col gap-4 px-4 pt-5 pb-6">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Alertas pendientes
            </h2>
            {alertas.length > 0 && (
              <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-semibold text-destructive">
                {alertas.length}
              </span>
            )}
          </div>
          {alertas.length > 0 && (
            <button
              onClick={() => marcarTodas.mutate()}
              disabled={marcarTodas.isPending}
              className="flex h-8 items-center gap-1.5 rounded-lg border border-primary/30 bg-primary/10 px-3 text-xs font-semibold text-primary transition-colors hover:bg-primary/20 disabled:opacity-50"
            >
              <CheckCheck className="size-3.5" />
              {marcarTodas.isPending ? "Marcando…" : "Marcar todas"}
            </button>
          )}
        </div>

        {isLoading && (
          <div className="flex flex-col items-center gap-3 py-12">
            <Loader2 className="size-6 animate-spin text-primary" />
            <p className="text-sm text-muted-foreground">Cargando alertas...</p>
          </div>
        )}

        {isError && (
          <div className="flex flex-col items-center gap-3 py-12 text-center">
            <AlertCircle className="size-8 text-destructive" />
            <p className="text-sm font-medium text-destructive">Error al cargar las alertas</p>
            <button
              onClick={() => refetch()}
              className="h-9 rounded-lg border border-primary/40 bg-primary/10 px-4 text-sm font-semibold text-primary"
            >
              Reintentar
            </button>
          </div>
        )}

        {!isLoading && !isError && alertas.length === 0 && (
          <div className="flex flex-col items-center gap-3 py-12 text-center">
            <div className="flex size-16 items-center justify-center rounded-full border border-success/30 bg-success/10">
              <CheckCircle className="size-7 text-success" />
            </div>
            <p className="text-base font-semibold text-foreground">Sin alertas pendientes</p>
            <p className="text-sm text-muted-foreground">Todo está en orden.</p>
          </div>
        )}

        {!isLoading && !isError && alertas.length > 0 && (
          <div className="flex flex-col gap-2">
            {alertas.map((alerta) => {
              const tipo = tipoAlerta(alerta.tipoAlerta);
              const fecha = alerta.creadoEn ?? alerta.fechaAlerta;
              const mensaje = alerta.mensaje ?? "Sin descripción";

              const isUrgent = tipo.nivel === 0;
              const isMedium = tipo.nivel === 1;
              const Icon = isUrgent ? AlertTriangle : isMedium ? AlertCircle : Info;

              const pendingThis = marcarUna.isPending && marcarUna.variables === alerta.id;

              return (
                <div
                  key={alerta.id}
                  className={cn(
                    "flex items-start gap-3 rounded-xl border px-4 py-3 shadow-sm",
                    isUrgent ? "border-destructive/20 bg-destructive/5" :
                    isMedium ? "border-warning/20 bg-warning/5" :
                    "border-border bg-card",
                  )}
                >
                  <Icon
                    className={cn(
                      "mt-0.5 size-4 shrink-0",
                      isUrgent ? "text-destructive" :
                      isMedium ? "text-warning" :
                      "text-primary",
                    )}
                  />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-foreground">{mensaje}</p>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      {fecha ? (
                        <p className="text-xs text-muted-foreground">{formatRelativeDate(fecha)}</p>
                      ) : (
                        <span />
                      )}
                      <button
                        onClick={() => marcarUna.mutate(alerta.id)}
                        disabled={pendingThis}
                        className="flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] font-semibold text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                      >
                        <Check className="size-3" />
                        {pendingThis ? "..." : "Marcar leída"}
                      </button>
                    </div>
                  </div>
                  <span
                    className={cn(
                      "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                      badgeClass(tipo.nivel),
                    )}
                  >
                    {tipo.label}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </MobileShell>
  );
}
