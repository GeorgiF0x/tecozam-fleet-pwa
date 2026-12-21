"use client";

import {
  useState,
  useEffect,
  useMemo,
  useRef,
  useCallback,
  useEffectEvent,
  type ChangeEvent,
} from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useIsMutating } from "@tanstack/react-query";
import {
  Camera,
  ZapOff,
  Zap,
  Images,
  CheckCircle,
  Loader2,
  AlertCircle,
  Home,
  ChevronLeft,
  CloudUpload,
  Car,
  Hammer,
  CreditCard,
  ScanLine,
  Sparkles,
  Plus,
  X,
  Fuel,
  Milestone,
  AlertTriangle,
} from "lucide-react";
import { toast } from "sonner";
import { SearchableSheetSelect } from "@/components/shared/searchable-sheet-select";
import { apiClient, ApiError } from "@/lib/api-client";
import {
  addRecent,
  getLastUsed,
  getRecentItems,
} from "@/lib/recent-storage";
import { cn, fechaHoraLocal } from "@/lib/utils";
import { buscarPorMatricula, normalizarMatricula } from "@/lib/sustitucion";

// ─── Types ────────────────────────────────────────────────────────────────────

type Step =
  | "camera"
  | "image-preview"
  | "assignment"
  | "ocr-edit"
  | "success";

type Categoria = "VEHICULO" | "INDUSTRIAL_MAQUINARIA";

// Tipo de gasto del ticket — elegido por el operario, no se detecta por OCR.
// Un peaje no tiene litros/precio-litro, de ahí que LineaOcrCard oculte esos
// campos cuando vale "PEAJE".
type TipoGasto = "COMBUSTIBLE" | "PEAJE";

// VehiculoDTO del backend (solo los campos que usa la pantalla).
interface Vehiculo {
  id: number;
  descripcion?: string | null;
  matricula?: string | null;
  codigoObra?: string | null;
  categoria: Categoria;
}

interface CentroCoste {
  id: number;
  nombre: string;
}

interface Tarjeta {
  id: number;
  numeroTarjetaUltimos4: string;
  alias?: string | null;
  proveedor?: string;
  tienePinGuardado: boolean;
  vehiculoId?: number | null;
}

interface Prestamo {
  tipoRecurso: string;
  vehiculoId: number | null;
  estado: string;
}

interface RecursoDisponible {
  id: number;
  descripcion: string;
  detalle?: string | null;
}

// Fila del selector de sustitución; `matriculaNueva` viaja en la fila de alta
// para rellenar el formulario con lo que el operario ya ha tecleado.
type SustitucionItem = RecursoDisponible & { matriculaNueva?: string };

// Una foto capturada, pendiente de enviar (el ticket puede componerse de
// varias fotos — p.ej. tickets largos partidos en 2+ fotos).
interface CapturedImage {
  blob: Blob;
  preview: string;
}

// Una línea OCR tal y como la devuelve /tickets/ocr-preview (LineaOcrDTO)
interface OcrPreviewLinea {
  fotoIndice?: number;
  estacion?: string;
  fechaHora?: string;
  producto?: string;
  numRecibo?: string;
  matricula?: string;
  kms?: number;
  litros?: number;
  precioLitro?: number;
  importeTotal?: number;
}

interface OcrPreviewResponse {
  lineas?: OcrPreviewLinea[];
}

interface OcrResponse {
  status?: string;
  ticketId?: number;
  message?: string;
}

interface AssignState {
  categoria: Categoria;
  vehiculoId: number | null;
  centroCosteId: number | null;
  tarjetaId: number | null;
  kilometros: string;
}

// Línea OCR editable — populada desde el preview, editable por el usuario.
// Mapea 1:1 a LineaOcrDTO (backend), con los números como texto para los
// inputs controlados.
interface EditableLinea {
  fotoIndice: number | null;
  estacion: string;
  fechaHora: string;
  importeTotal: string;
  litros: string;
  precioLitro: string;
  producto: string;
  numRecibo: string;
  matricula: string;
  kms: string;
}

// ─── Storage keys ─────────────────────────────────────────────────────────────

function vehiculoKey(cat: Categoria): string {
  return cat === "VEHICULO" ? "vehiculo-VEHICULO" : "vehiculo-INDUSTRIAL_MAQUINARIA";
}

const CENTRO_KEY = "centro-coste";

// Fila especial dentro del listado de "Vehiculo" que abre el selector de
// vehiculo de sustitucion — id negativo para no colisionar con ids reales.
const SUSTITUCION_SENTINEL_ID = -1;

// Fila especial dentro del selector de vehiculo de sustitucion que abre el
// formulario para dar de alta una matricula que no esta en la flota.
const NUEVO_VEHICULO_SENTINEL_ID = -2;

// Fila especial dentro del listado de "Maquinaria" que abre el formulario
// para dar de alta maquinaria subcontratada sin codigo de obra propio en
// Tecozam. A diferencia de vehiculos, la maquinaria no tiene concepto de
// "asignacion" (no hay tarjeta ni prestamo de tipo industrial), asi que se
// muestra directamente en el listado principal, sin paso de sustitucion.
const NUEVA_MAQUINARIA_SENTINEL_ID = -3;

// ─── OCR preview → EditableLinea conversion ───────────────────────────────────

function lineaToEditable(l: OcrPreviewLinea): EditableLinea {
  return {
    fotoIndice: l.fotoIndice ?? null,
    estacion: l.estacion ?? "",
    fechaHora: l.fechaHora ?? "",
    importeTotal: l.importeTotal != null ? String(l.importeTotal) : "",
    litros: l.litros != null ? String(l.litros) : "",
    precioLitro: l.precioLitro != null ? String(l.precioLitro) : "",
    producto: l.producto ?? "",
    numRecibo: l.numRecibo ?? "",
    matricula: l.matricula ?? "",
    kms: l.kms != null ? String(l.kms) : "",
  };
}

function emptyLinea(fotoIndice: number | null = null): EditableLinea {
  return {
    fotoIndice,
    estacion: "",
    fechaHora: "",
    importeTotal: "",
    litros: "",
    precioLitro: "",
    producto: "",
    numRecibo: "",
    matricula: "",
    kms: "",
  };
}

// ─── Formatters ───────────────────────────────────────────────────────────────

function formatCurrency(value?: number): string | null {
  if (value == null) return null;
  return new Intl.NumberFormat("es-ES", {
    style: "currency",
    currency: "EUR",
  }).format(value);
}

// ─── Reducción de fotos de galería ───────────────────────────────────────────

// Las fotos de galería (12-50 MP) se reducen antes de guardarlas: varias sin
// reducir superan el límite de subida y la vista previa agota la memoria en
// móviles modestos. La cámara ya captura a 1280×960.
const LADO_MAX_PX = 2400;

async function reducirImagen(file: File): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file);
    const escala = Math.min(1, LADO_MAX_PX / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * escala);
    canvas.height = Math.round(bmp.height * escala);
    canvas.getContext("2d")?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/jpeg", 0.85));
    return blob ?? file;
  } catch {
    // Formato que el navegador no sabe decodificar (p. ej. HEIC): se sube tal cual.
    return file;
  }
}

// ─── Stepper ─────────────────────────────────────────────────────────────────

const STEPS = [
  { key: 1, label: "Captura" },
  { key: 2, label: "Asignación" },
  { key: 3, label: "Datos" },
] as const;

function stepToVisual(step: Step): number {
  switch (step) {
    case "camera":
    case "image-preview":
      return 1;
    case "assignment":
      return 2;
    case "ocr-edit":
      return 3;
    case "success":
      return 3;
  }
}

