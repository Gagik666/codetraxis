import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Request } from "express";

/** Consent is process-local and only changed by the authenticated dashboard API. */
export class LocalNavigationAccess {
  private readonly projects = new Set<string>();

  private readonly traceFiles = new Map<string,string>();
  traceFile(id:string) { return this.traceFiles.get(id); }
  setTraceFile(id:string,file?:string) {
    if (file) this.traceFiles.set(id,file); else this.traceFiles.delete(id);
  }
  private readonly bridges = new Map<string, {token:string; lastCall?:string; probeVerified?:boolean}>();

  grantBridge(id:string): string {
    let grant = this.bridges.get(id);
    if (!grant) {
      grant = {token:randomBytes(32).toString("base64url")};
      this.bridges.set(id, grant);
    }
    return grant.token;
  }
  revokeBridge(id:string) { this.bridges.delete(id); }
  hasBridge(id:string) { return this.bridges.has(id); }
  probeResult(id:string) { return this.bridges.get(id)?.probeVerified; }
  setProbeResult(id:string, verified:boolean) {
    const grant = this.bridges.get(id);
    if (grant) {
      grant.probeVerified = verified;
      if (!verified) delete grant.lastCall;
    }
  }
  lastBridgeCall(id:string) { return this.bridges.get(id)?.lastCall; }
  observeBridge(id:string) {
    const grant = this.bridges.get(id);
    if (grant) grant.lastCall = new Date().toISOString();
  }
  permits(id:string, req: Request) {
    const transport = req.get("X-CodeTraxis-Transport");
    if (transport !== "mcp" && transport !== "mcp-probe") return this.enabled(id);
    const token = this.bridges.get(id)?.token;
    const provided = Buffer.from(req.get("Authorization") ?? "");
    const expected = Buffer.from("Bearer " + token);
    return !!token && provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  enabled(projectId: string): boolean { return this.projects.has(projectId); }
  enable(projectId: string): void { this.projects.add(projectId); }
  revoke(projectId: string): void { this.projects.delete(projectId); }
  clear(): void { this.projects.clear(); this.bridges.clear(); this.traceFiles.clear(); }
}

export function isLoopbackPeer(req: Pick<Request, "socket">): boolean {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
}

export function isNativeNavigationRequest(req: Request): boolean {
  return isLoopbackPeer(req) &&
    /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i.test(req.headers.host ?? "") &&
    !Object.keys(req.headers).some(name =>
      name === "origin" || name === "referer" || name === "forwarded" ||
      name.startsWith("x-forwarded-") || name === "sec-fetch-site" || name === "sec-fetch-dest" ||
      (name === "sec-fetch-mode" && req.headers[name] !== "cors")
    );
}
