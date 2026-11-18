export interface ChargeRequest {
  userId: string;
  amountCents: number;
  idempotencyKey: string;
}

export interface ChargeResult {
  chargeId: string;
  capturedCents: number;
}

export function chargeCustomerCard(req: ChargeRequest): ChargeResult {
  if (req.amountCents <= 0) {
    throw new Error("Charge amount must be positive");
  }
  return {
    chargeId: `chg-${req.idempotencyKey}`,
    capturedCents: req.amountCents,
  };
}
