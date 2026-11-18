import express, { type Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/authMiddleware";
import { findOrderByIdempotencyKey, savePaidOrder } from "../services/orderRepository";
import { chargeCustomerCard } from "../services/paymentGateway";

interface CheckoutLineItem {
  sku: string;
  quantity: number;
  unitPriceCents: number;
}

export function createCheckoutRouter(): Router {
  const router = express.Router();

  router.post("/", requireAuth, (req: AuthenticatedRequest, res) => {
    const userId = req.authUser?.sub ?? "anonymous";
    const { items = [], idempotencyKey = "" } = (req.body ?? {}) as {
      items?: CheckoutLineItem[];
      idempotencyKey?: string;
    };

    const existing = findOrderByIdempotencyKey(userId, idempotencyKey);
    if (existing) {
      res.json({
        orderId: existing.id,
        chargeId: `chg-${idempotencyKey}`,
        totalCents: existing.totalCents,
        status: existing.status,
      });
      return;
    }

    const totalCents = items.reduce(
      (sum, item) => sum + item.quantity * item.unitPriceCents,
      0
    );
    const charge = chargeCustomerCard({ userId, amountCents: totalCents, idempotencyKey });
    const order = savePaidOrder({ userId, totalCents, idempotencyKey });

    res.json({
      orderId: order.id,
      chargeId: charge.chargeId,
      totalCents: order.totalCents,
      status: order.status,
    });
  });

  return router;
}
