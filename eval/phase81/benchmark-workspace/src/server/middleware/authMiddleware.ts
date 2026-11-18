import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";

export interface VerifiedJwtClaims {
  sub: string;
  email: string;
  role: "customer" | "admin";
}

export interface AuthenticatedRequest extends Request {
  authUser?: VerifiedJwtClaims;
}

const JWT_SECRET = process.env.JWT_SECRET || "dev-only-jwt-secret";

export function verifyAccessToken(token: string): VerifiedJwtClaims {
  const decoded = jwt.verify(token, JWT_SECRET) as VerifiedJwtClaims;
  return {
    sub: decoded.sub,
    email: decoded.email,
    role: decoded.role,
  };
}

export function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  const authHeader = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match) {
    res.status(401).json({ code: "MISSING_TOKEN", message: "Authorization header required" });
    return;
  }

  try {
    req.authUser = verifyAccessToken(match[1]!);
    next();
  } catch {
    res.status(401).json({ code: "INVALID_TOKEN", message: "Access token expired or invalid" });
  }
}
