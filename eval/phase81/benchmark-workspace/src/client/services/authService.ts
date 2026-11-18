import { apiRequest } from "../../shared/apiClient";

export interface AuthUser {
  id: string;
  email: string;
  role: "customer" | "admin";
}

export interface AuthSessionPayload {
  user: AuthUser;
  accessToken: string;
  refreshToken: string;
}

export function loginRequest(email: string, password: string): Promise<AuthSessionPayload> {
  return apiRequest<AuthSessionPayload>("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
}

export function refreshSessionRequest(refreshToken: string): Promise<{ accessToken: string }> {
  return apiRequest<{ accessToken: string }>("/api/auth/refresh", {
    method: "POST",
    body: { refreshToken },
  });
}

export function logoutRequest(accessToken: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>("/api/auth/logout", {
    method: "POST",
    accessToken,
  });
}
