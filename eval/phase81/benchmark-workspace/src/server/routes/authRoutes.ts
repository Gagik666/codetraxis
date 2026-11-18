import express, { type Router } from "express";
import jwt from "jsonwebtoken";
import { requireAuth, verifyAccessToken, type AuthenticatedRequest } from "../middleware/authMiddleware";

const JWT_SECRET = process.env.JWT_SECRET || "dev-only-jwt-secret";

export function createAuthRouter(): Router {
  const router = express.Router();

  router.post("/login", (req, res) => {
    const { email } = (req.body ?? {}) as { email?: string; password?: string };
    const user = { id: "usr-1", email: email ?? "demo@example.com", role: "customer" as const };
    const accessToken = jwt.sign({ sub: user.id, email: user.email, role: user.role }, JWT_SECRET, {
      expiresIn: "15m",
    });
    const refreshToken = jwt.sign({ sub: user.id, email: user.email, role: user.role }, JWT_SECRET, {
      expiresIn: "7d",
    });
    res.json({ user, accessToken, refreshToken });
  });

  router.post("/refresh", (req, res) => {
    const { refreshToken } = (req.body ?? {}) as { refreshToken?: string };
    if (!refreshToken) {
      res.status(400).json({ code: "MISSING_REFRESH_TOKEN", message: "refreshToken required" });
      return;
    }
    const claims = verifyAccessToken(refreshToken);
    const accessToken = jwt.sign(claims, JWT_SECRET, { expiresIn: "15m" });
    res.json({ accessToken });
  });

  router.post("/logout", requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ ok: true, userId: req.authUser?.sub ?? null });
  });

  return router;
}
