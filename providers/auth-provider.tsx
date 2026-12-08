"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { useRouter, usePathname } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { apiClient, tokens, ApiError, esTransitorio } from "@/lib/api-client";
import { STORAGE_PREFIX as RECENT_PREFIX } from "@/lib/recent-storage";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AuthUser {
  username: string;
  rol: string;
  trabajadorId?: number;
  trabajadorNombre?: string;
  puedeEditarTickets: boolean;
}

interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => void;
  recargarPerfil: () => Promise<void>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const PUBLIC_PATHS = ["/login"];

const ALLOWED_ROLES = [
  "ROLE_CAMPO",
  "CAMPO",
  "ROLE_CONSULTA",
  "CONSULTA",
];

function isAllowedRole(rol: string): boolean {
  return ALLOWED_ROLES.some((r) => r === rol.toUpperCase());
}

interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  username: string;
  rol: string;
  expiresIn?: number;
}

// UsuarioCampoDTO del backend: nombre y apellidos sueltos y sin rol.
interface MeResponse {
  username: string;
  nombre?: string | null;
  apellidos?: string | null;
  trabajadorId?: number | null;
  puedeEditarTickets?: boolean;
}

// /auth/campo solo emite ROLE_CAMPO (AuthCampoService), por eso /me no trae el rol.
function toAuthUser(me: MeResponse, rol = "ROLE_CAMPO"): AuthUser {
  return {
    username: me.username,
    rol,
    trabajadorId: me.trabajadorId ?? undefined,
    trabajadorNombre: [me.nombre, me.apellidos].filter(Boolean).join(" ") || undefined,
    puedeEditarTickets: me.puedeEditarTickets ?? false,
  };
}

// Último perfil conocido, para abrir la app sin cobertura sin cerrar la sesión.
const USUARIO_KEY = "tecozam-fleet:usuario";

function leerUsuarioGuardado(): AuthUser | null {
  try {
    const raw = localStorage.getItem(USUARIO_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  } catch {
    return null;
  }
}

// ─── Context ──────────────────────────────────────────────────────────────────

const AuthContext = createContext<AuthContextValue | null>(null);

// ─── Provider ─────────────────────────────────────────────────────────────────

export function AuthProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();

  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const aplicarUsuario = useCallback((u: AuthUser | null) => {
    setUser(u);
    try {
      if (u) localStorage.setItem(USUARIO_KEY, JSON.stringify(u));
      else localStorage.removeItem(USUARIO_KEY);
    } catch {
      // localStorage no disponible: solo se pierde el arranque sin cobertura
    }
  }, []);

  const recargarPerfil = useCallback(
    async (rol?: string) => {
      // Se auto-renueva el token vía api-client si hace falta.
      const me = await apiClient.get<MeResponse>("/auth/campo/me");
      // Un logout durante la petición no debe resucitar la sesión.
      if (tokens.refresh) aplicarUsuario(toAuthUser(me, rol));
    },
    [aplicarUsuario],
  );

  // ── Session restore on mount ──────────────────────────────────────────────

  const restoreSession = useCallback(async () => {
    setIsLoading(true);
    try {
      if (!tokens.refresh) {
        setUser(null);
        return;
      }
      await recargarPerfil();
    } catch (err) {
      // Sin red o con el servidor caído se conserva la sesión con el último
      // perfil conocido. Si el servidor rechazó el refresh, api-client ya ha
      // borrado los tokens y redirigido a /login.
      if (err instanceof ApiError && esTransitorio(err.status)) {
        setUser(leerUsuarioGuardado());
      } else {
        tokens.clear();
        aplicarUsuario(null);
      }
    } finally {
      setIsLoading(false);
    }
  }, [recargarPerfil, aplicarUsuario]);

  useEffect(() => {
    restoreSession();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // El backend comprueba puedeEditarTickets en cada petición: al volver a la
  // app o recuperar la conexión se refresca el perfil para no mostrar
  // botones que darían 403 (ni ocultar un permiso recién concedido).
  const haySesion = user !== null;
  useEffect(() => {
    if (!haySesion) return;
    function refrescar() {
      if (document.visibilityState === "visible") recargarPerfil().catch(() => {});
    }
    document.addEventListener("visibilitychange", refrescar);
    window.addEventListener("online", refrescar);
    return () => {
      document.removeEventListener("visibilitychange", refrescar);
      window.removeEventListener("online", refrescar);
    };
  }, [haySesion, recargarPerfil]);

  // ── Route guard ───────────────────────────────────────────────────────────

  useEffect(() => {
    if (isLoading) return;
    const isPublic = PUBLIC_PATHS.some((p) => pathname.startsWith(p));
    if (!user && !isPublic) {
      router.replace("/login");
    }
  }, [isLoading, user, pathname, router]);

  // ── Login ─────────────────────────────────────────────────────────────────

  const login = useCallback(
    async (username: string, password: string) => {
      const data = await apiClient.post<LoginResponse>("/auth/campo/login", {
        username,
        password,
      });

      if (!isAllowedRole(data.rol)) {
        throw new ApiError(
          403,
          "Esta cuenta es para operarios. Accede desde bills.z-innova.com",
        );
      }

      tokens.set(data.accessToken, data.refreshToken);

      try {
        await recargarPerfil(data.rol);
      } catch {
        aplicarUsuario(toAuthUser({ username: data.username }, data.rol));
      }

      router.replace("/");
    },
    [router, recargarPerfil, aplicarUsuario],
  );

  // ── Logout ────────────────────────────────────────────────────────────────
  // FLEET-02: limpieza completa del estado de sesion. Si no limpiamos la cache
  // de TanStack Query ni el localStorage del usuario anterior, al iniciar sesion
  // con otro usuario se ven temporalmente sus datos (riesgo de seguridad y de
  // que los tickets queden asociados al usuario incorrecto).
  const logout = useCallback(() => {
    tokens.clear();
    aplicarUsuario(null);
    queryClient.clear();
    if (typeof window !== "undefined") {
      try {
        // Borrar todas las preferencias por-usuario que cachemos en localStorage
        Object.keys(window.localStorage).forEach((key) => {
          if (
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
    router.replace("/login");
  }, [router, queryClient, aplicarUsuario]);

  // ── Value ─────────────────────────────────────────────────────────────────

  return (
    <AuthContext.Provider
      value={{
        user,
        isLoading,
        isAuthenticated: !!user,
        login,
        logout,
        recargarPerfil,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
