import crypto from "node:crypto";
import { LocalApiError } from "./skillTypes";

interface Grant {
  id: string;
  projectId: string;
  expiresAtMs: number;
  digest: string;
}

const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

/** Process-local, read-only credentials. Only digests are retained. */
export class ProjectCredentials {
  private readonly grants = new Map<string, Grant>();
  private readonly byDigest = new Map<string, Grant>();

  issue(projectId: string, ttlSeconds: number, serverExpiry: number) {
    const now = Date.now();
    for (const grant of this.grants.values()) {
      if (grant.expiresAtMs <= now) this.revoke(grant.id);
    }
    if (this.grants.size >= 128) {
      throw new LocalApiError("BUDGET_EXCEEDED", "Too many active agent credentials.");
    }
    const token = crypto.randomBytes(32).toString("base64url");
    const id = crypto.randomUUID();
    const expiresAtMs = Math.min(now + ttlSeconds * 1_000, serverExpiry);
    const grant = { id, projectId, expiresAtMs, digest: digest(token) };
    this.grants.set(id, grant);
    this.byDigest.set(grant.digest, grant);
    return { credentialId: id, projectId, expiresAtMs, token };
  }

  authenticate(header: string | undefined): Grant | undefined {
    const token = /^Bearer\s+([A-Za-z0-9_-]{43})$/i.exec(header?.trim() ?? "")?.[1];
    if (!token) return undefined;
    const grant = this.byDigest.get(digest(token));
    return grant && grant.expiresAtMs > Date.now() ? grant : undefined;
  }

  revoke(id: string): boolean {
    const grant = this.grants.get(id);
    if (!grant) return false;
    this.byDigest.delete(grant.digest);
    return this.grants.delete(id);
  }

  clear(): void {
    this.grants.clear();
    this.byDigest.clear();
  }
}
