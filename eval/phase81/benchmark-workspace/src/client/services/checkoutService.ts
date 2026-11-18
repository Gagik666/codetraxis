import { apiRequest } from "../../shared/apiClient";

export interface CheckoutPayload {
  items: Array<{ sku: string; quantity: number; unitPriceCents: number }>;
  idempotencyKey: string;
}

export interface CheckoutReceipt {
  orderId: string;
  chargeId: string;
  totalCents: number;
  status: "paid";
}

export function submitCheckoutRequest(
  payload: CheckoutPayload,
  accessToken: string,
  onRefreshToken: () => Promise<string | null>
): Promise<CheckoutReceipt> {
  return apiRequest<CheckoutReceipt>("/api/checkout", {
    method: "POST",
    body: payload,
    accessToken,
    onRefreshToken,
  });
}
