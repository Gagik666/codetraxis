import { useCallback, useEffect, useState } from "react";
import { fetchOrdersRequest, type OrderSummary } from "../services/ordersService";
import { useAuth } from "./useAuth";

export function useOrders() {
  const { accessToken, refreshAccessToken } = useAuth();
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const reloadOrders = useCallback(async () => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchOrdersRequest(accessToken, refreshAccessToken);
      setOrders(data.orders);
    } catch (err) {
      setError(err instanceof Error ? err : new Error("Failed to load orders"));
    } finally {
      setLoading(false);
    }
  }, [accessToken, refreshAccessToken]);

  useEffect(() => {
    void reloadOrders();
  }, [reloadOrders]);

  return { orders, loading, error, reloadOrders, clearError: () => setError(null) };
}
