export interface StoredOrder {
  id: string;
  userId: string;
  totalCents: number;
  status: "pending" | "paid" | "cancelled";
  idempotencyKey?: string;
}

const ordersStore = new Map<string, StoredOrder>();

export function listOrdersForUser(userId: string): StoredOrder[] {
  return Array.from(ordersStore.values()).filter((o) => o.userId === userId);
}

export function findOrderByIdempotencyKey(
  userId: string,
  idempotencyKey: string
): StoredOrder | null {
  for (const order of ordersStore.values()) {
    if (order.userId === userId && order.idempotencyKey === idempotencyKey) {
      return order;
    }
  }
  return null;
}

export function savePaidOrder(input: {
  userId: string;
  totalCents: number;
  idempotencyKey: string;
}): StoredOrder {
  const order: StoredOrder = {
    id: `ord-${ordersStore.size + 1}`,
    userId: input.userId,
    totalCents: input.totalCents,
    status: "paid",
    idempotencyKey: input.idempotencyKey,
  };
  ordersStore.set(order.id, order);
  return order;
}
