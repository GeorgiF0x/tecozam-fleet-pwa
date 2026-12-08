// ─── API Client ───────────────────────────────────────────────────────────────
// Thin fetch wrapper with auto-auth, token refresh and typed errors.

import { toast } from "sonner";
import { STORAGE_PREFIX as RECENT_PREFIX } from "@/lib/recent-storage";

const BASE_URL =
  process.env.NEXT_PUBLIC_API_URL ?? "https://bills-api.z-innova.com";

// ── Error class ───────────────────────────────────────────────────────────────
// .message es SIEMPRE legible para no-tecnicos (apto para mostrar en toasts).
// .technicalMessage preserva el original del backend/HTTP para depurar.
// .status es el codigo HTTP (0 = fallo de red, 1 = error desconocido).

export class ApiError extends Error {
  public readonly technicalMessage: string;
  constructor(
    public readonly status: number,
    technicalMessage: string,
  ) {
    super(friendlyMessage(status, technicalMessage));
    this.name = "ApiError";
    this.technicalMessage = technicalMessage;
  }
}

// Traduce un (status, mensaje del backend) en un mensaje apto para un usuario
// no tecnico. Si el backend ya manda un mensaje de negocio razonable (corto
// y sin trazas), lo respeta. Si no, mapea por codigo HTTP.
function friendlyMessage(status: number, backendMessage: string): string {
  const msg = (backendMessage ?? "").trim();
  const looksTechnical =
    !msg ||
    msg.length > 200 ||
    msg.startsWith("HTTP ") ||
    /exception|stacktrace|nullpointer|sqlexception/i.test(msg) ||
    /^error\s+interno/i.test(msg) ||
    /^internal\s+server\s+error/i.test(msg);

  // El 0 lo pone fetchWithAuth con el texto del navegador («Failed to fetch»,
  // «signal timed out»), que no es apto para el operario.
  if (status === 0) return "Sin conexión. Comprueba tu internet e inténtalo de nuevo.";
  if (!looksTechnical) return msg;

  if (status === 400) return "Hay un dato incorrecto. Revisa el formulario e inténtalo otra vez.";
  if (status === 401) return "Tu sesión ha caducado. Vuelve a iniciar sesión.";
  if (status === 403) return "No tienes permisos para hacer esto.";
  if (status === 404) return "No encontramos lo que buscabas.";
  if (status === 409) return "Ya existe un registro con esos datos.";
  if (status === 413) return "El archivo es demasiado grande.";
  if (status === 422) return "Algunos datos no son válidos. Revísalos.";
  if (status === 429) return "Estamos recibiendo demasiadas peticiones. Espera unos segundos.";
  if (status >= 500) return "Algo ha fallado en el servidor. Inténtalo de nuevo en unos segundos.";

  return "Ha ocurrido un error inesperado. Si persiste, avisa al administrador.";
}

// Red caída, timeout, 408, 429 o 5xx: se puede reintentar más tarde sin tocar la sesión.
export function esTransitorio(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

// ── Timeouts ──────────────────────────────────────────────────────────────────

const TIMEOUT_MS = 30_000;
// Las subidas de fotos esperan además a la IA del backend (hasta 90 s).
const TIMEOUT_SUBIDA_MS = 180_000;

function conTimeout(ms: number): AbortSignal | undefined {
  // shortcut: sin AbortSignal.timeout (Safari < 16) la petición no tiene límite.
  return typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

function errorDeRed(err: unknown): ApiError {
  return new ApiError(0, err instanceof Error ? err.message : "Network error");
}

// ── Token helpers (localStorage — SSR safe, persiste al cerrar la PWA) ───────
// FLEET-03: cambiamos de sessionStorage a localStorage para que la sesion
// sobreviva al cierre y reapertura de la aplicacion. El access token expira en
// 30 min y se renueva via /auth/campo/refresh; el refresh token vive 7 dias.

function getToken(key: string): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(key);
}

function setToken(key: string, value: string): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(key, value);
}

function removeToken(key: string): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(key);
}

