import cors from "cors";
import express from "express";
import { createAuthRouter } from "./routes/authRoutes";
import { createCheckoutRouter } from "./routes/checkoutRoutes";
import { createOrdersRouter } from "./routes/ordersRoutes";

export function createStorefrontServer() {
  const app = express();
  app.use(cors());
  app.use(express.json());

  app.use("/api/auth", createAuthRouter());
  app.use("/api/orders", createOrdersRouter());
  app.use("/api/checkout", createCheckoutRouter());

  return app;
}
