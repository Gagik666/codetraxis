import React, { createContext, useCallback, useMemo, useState } from "react";
import {
  loginRequest,
  logoutRequest,
  refreshSessionRequest,
  type AuthUser,
} from "../services/authService";

export interface AuthContextValue {
  user: AuthUser | null;
  accessToken: string | null;
  isAuthenticated: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  refreshAccessToken: () => Promise<string | null>;
  signOut: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState<string | null>(null);

  const signIn = useCallback(async (email: string, password: string) => {
    const session = await loginRequest(email, password);
    setUser(session.user);
    setAccessToken(session.accessToken);
    setRefreshToken(session.refreshToken);
  }, []);

  const refreshAccessToken = useCallback(async (): Promise<string | null> => {
    if (!refreshToken) return null;
    const refreshed = await refreshSessionRequest(refreshToken);
    setAccessToken(refreshed.accessToken);
    return refreshed.accessToken;
  }, [refreshToken]);

  const signOut = useCallback(async () => {
    if (accessToken) {
      await logoutRequest(accessToken).catch(() => null);
    }
    setUser(null);
    setAccessToken(null);
    setRefreshToken(null);
  }, [accessToken]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      accessToken,
      isAuthenticated: Boolean(user && accessToken),
      signIn,
      refreshAccessToken,
      signOut,
    }),
    [user, accessToken, signIn, refreshAccessToken, signOut]
  );

  return React.createElement(AuthContext.Provider, { value }, children);
}
