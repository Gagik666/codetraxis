import { apiRequest } from "../../shared/apiClient";

export interface OrderSummary {
  id: string;
  userId: string;
  totalCents: number;
  status: "pending" | "paid" | "cancelled";
}

export function fetchOrdersRequest(
  accessToken: string,
  onRefreshToken: () => Promise<string | null>
): Promise<{ orders: OrderSummary[] }> {
  return apiRequest<{ orders: OrderSummary[] }>("/api/orders", {
    method: "GET",
    accessToken,
    onRefreshToken,
  });
}