export const tokens = {
  get access() {
    return getToken("accessToken");
  },
  get refresh() {
    return getToken("refreshToken");
  },
  set(access: string, refresh: string) {
    setToken("accessToken", access);
    setToken("refreshToken", refresh);
  },
  clear() {
    removeToken("accessToken");
    removeToken("refreshToken");
  },
};

// ── Normalise path ─────────────────────────────────────────────────────────────

function normalisePath(path: string): string {
  if (path.startsWith("/api") || path.startsWith("api")) return path;
  return `/api${path.startsWith("/") ? path : `/${path}`}`;
}

// ── Redirect helper ────────────────────────────────────────────────────────────

let sessionExpiredNotified = false;

function isOnLoginPath(): boolean {
  return typeof window !== "undefined" && window.location.pathname.startsWith("/login");
}

// Último perfil conocido, para abrir la app sin cobertura sin cerrar la sesión.
export const USUARIO_KEY = "tecozam-fleet:usuario";

/**
 * Datos del operario en este móvil: se borran al cerrar sesión y al caducar,
 * para que en un móvil compartido el siguiente no herede su perfil ni sus recientes.
 */
export function borrarDatosDelUsuario() {
  if (typeof window === "undefined") return;
  try {
    Object.keys(window.localStorage).forEach((key) => {
      if (
        key === USUARIO_KEY ||
        key.startsWith(RECENT_PREFIX) ||
        key.startsWith("recent-") ||
        key.startsWith("pin-") ||
        key.startsWith("last-")
      ) {
        window.localStorage.removeItem(key);
      }
    });
  } catch {
    // ignore
  }
}

function redirectToLogin(): never {
  tokens.clear();
  borrarDatosDelUsuario();
  if (typeof window !== "undefined") {
    if (!sessionExpiredNotified && !isOnLoginPath()) {
      sessionExpiredNotified = true;
      toast.error("Tu sesión ha expirado", {
        description: "Vuelve a iniciar sesión para continuar.",
        duration: 6000,
      });
    }
    window.location.href = "/login";
  }
  throw new ApiError(401, "Session expired");
}

function notifyForbidden(message: string) {
  // FLEET-02/03/BILLS-09: silenciamos el toast cuando ya estamos en /login,
  // porque las queries autenticadas pueden dispararse en background mientras
  // el usuario aun no ha iniciado sesion y mostrarian errores irrelevantes.
  if (isOnLoginPath()) return;
  // Llegamos aqui solo cuando tras un refresh el backend SIGUE devolviendo 403
  // (ver request()). Esto significa que el usuario esta autenticado pero
  // realmente no tiene permiso para esta accion — no es un problema de token.
  // En una PWA donde el operario solo ve cosas que le tocan esto deberia ser
  // raro, pero por si acaso mostramos algo no-tecnico.
  toast.error("Esta acción no está disponible", {
    description:
      message && message.length < 160 && !/forbidden|access denied/i.test(message)
        ? message
        : "Tu cuenta no tiene acceso a esta opcion. Si crees que es un error, avisa a tu administrador.",
    duration: 5000,
  });
}

// ── Token refresh ──────────────────────────────────────────────────────────────

let refreshPromise: Promise<string> | null = null;

// El backend guarda un único refresh token por usuario y lo rota en cada uso:
// si dos pestañas (o la PWA y el navegador) renuevan a la vez, la segunda
// recibe «no reconocido». El bloqueo las pone en fila y la segunda reutiliza
// el token que ha dejado la primera en localStorage.
function refreshAccessToken(accessRechazado: string | null): Promise<string> {
  refreshPromise ??= enExclusiva(() => renovarTokens(accessRechazado)).finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function enExclusiva(fn: () => Promise<string>): Promise<string> {
  if (typeof navigator === "undefined" || !navigator.locks) return fn();
  return await navigator.locks.request("tecozam-fleet-refresh", fn);
}

async function renovarTokens(accessRechazado: string | null): Promise<string> {
  const actual = tokens.access;
  if (actual && actual !== accessRechazado) return actual;

  const refreshToken = tokens.refresh;
  if (!refreshToken) return redirectToLogin();

  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/api/auth/campo/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
      signal: conTimeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw errorDeRed(err);
  }

  // Solo un rechazo del servidor cierra la sesión (un refresh caducado o no
  // reconocido llega como 400). Sin red o con el servidor caído se conservan
  // los tokens y las fotos en memoria: la siguiente petición lo reintenta.
  if (!res.ok) {
    if (esTransitorio(res.status)) throw new ApiError(res.status, `HTTP ${res.status}`);
    return redirectToLogin();
  }
  // Un portal cautivo puede responder 200 con HTML: tampoco es un rechazo.
  const data = await res.json().catch(() => null);
  if (!data?.accessToken) throw new ApiError(0, "Respuesta de refresh no válida");
  tokens.set(data.accessToken, data.refreshToken ?? refreshToken);
  return data.accessToken;
}

