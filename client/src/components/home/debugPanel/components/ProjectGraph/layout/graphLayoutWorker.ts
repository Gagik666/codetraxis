import { computeGraphLayout, type ComputeLayoutRequest } from "./graphLayoutEngine";

export interface LayoutWorkerMessage {
  jobId: number;
  request: ComputeLayoutRequest;
}

export interface LayoutWorkerResponse {
  jobId: number;
  positions: Record<string, { x: number; y: number }>;
  durationMs: number;
}

self.onmessage = (event: MessageEvent<LayoutWorkerMessage>) => {
  const started = performance.now();
  const { jobId, request } = event.data;
  const positions = computeGraphLayout(request);
  const response: LayoutWorkerResponse = {
    jobId,
    positions,
    durationMs: Number((performance.now() - started).toFixed(2)),
  };
  self.postMessage(response);
};
