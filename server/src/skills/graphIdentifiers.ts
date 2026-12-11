import { LocalApiError } from "./skillTypes";

export function normalizeGraphNodeId(value: string): string {
  const id = value.trim();
  if (/^[a-f0-9]{32}$/i.test(id)) return `sym:${id}`;
  if (/^\d+$/.test(id)) return normalizeGraphNodeId(`file:${id}`);
  const match = /^(proj|dir|file|sym|pkg):([^\s\x00-\x1f\x7f]+)$/u.exec(id);
  if (!match || id.length > 256 || /^(proj|dir|file|sym|pkg):/.test(match[2]!) ||
      (match[1] === "file" && (!/^\d+$/.test(match[2]!) || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) <= 0))) {
    throw new LocalApiError("INVALID_INPUT", "Invalid graph ID. Use a returned symbolId, fileId, or typed nodeId.");
  }
  return match[1] === "file" ? `file:${Number(match[2])}` : id;
}

export function classifyGraphEndpoint(value: string) {
  if (/^[a-z]+:/i.test(value) || /^\d+$/.test(value) || /^[a-f0-9]{32}$/i.test(value)) {
    return { nodeId: normalizeGraphNodeId(value) };
  }
  if (/[\\/]/.test(value) || /\.[A-Za-z0-9]{1,8}$/.test(value)) return { path: value };
  return { symbol: value };
}

export function assertSingleGraphSelector(...values: unknown[]): void {
  if (values.filter(value => value !== undefined).length !== 1 ||
      values.some(value => typeof value === "string" && !value.trim())) {
    throw new LocalApiError("INVALID_INPUT", "Provide exactly one graph selector per endpoint.");
  }
}