// ── Core fetch ────────────────────────────────────────────────────────────────

// Fetch con auth + refresh automatico, sin asumir el formato de la respuesta
// (request() la parsea como JSON; getBlob() la usa tal cual para binarios).
async function fetchWithAuth(
  path: string,
  init: RequestInit,
  retry = true,
): Promise<Response> {
  const url = `${BASE_URL}${normalisePath(path)}`;
  const accessToken = tokens.access;

  const headers = new Headers(init.headers);
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);

  // Capturamos el fallo de red para devolver siempre un ApiError. Sin esto
  // el componente recibiria un TypeError opaco ("Failed to fetch") y el
  // toast mostraria texto tecnico.
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers,
      signal: init.signal ?? conTimeout(init.body instanceof FormData ? TIMEOUT_SUBIDA_MS : TIMEOUT_MS),
    });
  } catch (networkErr) {
    throw errorDeRed(networkErr);
  }

  // 401 Y 403 disparan refresh. Spring Security devuelve 403 (no 401) cuando
  // el JWT esta caducado o invalido porque el JwtFilter marca el contexto como
  // anonimo y el AuthorizationFilter responde "Forbidden" al acceder a un
  // endpoint protegido sin auth. Para el usuario es indistinguible de un
  // token expirado normal — si no refrescamos, le aparece "Sin permisos"
  // cuando en realidad es "sesion expirada".
  // Si tras el refresh el backend SIGUE devolviendo 403 (retry=false), ahi
  // si es un 403 legitimo de permisos y lo tratamos como tal.
  if ((res.status === 401 || res.status === 403) && retry) {
    const newToken = await refreshAccessToken(accessToken);
    headers.set("Authorization", `Bearer ${newToken}`);
    return fetchWithAuth(path, { ...init, headers }, false);
  }

  return res;
}

async function request<T>(
  path: string,
  init: RequestInit,
  retry = true,
): Promise<T> {
  const res = await fetchWithAuth(path, init, retry);

  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      message = body?.message ?? body?.error ?? message;
    } catch {
      // ignore parse errors
    }
    // 403 con retry=false = ya intentamos refresh y sigue forbidden.
    // Es un permiso real, no un token caducado.
    if (res.status === 403) {
      notifyForbidden(message);
    }
    throw new ApiError(res.status, message);
  }

  // 204 No Content
  if (res.status === 204) return undefined as T;

  return res.json() as Promise<T>;
}

// ── Public client ─────────────────────────────────────────────────────────────

export const apiClient = {
  get<T>(path: string): Promise<T> {
    return request<T>(path, { method: "GET" });
  },

  post<T>(path: string, body?: unknown): Promise<T> {
    return request<T>(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  },

  patch<T>(path: string, body?: unknown): Promise<T> {
    return request<T>(path, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  },

  delete<T>(path: string): Promise<T> {
    return request<T>(path, { method: "DELETE" });
  },

  /** Multipart upload — caller builds the FormData. */
  upload<T>(path: string, formData: FormData): Promise<T> {
    // Do NOT set Content-Type — browser must set the boundary automatically.
    return request<T>(path, { method: "POST", body: formData });
  },

  /** Para binarios (p.ej. fotos de ticket): mismo auth/refresh, sin parsear como JSON. */
  async getBlob(path: string): Promise<Blob> {
    const res = await fetchWithAuth(path, { method: "GET" });
    if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
    return res.blob();
  },
};
