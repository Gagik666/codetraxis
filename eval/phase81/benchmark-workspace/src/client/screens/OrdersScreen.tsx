import React from "react";
import { ErrorBanner } from "../../shared/ErrorBanner";
import { useOrders } from "../hooks/useOrders";
import { useCheckout } from "../hooks/useCheckout";

export function OrdersScreen() {
  const { orders, loading, error, reloadOrders, clearError } = useOrders();
  const { submitOrder, submitting } = useCheckout();

  const handleQuickReorder = async () => {
    await submitOrder([{ sku: "SKU-100", quantity: 1, unitPriceCents: 2500 }], "reorder-key-1");
    await reloadOrders();
  };

  return React.createElement(
    "section",
    null,
    React.createElement(ErrorBanner, { error, onDismiss: clearError }),
    loading ? React.createElement("span", null, "Loading...") : null,
    React.createElement(
      "button",
      { type: "button", disabled: submitting, onClick: handleQuickReorder },
      `Orders (${orders.length})`
    )
  );
}