function Stepper({ current }: { current: Step }) {
  const visual = stepToVisual(current);
  return (
    <div className="flex items-center px-6 py-3">
      {STEPS.map((step, idx) => {
        const active = step.key === visual;
        const done = step.key < visual;
        return (
          <div key={step.key} className="flex flex-1 items-center">
            <div className="flex flex-col items-center gap-1">
              <div
                className={cn(
                  "flex size-7 items-center justify-center rounded-full border-2 text-xs font-bold transition-all",
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : done
                    ? "border-success bg-success text-white"
                    : "border-border bg-muted text-muted-foreground",
                )}
              >
                {done ? "✓" : step.key}
              </div>
              <span
                className={cn(
                  "text-[10px] font-medium",
                  active
                    ? "text-primary"
                    : done
                    ? "text-success"
                    : "text-muted-foreground",
                )}
              >
                {step.label}
              </span>
            </div>
            {idx < STEPS.length - 1 && (
              <div
                className={cn(
                  "flex-1 h-0.5 mx-1 mb-4",
                  done ? "bg-success" : "bg-border",
                )}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

// ─── Step 1 — Camera ─────────────────────────────────────────────────────────

function CameraStep({
  onCapture,
}: {
  onCapture: (blob: Blob, preview: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [cameraError, setCameraError] = useState(false);
  const [flash, setFlash] = useState(false);
  const [capturing, setCapturing] = useState(false);

  const startCamera = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 960 },
        },
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setCameraError(false);
    } catch {
      setCameraError(true);
    }
  }, []);

  useEffect(() => {
    startCamera();
    return () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [startCamera]);

  function handleCapture() {
    if (!videoRef.current || !canvasRef.current || capturing) return;
    setCapturing(true);
    const video = videoRef.current;
    const canvas = canvasRef.current;
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    ctx?.drawImage(video, 0, 0);
    canvas.toBlob(
      (blob) => {
        if (blob) {
          const preview = canvas.toDataURL("image/jpeg", 0.85);
          onCapture(blob, preview);
        }
        setCapturing(false);
      },
      "image/jpeg",
      0.85,
    );
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      navigator.vibrate(30);
    }
  }

  async function handleGallery(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const blob = await reducirImagen(file);
    // shortcut: la URL no se revoca; son pocas fotos y viven lo que la pantalla.
    onCapture(blob, URL.createObjectURL(blob));
  }

  function toggleFlash() {
    setFlash((f) => !f);
    const track = streamRef.current?.getVideoTracks()[0];
    if (track) {
      const cap = track.getCapabilities() as MediaTrackCapabilities & {
        torch?: boolean;
      };
      if (cap.torch) {
        track
          .applyConstraints({
            advanced: [{ torch: !flash } as MediaTrackConstraintSet],
          })
          .catch(() => {});
      }
    }
  }

  if (cameraError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-8 text-center">
        <Camera className="size-14 text-muted-foreground" />
        <p className="text-base font-semibold text-foreground">
          Sin acceso a la cámara
        </p>
        <p className="text-sm text-muted-foreground">
          No se pudo acceder a la cámara. Permite el acceso en la configuración
          del navegador o usa la galería.
        </p>
        <label className="flex h-12 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary px-6 text-sm font-bold text-primary-foreground shadow-md shadow-primary/30 transition-all hover:bg-primary/90">
          <Images className="size-4" />
          Seleccionar de galería
          <input
            type="file"
            accept="image/*"
            onChange={handleGallery}
            className="sr-only"
          />
        </label>
      </div>
    );
  }

  return (
    <div className="relative flex-1 overflow-hidden bg-black">
      {/* Video feed */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className="absolute inset-0 size-full object-cover"
      />
      <canvas ref={canvasRef} className="hidden" />

      {/* Frame overlay */}
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <div
          className="absolute inset-0 bg-black/40"
          style={{
            maskImage:
              "radial-gradient(ellipse 65% 70% at center, transparent 0%, black 100%)",
            WebkitMaskImage:
              "radial-gradient(ellipse 65% 70% at center, transparent 0%, black 100%)",
          }}
        />
        <div className="relative h-72 w-56">
          <span className="absolute left-0 top-0 h-6 w-6 border-l-[3px] border-t-[3px] border-primary rounded-tl-md" />
          <span className="absolute right-0 top-0 h-6 w-6 border-r-[3px] border-t-[3px] border-primary rounded-tr-md" />
          <span className="absolute bottom-0 left-0 h-6 w-6 border-b-[3px] border-l-[3px] border-primary rounded-bl-md" />
          <span className="absolute bottom-0 right-0 h-6 w-6 border-b-[3px] border-r-[3px] border-primary rounded-br-md" />
        </div>
        <p className="relative mt-4 text-sm text-white/70">
          Centra el ticket dentro del marco
        </p>
      </div>

      {/* Top controls */}
      <div className="absolute left-0 right-0 top-0 flex items-center justify-end gap-2 bg-gradient-to-b from-black/50 to-transparent px-4 py-3">
        <button
          onClick={toggleFlash}
          className="flex size-10 items-center justify-center rounded-full bg-black/40 text-white backdrop-blur-sm"
          aria-label="Toggle flash"
        >
          {flash ? (
            <Zap className="size-4 text-warning" />
          ) : (
            <ZapOff className="size-4" />
          )}
        </button>
      </div>

      {/* Bottom controls */}
      <div className="absolute bottom-0 left-0 right-0 flex items-center justify-between bg-gradient-to-t from-black/70 to-transparent px-8 pb-6 pt-10">
        <label className="flex cursor-pointer flex-col items-center gap-1">
          <div className="flex size-12 items-center justify-center rounded-full bg-white/10 backdrop-blur-sm">
            <Images className="size-5 text-white" />
          </div>
          <span className="text-[10px] text-white/70">Galería</span>
          <input
            type="file"
            accept="image/*"
            onChange={handleGallery}
            className="sr-only"
          />
        </label>

        <button
          onClick={handleCapture}
          disabled={capturing}
          className={cn(
            "flex size-16 items-center justify-center rounded-full border-4 border-white bg-white/20 backdrop-blur-sm transition-all active:scale-95",
            capturing && "opacity-60",
          )}
          aria-label="Capturar"
        >
          {capturing ? (
            <Loader2 className="size-6 animate-spin text-white" />
          ) : (
            <div className="size-12 rounded-full bg-white" />
          )}
        </button>

        <div className="size-12" />
      </div>
    </div>
  );
}

// ─── Step 2 — Image Preview (N fotos) ────────────────────────────────────────

function ImagePreviewStep({
  images,
  onRemove,
  onAddAnother,
  onContinue,
}: {
  images: CapturedImage[];
  onRemove: (index: number) => void;
  onAddAnother: () => void;
  onContinue: () => void;
}) {
  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <div className="px-4 pt-4">
        <p className="text-sm text-muted-foreground">
          {images.length === 1
            ? "1 foto añadida."
            : `${images.length} fotos añadidas.`}{" "}
          Todas las fotos que añadas aquí se guardarán como el mismo ticket.
          Si el ticket es largo, añade todas las fotos que hagan falta antes
          de continuar. Si quieres subir un ticket distinto, primero termina
          y envía este.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 px-4 py-4">
        {images.map((img, idx) => (
          <div
            key={idx}
            className="relative overflow-hidden rounded-2xl border border-border"
          >
            <img
              src={img.preview}
              alt={`Foto ${idx + 1} del ticket`}
              className="h-32 w-full object-cover bg-black"
            />
            <span className="absolute left-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-semibold text-white">
              Foto {idx + 1}
            </span>
            <button
              onClick={() => onRemove(idx)}
              aria-label={`Quitar foto ${idx + 1}`}
              className="absolute right-2 top-2 flex size-6 items-center justify-center rounded-full bg-black/60 text-white"
            >
              <X className="size-3.5" />
            </button>
          </div>
        ))}

        <button
          onClick={onAddAnother}
          className="flex h-32 flex-col items-center justify-center gap-1 rounded-2xl border-2 border-dashed border-border text-muted-foreground transition-colors hover:bg-muted"
        >
          <Plus className="size-6" />
          <span className="text-xs font-semibold">Añadir foto</span>
        </button>
      </div>

      <div className="flex flex-col gap-3 px-4 py-5">
        <button
          onClick={onContinue}
          disabled={images.length === 0}
          className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-primary text-sm font-bold text-primary-foreground shadow-md shadow-primary/30 transition-all hover:bg-primary/90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
        >
          Continuar
        </button>
      </div>
    </div>
  );
}

// ─── Alta de vehículo nuevo (vehículo de sustitución fuera de la flota) ───────

function NuevoVehiculoSheet({
  open,
  categoria,
  onClose,
  onSubmit,
  isPending,
  valorInicial = "",
}: {
  open: boolean;
  categoria: Categoria;
  onClose: () => void;
  onSubmit: (datos: { valor: string; descripcion: string }) => void;
  isPending: boolean;
  valorInicial?: string;
}) {
  const [valor, setValor] = useState("");
  const [descripcion, setDescripcion] = useState("");
  const esIndustrial = categoria === "INDUSTRIAL_MAQUINARIA";

  useEffect(() => {
    if (open) {
      setValor(valorInicial);
      setDescripcion("");
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = "";
      };
    }
  }, [open, valorInicial]);

  if (!open) return null;

  return (
    <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex flex-col justify-end">
      <div className="absolute inset-0 bg-black/50 animate-in fade-in duration-200" onClick={onClose} />
      <div className="relative flex flex-col gap-4 rounded-t-2xl bg-card p-4 pb-safe shadow-2xl animate-in slide-in-from-bottom duration-250 ease-out">
        <div className="flex justify-center">
          <div className="h-1 w-10 rounded-full bg-muted-foreground/30" />
        </div>
        <div>
          <p className="text-base font-bold text-foreground">
            {esIndustrial ? "Añadir maquinaria nueva" : "Añadir vehículo nuevo"}
          </p>
          <p className="text-xs text-muted-foreground">
            {esIndustrial
              ? "Para maquinaria subcontratada que no está en los ficheros de Tecozam. Queda marcada para que el gestor la revise."
              : "Para un vehículo que no está en la flota (alquiler, prestado...). Queda marcado para que el gestor lo revise."}
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {esIndustrial ? "Código de obra*" : "Matrícula*"}
          </p>
          <input
            autoFocus
            value={valor}
            onChange={(e) => setValor(esIndustrial ? e.target.value : e.target.value.toUpperCase())}
            placeholder={esIndustrial ? "Ej: OBRA-123" : "Ej: 1234-ABC"}
            className="h-12 rounded-xl border border-border bg-input px-4 text-sm font-mono tracking-widest text-foreground placeholder:font-sans placeholder:tracking-normal placeholder:text-muted-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/20"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {esIndustrial ? "Descripción (opcional)" : "Marca / alias (opcional)"}
          </p>
          <input
            value={descripcion}
            onChange={(e) => setDescripcion(e.target.value)}
            placeholder={esIndustrial ? "Ej: Grúa subcontratista" : "Ej: Ford Transit, alquiler findes"}
            className="h-12 rounded-xl border border-border bg-input px-4 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/20"
          />
        </div>
        <button
          type="button"
          disabled={!valor.trim() || isPending}
          onClick={() => onSubmit({ valor: valor.trim(), descripcion: descripcion.trim() })}
          className="flex h-12 items-center justify-center gap-2 rounded-xl bg-primary text-sm font-bold text-primary-foreground shadow-md shadow-primary/30 transition-all disabled:pointer-events-none disabled:opacity-50"
        >
          {isPending ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            "Dar de alta y asignar"
          )}
        </button>
      </div>
    </div>
  );
}

// ─── Vehicle / Centro / Tarjeta trigger + item renders ────────────────────────

function SustitucionBadge() {
  return (
    <span className="w-fit shrink-0 rounded-full border border-warning/30 bg-warning/15 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide text-warning">
      Sustitución
    </span>
  );
}

function VehiculoTrigger({
  vehiculo,
  categoria,
  esSustitucion,
}: {
  vehiculo: Vehiculo | null;
  categoria: Categoria;
  esSustitucion?: boolean;
}) {
  if (!vehiculo) {
    return (
      <div className="flex items-center gap-2.5 text-muted-foreground">
        {categoria === "VEHICULO" ? (
          <Car className="size-4 shrink-0" />
        ) : (
          <Hammer className="size-4 shrink-0" />
        )}
        <span className="text-sm">
          {categoria === "VEHICULO"
            ? "Selecciona vehículo"
            : "Selecciona maquinaria"}
        </span>
      </div>
    );
  }

  const identifier =
    categoria === "VEHICULO"
      ? vehiculo.matricula ?? `#${vehiculo.id}`
      : vehiculo.codigoObra ?? `#${vehiculo.id}`;

  return (
    <div className="flex items-center gap-2.5">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10">
        {categoria === "VEHICULO" ? (
          <Car className="size-4 text-primary" />
        ) : (
          <Hammer className="size-4 text-primary" />
        )}
      </div>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <p className="font-mono text-sm font-bold tracking-widest text-foreground">
            {identifier}
          </p>
          {esSustitucion && <SustitucionBadge />}
        </div>
        {vehiculo.descripcion && (
          <p className="truncate text-xs text-muted-foreground">
            {vehiculo.descripcion}
          </p>
        )}
      </div>
    </div>
  );
}

function VehiculoItem({
  vehiculo,
  categoria,
  isSelected,
  esSustitucion,
}: {
  vehiculo: Vehiculo;
  categoria: Categoria;
  isSelected: boolean;
  esSustitucion?: boolean;
}) {
  const identifier =
    categoria === "VEHICULO"
      ? vehiculo.matricula ?? `#${vehiculo.id}`
      : vehiculo.codigoObra ?? `#${vehiculo.id}`;

  return (
    <div className="flex flex-1 items-center gap-3">
      <div
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-lg",
          isSelected ? "bg-primary/15" : "bg-muted",
        )}
      >
        {categoria === "VEHICULO" ? (
          <Car
            className={cn(
              "size-4",
              isSelected ? "text-primary" : "text-muted-foreground",
            )}
          />
        ) : (
          <Hammer
            className={cn(
              "size-4",
              isSelected ? "text-primary" : "text-muted-foreground",
            )}
          />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <p className="font-mono text-sm font-bold tracking-widest text-foreground">
            {identifier}
          </p>
          {esSustitucion && <SustitucionBadge />}
        </div>
        {vehiculo.descripcion && (
          <p className="truncate text-xs text-muted-foreground">
            {vehiculo.descripcion}
          </p>
        )}
      </div>
      {isSelected && (
        <CheckCircle className="size-4 shrink-0 text-primary" />
      )}
    </div>
  );
}

function CentroTrigger({ centro }: { centro: CentroCoste | null }) {
  if (!centro) {
    return (
      <span className="text-sm text-muted-foreground">
        Selecciona centro de coste
      </span>
    );
  }
  return <span className="text-sm font-semibold text-foreground">{centro.nombre}</span>;
}

function CentroItem({
  centro,
  isSelected,
}: {
  centro: CentroCoste;
  isSelected: boolean;
}) {
  return (
    <div className="flex flex-1 items-center justify-between">
      <span
        className={cn(
          "text-sm",
          isSelected ? "font-semibold text-foreground" : "text-foreground",
        )}
      >
        {centro.nombre}
      </span>
      {isSelected && <CheckCircle className="size-4 shrink-0 text-primary" />}
    </div>
  );
}

function TarjetaTrigger({ tarjeta }: { tarjeta: Tarjeta | null }) {
  if (!tarjeta) {
    return (
      <div className="flex items-center gap-2 text-muted-foreground">
        <CreditCard className="size-4 shrink-0" />
        <span className="text-sm">Selecciona tarjeta</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2.5">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10">
        <CreditCard className="size-4 text-primary" />
      </div>
      <div>
        <p className="text-sm font-semibold text-foreground">
          {tarjeta.alias ?? `Tarjeta ${tarjeta.proveedor ?? ""}`}
        </p>
        <p className="text-xs tracking-widest text-muted-foreground">
          **** {tarjeta.numeroTarjetaUltimos4}
        </p>
      </div>
    </div>
  );
}

function TarjetaItem({
  tarjeta,
  isSelected,
}: {
  tarjeta: Tarjeta;
  isSelected: boolean;
}) {
  return (
    <div className="flex flex-1 items-center gap-3">
      <div
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-lg",
          isSelected ? "bg-primary/15" : "bg-muted",
        )}
      >
        <CreditCard
          className={cn(
            "size-4",
            isSelected ? "text-primary" : "text-muted-foreground",
          )}
        />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-foreground">
          {tarjeta.alias ?? `Tarjeta ${tarjeta.proveedor ?? ""}`}
        </p>
        <p className="text-xs tracking-widest text-muted-foreground">
          **** {tarjeta.numeroTarjetaUltimos4}
        </p>
      </div>
      {isSelected && (
        <CheckCircle className="size-4 shrink-0 text-primary" />
      )}
    </div>
  );
}

// ─── Step 3 — Assignment ─────────────────────────────────────────────────────

function AssignmentStep({
  assignState,
  setAssignState,
  onBack,
  onContinue,
}: {
  assignState: AssignState;
  setAssignState: React.Dispatch<React.SetStateAction<AssignState>>;
  onBack: () => void;
  onContinue: () => void;
}) {
  const { data: vehiculosTodos = [], refetch: refetchVehiculosTodos } = useQuery<Vehiculo[]>({
    queryKey: ["vehiculos", assignState.categoria],
    queryFn: () =>
      apiClient.get<Vehiculo[]>(
        `/vehiculos?activo=true&categoria=${assignState.categoria}`,
      ),
  });

  const { data: prestamos = [], refetch: refetchPrestamos } = useQuery<Prestamo[]>({
    queryKey: ["mis-prestamos"],
    queryFn: () => apiClient.get<Prestamo[]>("/prestamos/mis-prestamos"),
  });

  // Vehiculos DISPONIBLE. No se listan en el selector de sustitucion (el
  // cliente no quiere ver la flota ahi, incidencia 19/11 n.3): solo sirven
  // para reconocer una matricula tecleada que ya existe, porque el alta en
  // /vehiculos/mios la rechazaria por duplicada.
  const { data: vehiculosDisponibles = [], refetch: refetchVehiculosDisponibles } = useQuery<RecursoDisponible[]>({
    queryKey: ["recursos-disponibles", "VEHICULO"],
    queryFn: () =>
      apiClient.get<RecursoDisponible[]>(
        "/prestamos/recursos-disponibles?tipo=VEHICULO",
      ),
    enabled: assignState.categoria === "VEHICULO",
  });

  const [sustitucionAsignada, setSustitucionAsignada] = useState<RecursoDisponible | null>(null);
  const [sustitucionSheetOpen, setSustitucionSheetOpen] = useState(false);
  const [nuevoVehiculoFormOpen, setNuevoVehiculoFormOpen] = useState(false);
  const [valorInicialNuevo, setValorInicialNuevo] = useState("");

  const asignarSustitucionMutation = useMutation({
    mutationFn: (recurso: RecursoDisponible) =>
      apiClient.post<Prestamo>("/prestamos/mis-prestamos", {
        tipoRecurso: "VEHICULO",
        vehiculoId: recurso.id,
        centroCosteId: assignState.centroCosteId,
        fechaInicio: fechaHoraLocal(),
      }),
    onSuccess: async (_data, recurso) => {
      await Promise.all([
        refetchPrestamos(),
        refetchVehiculosTodos(),
        refetchVehiculosDisponibles(),
      ]);
      setAssignState((s) => ({ ...s, vehiculoId: recurso.id }));
      setSustitucionAsignada(recurso);
      toast.success(`Vehículo ${recurso.descripcion} asignado`);
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError ? err.message : "No se pudo asignar el vehículo",
      );
    },
  });

  // Alta de un vehiculo o maquinaria que no esta en la flota/ficheros de
  // Tecozam (p.ej. alquiler, prestado de un tercero, o maquinaria
  // subcontratada): primero lo registra (queda pendiente de revision del
  // gestor). Para vehiculos, ademas se autoasigna el prestamo igual que con
  // uno ya existente — la maquinaria no tiene concepto de prestamo/asignacion
  // en el sistema, asi que basta con quedar seleccionada para el ticket.
  const crearYAsignarVehiculoMutation = useMutation({
    mutationFn: async (datos: { valor: string; descripcion: string }) => {
      const esIndustrial = assignState.categoria === "INDUSTRIAL_MAQUINARIA";
      const nuevo = await apiClient.post<{ id: number; matricula?: string; codigoObra?: string }>(
        "/vehiculos/mios",
        esIndustrial
          ? { codigoObra: datos.valor, categoria: "INDUSTRIAL_MAQUINARIA", descripcion: datos.descripcion }
          : { matricula: datos.valor, descripcion: datos.descripcion },
      );
      if (!esIndustrial) {
        await apiClient.post<Prestamo>("/prestamos/mis-prestamos", {
          tipoRecurso: "VEHICULO",
          vehiculoId: nuevo.id,
          centroCosteId: assignState.centroCosteId,
          fechaInicio: fechaHoraLocal(),
        });
      }
      return nuevo;
    },
    onSuccess: async (nuevo) => {
      await Promise.all([
        refetchPrestamos(),
        refetchVehiculosTodos(),
        refetchVehiculosDisponibles(),
      ]);
      const identificador = (nuevo.matricula ?? nuevo.codigoObra) as string;
      setAssignState((s) => ({ ...s, vehiculoId: nuevo.id }));
      if (assignState.categoria === "VEHICULO") {
        setSustitucionAsignada({ id: nuevo.id, descripcion: identificador });
      }
      setNuevoVehiculoFormOpen(false);
      toast.success(
        assignState.categoria === "VEHICULO"
          ? `Vehículo ${identificador} dado de alta y asignado`
          : `Maquinaria ${identificador} dada de alta y asignada`,
      );
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError ? err.message : "No se pudo dar de alta el recurso",
      );
    },
  });

  const { data: centros = [] } = useQuery<CentroCoste[]>({
    queryKey: ["centros-coste"],
    queryFn: () => apiClient.get<CentroCoste[]>("/centros-coste?activo=true"),
  });

  const { data: tarjetas = [] } = useQuery<Tarjeta[]>({
    queryKey: ["mis-tarjetas"],
    queryFn: () => apiClient.get<Tarjeta[]>("/tarjetas/mis-tarjetas"),
  });

  // Vehiculo asignado al operario: la fuente real es la tarjeta de combustible
  // que tiene asignada (TarjetaAsignacion.vehiculo, rellenado por el gestor al
  // asignar la tarjeta en Admin Web) — no un prestamo, que solo existe para
  // los vehiculos de sustitucion autoasignados desde esta misma pantalla.
  const vehiculosAsignadosIds = useMemo(
    () =>
      new Set([
        ...tarjetas
          .filter((t) => t.vehiculoId != null)
          .map((t) => t.vehiculoId as number),
        ...prestamos
          .filter(
            (p) =>
              p.tipoRecurso === "VEHICULO" &&
              (p.estado === "ACTIVO" || p.estado === "VENCIDO"),
          )
          .map((p) => p.vehiculoId),
      ]),
    [tarjetas, prestamos],
  );

  const vehiculos = useMemo(
    () => vehiculosTodos.filter((v) => vehiculosAsignadosIds.has(v.id)),
    [vehiculosTodos, vehiculosAsignadosIds],
  );

  // Para VEHICULO, solo los que tiene asignados (tarjeta o prestamo). Para
  // INDUSTRIAL_MAQUINARIA no existe ese concepto de asignacion en el sistema
  // (no hay tarjeta ni prestamo de tipo industrial), asi que se muestra toda
  // la maquinaria registrada directamente.
  const itemsDisponibles = useMemo(
    () => (assignState.categoria === "VEHICULO" ? vehiculos : vehiculosTodos),
    [assignState.categoria, vehiculos, vehiculosTodos],
  );

  // Preload last-used from localStorage
  useEffect(() => {
    if (itemsDisponibles.length === 0) return;
    const lastVehiculo = getLastUsed(vehiculoKey(assignState.categoria), itemsDisponibles);
    if (lastVehiculo && assignState.vehiculoId === null) {
      setAssignState((s) => ({ ...s, vehiculoId: lastVehiculo.id }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemsDisponibles, assignState.categoria]);

  useEffect(() => {
    if (centros.length === 0) return;
    const lastCentro = getLastUsed(CENTRO_KEY, centros);
    if (lastCentro && assignState.centroCosteId === null) {
      setAssignState((s) => ({ ...s, centroCosteId: lastCentro.id }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centros]);

  useEffect(() => {
    if (tarjetas.length === 1 && assignState.tarjetaId === null) {
      setAssignState((s) => ({ ...s, tarjetaId: tarjetas[0].id }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tarjetas]);

  const selectedVehiculo = itemsDisponibles.find((v) => v.id === assignState.vehiculoId) ?? null;
  const selectedCentro = centros.find((c) => c.id === assignState.centroCosteId) ?? null;
  const selectedTarjeta = tarjetas.find((t) => t.id === assignState.tarjetaId) ?? null;

  const recentVehiculos = getRecentItems(vehiculoKey(assignState.categoria), itemsDisponibles, 3);
  const recentCentros = getRecentItems(CENTRO_KEY, centros, 3);

  const canContinue =
    assignState.vehiculoId !== null &&
    assignState.tarjetaId !== null &&
    assignState.centroCosteId !== null;

  function handleCategoriaChange(c: Categoria) {
    setAssignState((s) => ({ ...s, categoria: c, vehiculoId: null }));
  }

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <div className="flex flex-col gap-5 px-4 py-4">
        <p className="text-base font-bold text-foreground">
          Selecciona la asignación
        </p>

        {/* Tipo */}
        <div className="flex flex-col gap-2">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Tipo de gasto
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => handleCategoriaChange("VEHICULO")}
              className={cn(
                "flex h-14 items-center justify-center gap-2 rounded-xl border text-sm font-semibold transition-colors",
                assignState.categoria === "VEHICULO"
                  ? "border-primary bg-primary text-primary-foreground shadow-sm shadow-primary/20"
                  : "border-border bg-card text-foreground hover:bg-muted",
              )}
            >
              <Car className="size-4" />
              Vehículo
            </button>
            <button
              type="button"
              onClick={() => handleCategoriaChange("INDUSTRIAL_MAQUINARIA")}
              className={cn(
                "flex h-14 items-center justify-center gap-2 rounded-xl border text-sm font-semibold transition-colors",
                assignState.categoria === "INDUSTRIAL_MAQUINARIA"
                  ? "border-primary bg-primary text-primary-foreground shadow-sm shadow-primary/20"
                  : "border-border bg-card text-foreground hover:bg-muted",
              )}
            >
              <Hammer className="size-4" />
              Industrial
            </button>
          </div>
        </div>

        {/* Vehículo */}
        <SearchableSheetSelect<Vehiculo>
          label={assignState.categoria === "VEHICULO" ? "Vehículo" : "Maquinaria"}
          required
          title={
            assignState.categoria === "VEHICULO"
              ? "Selecciona vehículo"
              : "Selecciona maquinaria"
          }
          value={selectedVehiculo}
          onChange={(v) => {
            if (v.id === SUSTITUCION_SENTINEL_ID) {
              if (!assignState.centroCosteId) {
                toast.error("Selecciona antes un centro de coste");
                return;
              }
              setSustitucionSheetOpen(true);
              return;
            }
            if (v.id === NUEVA_MAQUINARIA_SENTINEL_ID) {
              if (!assignState.centroCosteId) {
                toast.error("Selecciona antes un centro de coste");
                return;
              }
              setValorInicialNuevo("");
              setNuevoVehiculoFormOpen(true);
              return;
            }
            setAssignState((s) => ({ ...s, vehiculoId: v.id }));
          }}
          items={
            assignState.categoria === "VEHICULO"
              ? [
                  ...itemsDisponibles,
                  {
                    id: SUSTITUCION_SENTINEL_ID,
                    descripcion: "Vehículo de sustitución",
                    categoria: assignState.categoria,
                  },
                ]
              : [
                  ...itemsDisponibles,
                  {
                    id: NUEVA_MAQUINARIA_SENTINEL_ID,
                    descripcion: "+ Añadir maquinaria nueva",
                    categoria: assignState.categoria,
                  },
                ]
          }
          emptyMessage={
            assignState.categoria === "VEHICULO"
              ? "No hay vehículos disponibles"
              : "No hay maquinaria disponible"
          }
          searchPlaceholder={
            assignState.categoria === "VEHICULO"
              ? "Buscar por matrícula o descripción..."
              : "Buscar por código o descripción..."
          }
          getKey={(v) => v.id}
          getSearchText={(v) =>
            v.id === SUSTITUCION_SENTINEL_ID
              ? "vehiculo sustitucion sustituto"
              : v.id === NUEVA_MAQUINARIA_SENTINEL_ID
                ? "maquinaria nueva subcontratada añadir"
                : [v.matricula, v.codigoObra, v.descripcion].filter(Boolean).join(" ")
          }
          recentItems={recentVehiculos}
          recentLabel="Últimos usados"
          renderTrigger={(v) => (
            <VehiculoTrigger
              vehiculo={v}
              categoria={assignState.categoria}
              esSustitucion={v?.id === sustitucionAsignada?.id}
            />
          )}
          renderItem={(v, isSelected) =>
            v.id === SUSTITUCION_SENTINEL_ID ? (
              <div className="flex flex-1 items-center gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-dashed border-border">
                  <Plus className="size-4 text-muted-foreground" />
                </div>
                <span className="text-sm font-medium text-foreground">
                  Vehículo de sustitución
                </span>
              </div>
            ) : v.id === NUEVA_MAQUINARIA_SENTINEL_ID ? (
              <div className="flex flex-1 items-center gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-dashed border-border">
                  <Plus className="size-4 text-muted-foreground" />
                </div>
                <span className="text-sm font-medium text-foreground">
                  Añadir maquinaria nueva (subcontratada)
                </span>
              </div>
            ) : (
              <VehiculoItem
                vehiculo={v}
                categoria={assignState.categoria}
                isSelected={isSelected}
                esSustitucion={v.id === sustitucionAsignada?.id}
              />
            )
          }
        />

        {/* Centro de coste */}
        <SearchableSheetSelect<CentroCoste>
          label="Centro de coste"
          title="Selecciona centro de coste"
          value={selectedCentro}
          onChange={(c) =>
            setAssignState((s) => ({ ...s, centroCosteId: c.id }))
          }
          items={centros}
          emptyMessage="No hay centros de coste disponibles"
          searchPlaceholder="Buscar centro..."
          getKey={(c) => c.id}
          getSearchText={(c) => c.nombre}
          recentItems={recentCentros}
          recentLabel="Últimos usados"
          renderTrigger={(c) => <CentroTrigger centro={c} />}
          renderItem={(c, isSelected) => (
            <CentroItem centro={c} isSelected={isSelected} />
          )}
        />

        {/* Vehículo de sustitución — sin fila propia, se abre desde la fila
            especial del listado de "Vehículo" de arriba */}
        {assignState.categoria === "VEHICULO" && (
          <SearchableSheetSelect<SustitucionItem>
            title="Escribe la matrícula del vehículo de sustitución"
            value={null}
            onChange={(r) => {
              if (r.id === NUEVO_VEHICULO_SENTINEL_ID) {
                setValorInicialNuevo(r.matriculaNueva ?? "");
                setNuevoVehiculoFormOpen(true);
                return;
              }
              asignarSustitucionMutation.mutate(r);
            }}
            items={vehiculosDisponibles}
            // Nunca se lista la flota: solo la fila de alta o, si la matricula
            // tecleada ya existe, ese vehiculo para reutilizarlo.
            filterItems={(items, query) => {
              const existente = buscarPorMatricula(items, query);
              if (existente) return [existente];
              const matricula = normalizarMatricula(query) ? query.trim().toUpperCase() : "";
              return [{ id: NUEVO_VEHICULO_SENTINEL_ID, descripcion: matricula, matriculaNueva: matricula }];
            }}
            disabled={asignarSustitucionMutation.isPending}
            hideTrigger
            autoOpen={sustitucionSheetOpen}
            onAutoOpened={() => setSustitucionSheetOpen(false)}
            searchPlaceholder="Matrícula, p. ej. 1234-ABC"
            getKey={(r) => r.id}
            getSearchText={(r) => r.descripcion}
            renderTrigger={() => null}
            renderItem={(r) =>
              r.id === NUEVO_VEHICULO_SENTINEL_ID ? (
                <div className="flex flex-1 items-center gap-3">
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-dashed border-border">
                    <Plus className="size-4 text-muted-foreground" />
                  </div>
                  <span className="text-sm font-medium text-foreground">
                    {r.matriculaNueva ? (
                      <>
                        Dar de alta{" "}
                        <span className="font-mono font-bold tracking-widest">{r.matriculaNueva}</span>
                      </>
                    ) : (
                      "Añadir vehículo de sustitución"
                    )}
                  </span>
                </div>
              ) : (
                <div className="flex flex-col">
                  <span className="font-mono text-sm font-bold tracking-widest text-foreground">
                    {r.descripcion}
                  </span>
                  {r.detalle && (
                    <span className="text-xs text-muted-foreground">{r.detalle}</span>
                  )}
                </div>
              )
            }
          />
        )}

        <NuevoVehiculoSheet
          open={nuevoVehiculoFormOpen}
          categoria={assignState.categoria}
          onClose={() => setNuevoVehiculoFormOpen(false)}
          onSubmit={(datos) => crearYAsignarVehiculoMutation.mutate(datos)}
          isPending={crearYAsignarVehiculoMutation.isPending}
          valorInicial={valorInicialNuevo}
        />

        {/* Tarjeta */}
        {tarjetas.length === 1 ? (
          <div className="flex flex-col gap-1.5">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Tarjeta de combustible
            </p>
            <div className="flex min-h-[56px] items-center gap-3 rounded-xl border border-primary/40 bg-primary/5 px-4 py-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                <CreditCard className="size-4 text-primary" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-foreground">
                  {tarjetas[0].alias ??
                    `Tarjeta ${tarjetas[0].proveedor ?? ""}`}
                </p>
                <p className="text-xs tracking-widest text-muted-foreground">
                  **** {tarjetas[0].numeroTarjetaUltimos4}
                </p>
              </div>
              <CheckCircle className="size-4 shrink-0 text-primary" />
            </div>
          </div>
        ) : (
          <SearchableSheetSelect<Tarjeta>
            label="Tarjeta de combustible"
            required
            title="Selecciona tarjeta"
            value={selectedTarjeta}
            onChange={(t) =>
              setAssignState((s) => ({ ...s, tarjetaId: t.id }))
            }
            items={tarjetas}
            emptyMessage="Sin tarjetas asignadas"
            searchPlaceholder="Buscar tarjeta..."
            getKey={(t) => t.id}
            getSearchText={(t) =>
              [t.alias, t.proveedor, t.numeroTarjetaUltimos4]
                .filter(Boolean)
                .join(" ")
            }
            renderTrigger={(t) => <TarjetaTrigger tarjeta={t} />}
            renderItem={(t, isSelected) => (
              <TarjetaItem tarjeta={t} isSelected={isSelected} />
            )}
          />
        )}

        {/* Kilómetros — solo VEHICULO */}
        {assignState.categoria === "VEHICULO" && (
          <div className="flex flex-col gap-1.5">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Kilómetros (opcional)
            </p>
            <input
              type="number"
              value={assignState.kilometros}
              onChange={(e) =>
                setAssignState((s) => ({ ...s, kilometros: e.target.value }))
              }
              placeholder="Ej: 45320"
              inputMode="numeric"
              className="h-14 rounded-xl border border-border bg-input px-4 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/20"
            />
          </div>
        )}

        {/* Actions */}
        <div className="flex gap-3 pt-2 pb-4">
          <button
            onClick={onBack}
            className="flex h-12 flex-1 items-center justify-center rounded-xl border border-border text-sm font-semibold text-foreground transition-colors hover:bg-muted active:scale-[0.98]"
          >
            Atrás
          </button>
          <button
            onClick={onContinue}
            disabled={!canContinue}
            className={cn(
              "flex h-12 flex-[2] items-center justify-center rounded-xl bg-primary text-sm font-bold text-primary-foreground shadow-md shadow-primary/30",
              "transition-all hover:bg-primary/90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50",
            )}
          >
            Continuar
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Field component ─────────────────────────────────────────────────────────

function OcrField({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  suffix,
  required,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: "text" | "number" | "datetime-local";
  placeholder?: string;
  suffix?: string;
  required?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
        {required && <span className="ml-0.5 text-destructive">*</span>}
      </p>
      <div className="relative">
        <input
          type={type}
          inputMode={type === "number" ? "decimal" : undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className={cn(
            "h-14 w-full rounded-xl border border-primary/25 bg-primary/5 px-4 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/20",
            suffix && "pr-14",
          )}
        />
        {suffix && (
          <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-xs font-semibold text-muted-foreground">
            {suffix}
          </span>
        )}
      </div>
    </div>
  );
}

// ─── Una línea editable dentro del paso OCR ──────────────────────────────────

function LineaOcrCard({
  index,
  linea,
  esPeaje,
  onChange,
}: {
  index: number;
  linea: EditableLinea;
  esPeaje: boolean;
  onChange: (field: keyof EditableLinea, value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-4 rounded-2xl border border-primary/20 bg-primary/[0.03] p-4">
      <div className="flex items-center gap-2">
        <Sparkles className="size-4 text-primary" />
        <p className="text-xs font-semibold text-primary">
          Línea {index + 1}
          {linea.fotoIndice != null ? ` · foto ${linea.fotoIndice + 1}` : ""}
        </p>
      </div>

      <OcrField
        label="Estación"
        required
        value={linea.estacion}
        onChange={(v) => onChange("estacion", v)}
        placeholder="Nombre de la estación"
      />

      <OcrField
        label="Fecha y hora"
        required
        value={linea.fechaHora}
        onChange={(v) => onChange("fechaHora", v)}
        type="datetime-local"
      />

      <OcrField
        label="Importe total"
        required
        value={linea.importeTotal}
        onChange={(v) => onChange("importeTotal", v)}
        type="number"
        placeholder="0.00"
        suffix="€"
      />

      {!esPeaje && (
        <div className="grid grid-cols-2 gap-3">
          <OcrField
            label="Litros"
            value={linea.litros}
            onChange={(v) => onChange("litros", v)}
            type="number"
            placeholder="—"
            suffix="L"
          />

          <OcrField
            label="Precio / L"
            value={linea.precioLitro}
            onChange={(v) => onChange("precioLitro", v)}
            type="number"
            placeholder="—"
            suffix="€/L"
          />
        </div>
      )}

      <OcrField
        label="Producto"
        value={linea.producto}
        onChange={(v) => onChange("producto", v)}
        placeholder="Diésel, Gasolina 95..."
      />

      <div className="grid grid-cols-2 gap-3">
        <OcrField
          label="Nº recibo"
          value={linea.numRecibo}
          onChange={(v) => onChange("numRecibo", v)}
          placeholder="—"
        />

        <OcrField
          label="Matrícula detectada"
          value={linea.matricula}
          onChange={(v) => onChange("matricula", v)}
          placeholder="—"
        />
      </div>
    </div>
  );
}

// ─── Step 5 — OCR + Edit (2-in-1), multi-foto / multi-línea ──────────────────

const ENVIO_TICKET_KEY = ["ticket-ocr-validado"];

// Lo que ha leído la IA y lo que ha corregido el operario vive en la página,
// no en este paso: al volver a «Asignación» y continuar no se pierde nada ni
// se repite la llamada a la IA.
function OcrAndEditStep({
  images,
  lineas: lineasOcr,
  setLineas,
  tipoGasto,
  setTipoGasto,
  ocrError,
  onRetryOcr,
  assignState,
  tarjeta,
  onBack,
  onSuccess,
  onSaveRecents,
}: {
  images: CapturedImage[];
  lineas: EditableLinea[] | null;
  setLineas: React.Dispatch<React.SetStateAction<EditableLinea[] | null>>;
  tipoGasto: TipoGasto;
  setTipoGasto: (t: TipoGasto) => void;
  ocrError: boolean;
  onRetryOcr: () => void;
  assignState: AssignState;
  tarjeta: Tarjeta;
  onBack: () => void;
  onSuccess: (result: OcrResponse) => void;
  onSaveRecents: () => void;
}) {
  const lineas = lineasOcr ?? [];
  const subState = lineasOcr ? "ready" : ocrError ? "error" : "loading";
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Submit mutation
  const submitMutation = useMutation<OcrResponse, Error, void>({
    mutationKey: ENVIO_TICKET_KEY,
    mutationFn: async () => {
      const formData = new FormData();
      images.forEach((img) =>
        formData.append("imagenes", img.blob, "ticket.jpg"),
      );

      const esPeaje = tipoGasto === "PEAJE";
      const params: Record<string, unknown> = {
        tarjetaId: tarjeta.id,
        categoriaRecurso: assignState.categoria,
        vehiculoId: assignState.vehiculoId,
        tipoGasto,
        lineas: lineas.map((l) => ({
          fotoIndice: l.fotoIndice,
          estacion: l.estacion || undefined,
          fechaHora: l.fechaHora || undefined,
          producto: l.producto || undefined,
          numRecibo: l.numRecibo || undefined,
          matricula: l.matricula || undefined,
          kms: l.kms ? Number(l.kms) : undefined,
          litros: esPeaje ? undefined : l.litros ? Number(l.litros) : undefined,
          precioLitro: esPeaje ? undefined : l.precioLitro ? Number(l.precioLitro) : undefined,
          importeTotal: l.importeTotal ? Number(l.importeTotal) : undefined,
        })),
      };
      if (assignState.centroCosteId) params.centroCosteId = assignState.centroCosteId;
      // El campo solo se oculta en Industrial: lo tecleado antes de cambiar de tipo sigue en el estado.
      if (assignState.categoria === "VEHICULO" && assignState.kilometros) {
        params.kilometros = Number(assignState.kilometros);
      }

      const paramsBlob = new Blob([JSON.stringify(params)], {
        type: "application/json",
      });
      formData.append("params", paramsBlob);
      return apiClient.upload<OcrResponse>("/tickets/ocr-validado", formData);
    },
    onSuccess: async (data) => {
      if (typeof navigator !== "undefined" && navigator.vibrate) {
        navigator.vibrate(50);
      }
      onSaveRecents();
      onSuccess(data);
    },
    onError: (err) => {
      if (typeof navigator !== "undefined" && navigator.vibrate) {
        navigator.vibrate([50, 50, 50]);
      }
      setSubmitError(
        err instanceof ApiError
          ? err.message
          : "Error al enviar el ticket. Inténtalo de nuevo.",
      );
    },
  });

  function setLineaField(index: number, field: keyof EditableLinea, value: string) {
    setLineas((prev) =>
      prev && prev.map((l, i) => (i === index ? { ...l, [field]: value } : l)),
    );
  }

  // Sin fecha el backend pondría la hora del envío y el cotejo (±2 h) fallaría.
  const canSubmit =
    lineas.length > 0 &&
    lineas.every(
      (l) =>
        l.estacion.trim() !== "" &&
        l.importeTotal.trim() !== "" &&
        l.fechaHora.trim() !== "",
    );

  // Aviso (no automatico, el operario sigue eligiendo) cuando el texto que la
  // IA detecto no encaja con el tipo de gasto seleccionado — p.ej. estacion
  // "PEAJE BENAVENTE SUR" con "Combustible" marcado por ser el valor inicial.
  const textoDetectado = lineas
    .map((l) => `${l.estacion} ${l.producto}`)
    .join(" ")
    .toLowerCase();
  // Los de Bizkaia no dicen «peaje»: «63-Usaldebiet», «IBILBIDEA/RECORRIDO» (producción, 21/12)
  const pareceSerPeaje =
    /peaje|autopista|autov[ií]a|telepeaje|\bap-\d|ibilbide|recorrido|t[uú]nel|interbiak|bidegi|avasa|audasa|aucat|aulesa|aucalsa|audenasa|autema/.test(
      textoDetectado,
    );
  const pareceCombustible = /di[eé]sel|gasol|gas[oó]leo|combustible|blue/.test(
    textoDetectado,
  );
  // Un repostaje siempre trae litros: sin ellos, lo normal es que sea un peaje
  const sinLitros = lineas.length > 0 && lineas.every((l) => !(Number(l.litros) > 0));
  const tipoNoCoincide =
    (tipoGasto === "COMBUSTIBLE" && !pareceCombustible && (pareceSerPeaje || sinLitros)) ||
    (tipoGasto === "PEAJE" && pareceCombustible && !pareceSerPeaje);
  const otroTipo: TipoGasto = tipoGasto === "PEAJE" ? "COMBUSTIBLE" : "PEAJE";

  // ── Loading sub-state ──────────────────────────────────────────────────────
  if (subState === "loading") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-5 px-8 text-center">
        <div className="relative flex size-20 items-center justify-center rounded-full bg-primary/10">
          <Sparkles className="size-8 text-primary animate-pulse" />
        </div>
        <div className="flex flex-col gap-1.5">
          <p className="text-base font-bold text-foreground">
            Procesando ticket con IA...
          </p>
          <p className="text-sm text-muted-foreground">
            Extrayendo datos de {images.length}{" "}
            {images.length === 1 ? "foto" : "fotos"}
          </p>
        </div>
        <Loader2 className="size-6 animate-spin text-primary" />
      </div>
    );
  }

  // ── Error sub-state ────────────────────────────────────────────────────────
  if (subState === "error") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-8 text-center">
        <AlertCircle className="size-12 text-destructive" />
        <p className="text-base font-semibold text-foreground">
          Error al procesar el ticket
        </p>
        <p className="text-sm text-muted-foreground">
          No se pudo extraer información del ticket. Inténtalo de nuevo.
        </p>
        <button
          onClick={onRetryOcr}
          className="flex h-12 items-center justify-center gap-2 rounded-xl bg-primary px-6 text-sm font-bold text-primary-foreground shadow-md shadow-primary/30 transition-all hover:bg-primary/90"
        >
          Reintentar
        </button>
        <button
          onClick={onBack}
          className="text-sm font-semibold text-primary underline-offset-2 hover:underline"
        >
          Volver
        </button>
      </div>
    );
  }

  // ── Ready sub-state — editable form, una tarjeta por línea ───────────────
  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <div className="flex flex-col gap-5 px-4 py-4">
        <div className="flex flex-col gap-2">
          <p className="text-xs font-semibold text-muted-foreground">
            Tipo de gasto
          </p>
          <div className="flex gap-2 rounded-xl border border-border bg-muted p-1">
            {(["COMBUSTIBLE", "PEAJE"] as TipoGasto[]).map((opcion) => (
              <button
                key={opcion}
                type="button"
                onClick={() => setTipoGasto(opcion)}
                className={cn(
                  "flex h-10 flex-1 items-center justify-center gap-1.5 rounded-lg text-sm font-semibold transition-colors",
                  tipoGasto === opcion
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:bg-background/60",
                )}
              >
                {opcion === "COMBUSTIBLE" ? (
                  <Fuel className="size-4" />
                ) : (
                  <Milestone className="size-4" />
                )}
                {opcion === "COMBUSTIBLE" ? "Combustible" : "Peaje"}
              </button>
            ))}
          </div>
          {tipoNoCoincide && (
            <div className="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="flex flex-1 flex-col items-start gap-2">
                <p className="text-sm text-warning">
                  {tipoGasto === "COMBUSTIBLE" && !pareceSerPeaje
                    ? "No tiene litros, así que parece un peaje"
                    : `Los datos detectados parecen de ${pareceSerPeaje ? "un peaje" : "combustible"}`}
                  , pero tienes seleccionado "
                  {tipoGasto === "PEAJE" ? "Peaje" : "Combustible"}
                  ". Revisa el tipo de gasto antes de enviar.
                </p>
                <button
                  type="button"
                  onClick={() => setTipoGasto(otroTipo)}
                  className="rounded-lg border border-warning/50 px-3 py-1.5 text-sm font-semibold text-warning hover:bg-warning/10"
                >
                  Cambiar a {otroTipo === "PEAJE" ? "Peaje" : "Combustible"}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-warning" />
          <p className="text-sm font-semibold text-warning">
            Datos extraídos por IA · revisa y edita si es necesario
          </p>
        </div>

        {lineas.map((linea, idx) => (
          <LineaOcrCard
            key={idx}
            index={idx}
            linea={linea}
            esPeaje={tipoGasto === "PEAJE"}
            onChange={(field, value) => setLineaField(idx, field, value)}
          />
        ))}

        {/* Submit error */}
        {submitError && (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
            <p className="text-sm text-destructive">{submitError}</p>
          </div>
        )}

        {submitMutation.isPending && (
          <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            Enviando ticket...
          </div>
        )}

        {/* Actions */}
        <div className="flex gap-3 pt-2 pb-4">
          <button
            onClick={onBack}
            disabled={submitMutation.isPending}
            className="flex h-12 flex-1 items-center justify-center rounded-xl border border-border text-sm font-semibold text-foreground transition-colors hover:bg-muted active:scale-[0.98] disabled:opacity-50"
          >
            Atrás
          </button>
          <button
            onClick={() => {
              setSubmitError(null);
              submitMutation.mutate();
            }}
            disabled={submitMutation.isPending || !canSubmit}
            className={cn(
              "flex h-12 flex-[2] items-center justify-center gap-2 rounded-xl bg-primary text-sm font-bold text-primary-foreground shadow-md shadow-primary/30",
              "transition-all hover:bg-primary/90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50",
            )}
          >
            {submitMutation.isPending ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <CloudUpload className="size-4" />
            )}
            {submitMutation.isPending ? "Enviando..." : "Enviar ticket"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Success view ─────────────────────────────────────────────────────────────

function SuccessView({
  result,
  tarjeta,
  lineas,
  onHome,
  onScanAnother,
}: {
  result: OcrResponse;
  tarjeta: Tarjeta | null;
  lineas: EditableLinea[];
  onHome: () => void;
  onScanAnother: () => void;
}) {
  const importeAgregado = lineas.reduce(
    (sum, l) => sum + (l.importeTotal ? Number(l.importeTotal) : 0),
    0,
  );
  const estacion = lineas[0]?.estacion || null;

  return (
    <div className="flex flex-1 flex-col overflow-y-auto px-4 py-6">
      {/* Success icon */}
      <div className="flex flex-col items-center gap-3 pb-5">
        <div className="flex size-20 items-center justify-center rounded-full bg-success/15 border-2 border-success/30">
          <CheckCircle className="size-10 text-success" />
        </div>
        <div className="text-center">
          <p className="text-xl font-bold text-foreground">Ticket procesado</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Tu gasto se ha registrado correctamente
          </p>
        </div>
      </div>

      {/* Resumen */}
      <div className="mb-4 overflow-hidden rounded-2xl border border-primary/30 bg-card shadow-sm">
        <div className="border-b border-border bg-primary/5 px-4 py-3">
          <p className="text-xs font-semibold uppercase tracking-widest text-primary">
            Resumen del ticket
          </p>
        </div>
        <div className="divide-y divide-border">
          {estacion && (
            <div className="flex items-baseline justify-between gap-4 px-4 py-2.5">
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Estación
              </span>
              <span className="font-mono text-sm text-foreground">
                {estacion}
              </span>
            </div>
          )}
          <div className="flex items-baseline justify-between gap-4 px-4 py-2.5">
            <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Líneas
            </span>
            <span className="font-mono text-sm tabular-nums text-foreground">
              {lineas.length}
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-4 px-4 py-2.5">
            <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Importe total
            </span>
            <span className="font-mono text-sm tabular-nums text-foreground">
              {formatCurrency(importeAgregado)}
            </span>
          </div>
        </div>
      </div>

      {/* Ticket metadata */}
      <div className="mb-6 overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="divide-y divide-border">
          {result.ticketId && (
            <div className="flex items-center justify-between px-4 py-3">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Ticket ID
              </span>
              <span className="font-mono text-sm font-bold text-foreground">
                #{result.ticketId}
              </span>
            </div>
          )}
          {tarjeta && (
            <div className="flex items-center justify-between px-4 py-3">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Tarjeta
              </span>
              <span className="text-sm text-foreground tracking-widest">
                **** {tarjeta.numeroTarjetaUltimos4}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between px-4 py-3">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Estado
            </span>
            <span className="rounded-full bg-warning/15 px-2.5 py-0.5 text-xs font-semibold text-warning">
              Pendiente de cotejo
            </span>
          </div>
        </div>
      </div>

      {/* Actions */}
      <div className="flex gap-3">
        <button
          onClick={onHome}
          className="flex h-12 flex-1 items-center justify-center gap-2 rounded-xl border border-border bg-card text-sm font-semibold text-foreground transition-colors hover:bg-muted active:scale-[0.98]"
        >
          <Home className="size-4" />
          Inicio
        </button>
        <button
          onClick={onScanAnother}
          className="flex h-12 flex-[2] items-center justify-center gap-2 rounded-xl bg-primary text-sm font-bold text-primary-foreground shadow-md shadow-primary/30 transition-all hover:bg-primary/90 active:scale-[0.98]"
        >
          <ScanLine className="size-4" />
          Escanear otro
        </button>
      </div>
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

export default function EscanearPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>("camera");
  const [images, setImages] = useState<CapturedImage[]>([]);
  const [ocrResult, setOcrResult] = useState<OcrResponse | null>(null);
  // null = falta leer las fotos con la IA (se vacía al cambiar las fotos).
  const [lineas, setLineas] = useState<EditableLinea[] | null>(null);
  const [tipoGasto, setTipoGasto] = useState<TipoGasto>("COMBUSTIBLE");

  const [assignState, setAssignState] = useState<AssignState>({
    categoria: "VEHICULO",
    vehiculoId: null,
    centroCosteId: null,
    tarjetaId: null,
    kilometros: "",
  });

  // Fetch tarjetas — needed at assignment step onwards
  const { data: tarjetas = [] } = useQuery<Tarjeta[]>({
    queryKey: ["mis-tarjetas"],
    queryFn: () => apiClient.get<Tarjeta[]>("/tarjetas/mis-tarjetas"),
    enabled: step === "assignment" || step === "ocr-edit",
  });

  const selectedTarjeta =
    tarjetas.find((t) => t.id === assignState.tarjetaId) ?? null;

  // OCR preview (FLEET-01: ya no envía PIN). El tarjetaId solo sirve para
  // validar la asignación: cambiar de tarjeta no obliga a releer las fotos.
  const ocrPreview = useMutation<
    OcrPreviewResponse,
    Error,
    { images: CapturedImage[]; tarjetaId: number }
  >({
    mutationFn: ({ images, tarjetaId }) => {
      const formData = new FormData();
      images.forEach((img) =>
        formData.append("imagenes", img.blob, "ticket.jpg"),
      );
      return apiClient.upload<OcrPreviewResponse>(
        `/tickets/ocr-preview?tarjetaId=${tarjetaId}`,
        formData,
      );
    },
    onSuccess: (data) => {
      const nuevasLineas = (data.lineas ?? []).map(lineaToEditable);
      setLineas(nuevasLineas.length > 0 ? nuevasLineas : [emptyLinea()]);
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError
          ? err.message
          : "Error al procesar el ticket. Inténtalo de nuevo.",
      );
    },
  });

  function leerFotos() {
    if (assignState.tarjetaId !== null) {
      ocrPreview.mutate({ images, tarjetaId: assignState.tarjetaId });
    }
  }

  const enviando = useIsMutating({ mutationKey: ENVIO_TICKET_KEY }) > 0;

  // ── Handlers ──────────────────────────────────────────────────────────────

  function handleCapture(blob: Blob, previewUrl: string) {
    setImages((prev) => [...prev, { blob, preview: previewUrl }]);
    setLineas(null);
    setStep("image-preview");
  }

  function handleRemoveImage(index: number) {
    setImages((prev) => prev.filter((_, i) => i !== index));
    setLineas(null);
  }

  // Retrocede un paso dentro de la página; false = hay que salir de /escanear.
  function retroceder(): boolean {
    switch (step) {
      case "camera":
        if (images.length === 0) return false;
        setStep("image-preview");
        return true;
      case "image-preview":
        return (
          images.length > 0 &&
          !window.confirm("Si sales ahora se perderán las fotos de este ticket. ¿Quieres salir?")
        );
      case "assignment":
        setStep("image-preview");
        return true;
      case "ocr-edit":
        // Mientras la IA lee el ticket o se envía, atrás no hace nada.
        if (!ocrPreview.isPending && !enviando) setStep("assignment");
        return true;
      default:
        return false;
    }
  }

  // El gesto de atrás de Android no pasa por el botón: dispara popstate y Next
  // saldría de /escanear perdiendo las fotos. En cuanto hay fotos se añade una
  // entrada ficticia al historial; al consumirla se retrocede un paso y se
  // vuelve a añadir, o se sale si el paso lo pide.
  const entradaFicticiaRef = useRef(false);

  useEffect(() => {
    if (images.length === 0 || entradaFicticiaRef.current) return;
    window.history.pushState(null, "");
    entradaFicticiaRef.current = true;
  }, [images.length]);

  const alPulsarAtras = useEffectEvent(() => {
    if (!entradaFicticiaRef.current) return;
    entradaFicticiaRef.current = false;
    if (retroceder()) {
      window.history.pushState(null, "");
      entradaFicticiaRef.current = true;
    } else {
      window.history.back();
    }
  });

  useEffect(() => {
    const onPopState = () => alPulsarAtras();
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function handleBack() {
    if (entradaFicticiaRef.current) window.history.back();
    else if (!retroceder()) router.back();
  }

  function handleSaveRecents() {
    if (assignState.vehiculoId !== null) {
      addRecent(vehiculoKey(assignState.categoria), assignState.vehiculoId);
    }
    if (assignState.centroCosteId !== null) {
      addRecent(CENTRO_KEY, assignState.centroCosteId);
    }
  }

  function handleScanAnother() {
    setOcrResult(null);
    setLineas(null);
    setTipoGasto("COMBUSTIBLE");
    ocrPreview.reset();
    setImages([]);
    setAssignState({
      categoria: "VEHICULO",
      vehiculoId: null,
      centroCosteId: null,
      tarjetaId: null,
      kilometros: "",
    });
    setStep("camera");
  }

  // ── Success view ─────────────────────────────────────────────────────────

  if (step === "success" && ocrResult) {
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <div className="mx-auto flex w-full max-w-[480px] flex-1 flex-col">
          <header className="flex items-center gap-3 border-b border-border px-4 py-3">
            <h1 className="text-base font-bold text-foreground">
              Ticket registrado
            </h1>
          </header>
          <SuccessView
            result={ocrResult}
            tarjeta={selectedTarjeta}
            lineas={lineas ?? []}
            // replace: la entrada ficticia del historial no debe quedar detrás de Inicio.
            onHome={() => router.replace("/")}
            onScanAnother={handleScanAnother}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <div className="mx-auto flex w-full max-w-[480px] flex-1 flex-col">
        {/* Header */}
        <header className="flex items-center gap-3 border-b border-border px-4 py-3">
          <button
            onClick={handleBack}
            className="flex size-10 items-center justify-center rounded-full transition-colors hover:bg-muted"
            aria-label="Volver"
          >
            <ChevronLeft className="size-5 text-foreground" />
          </button>
          <h1 className="text-base font-bold text-foreground">Nuevo ticket</h1>
        </header>

        {/* Stepper */}
        <Stepper current={step} />

        {/* Step content */}
        {step === "camera" && <CameraStep onCapture={handleCapture} />}

        {step === "image-preview" && (
          <ImagePreviewStep
            images={images}
            onRemove={handleRemoveImage}
            onAddAnother={() => setStep("camera")}
            onContinue={() => setStep("assignment")}
          />
        )}

        {step === "assignment" && (
          <AssignmentStep
            assignState={assignState}
            setAssignState={setAssignState}
            onBack={() => setStep("image-preview")}
            onContinue={() => {
              setStep("ocr-edit");
              if (lineas === null && !ocrPreview.isPending) leerFotos();
            }}
          />
        )}

        {step === "ocr-edit" && images.length > 0 && selectedTarjeta && (
          <OcrAndEditStep
            images={images}
            lineas={lineas}
            setLineas={setLineas}
            tipoGasto={tipoGasto}
            setTipoGasto={setTipoGasto}
            ocrError={ocrPreview.isError}
            onRetryOcr={leerFotos}
            assignState={assignState}
            tarjeta={selectedTarjeta}
            onBack={() => setStep("assignment")}
            onSuccess={(result) => {
              setOcrResult(result);
              setStep("success");
            }}
            onSaveRecents={handleSaveRecents}
          />
        )}
      </div>
    </div>
  );
}
