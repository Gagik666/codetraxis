import { useCallback, useState } from "react";
import {
  submitCheckoutRequest,
  type CheckoutPayload,
  type CheckoutReceipt,
} from "../services/checkoutService";
import { useAuth } from "./useAuth";

export function useCheckout() {
  const { accessToken, refreshAccessToken } = useAuth();
  const [receipt, setReceipt] = useState<CheckoutReceipt | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const submitOrder = useCallback(
    async (items: CheckoutPayload["items"], idempotencyKey: string) => {
      if (!accessToken) {
        throw new Error("Sign in required before checkout");
      }
      setSubmitting(true);
      setError(null);
      try {
        const res = await submitCheckoutRequest(
          { items, idempotencyKey },
          accessToken,
          refreshAccessToken
        );
        setReceipt(res);
        return res;
      } catch (err) {
        const normalized = err instanceof Error ? err : new Error("Checkout failed");
        setError(normalized);
        throw normalized;
      } finally {
        setSubmitting(false);
      }
    },
    [accessToken, refreshAccessToken]
  );

  return { receipt, submitting, error, submitOrder, clearError: () => setError(null) };
}
