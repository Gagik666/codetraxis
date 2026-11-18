import express, { type Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/authMiddleware";
import { listOrdersForUser } from "../services/orderRepository";

export function createOrdersRouter(): Router {
  const router = express.Router();

  router.get("/", requireAuth, (req: AuthenticatedRequest, res) => {
    const userId = req.authUser?.sub ?? "";
    const orders = listOrdersForUser(userId);
    res.json({ orders });
  });

  return router;
}
