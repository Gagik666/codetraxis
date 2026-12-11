#!/usr/bin/env node
"use strict";

/**
 * CodeTraxis — Phase H.1 Redacted Loopback Request/Response Trace Recorder Proxy
 *
 * Sits strictly on 127.0.0.1 in front of an isolated disposable CodeTraxis server
 * during real-agent A/B retests. Retains every request/response pair in JSONL with
 * automatic redaction of credentials, tokens, secrets, and user home paths.
 *
 * Usage:
 *   node eval/phase-h1/trace-proxy.mjs \
 *     --upstream-port 3444 \
 *     --listen-port 3445 \
 *     --out-dir /tmp/ct-h1-ab-traces/arm-b
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const SECRET_PATTERNS = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/\b(?:sk|pk|ghp|gho|xox[baprs])-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_KEY]"],
  [/((?:\\?["'])?(?:password|passwd|secret|apiKey|api_key|accessToken|refreshToken|token|authorization)(?:\\?["'])?\s*[:=]\s*\\?["'])([^"'\\\r\n]{6,})(\\?["'])/gi, "$1[REDACTED]$3"],
];

export function redactText(input) {
  if (typeof input !== "string" || input.length === 0) return input;
  let out = input;
  const home = os.homedir();
  if (home && home.length > 1) {
    out = out.split(home).join("~");
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactHeaders(headers) {
  const clean = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "set-cookie" || lower.includes("token") || lower.includes("secret") || lower.includes("api-key")) {
      clean[lower] = "[REDACTED]";
    } else if (Array.isArray(v)) {
      clean[lower] = v.map((item) => redactText(String(item)));
    } else if (v !== undefined) {
      clean[lower] = redactText(String(v));
    }
  }
  return clean;
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createTraceProxy({ upstreamPort, listenPort = 0, outDir }) {
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
    throw new Error(`Invalid upstreamPort: ${upstreamPort}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const tracePath = path.join(outDir, "trace.jsonl");
  const summaryPath = path.join(outDir, "trace-summary.json");

  let seq = 0;
  const summary = {
    startedAt: new Date().toISOString(),
    upstream: `http://127.0.0.1:${upstreamPort}`,
    totalRequests: 0,
    byEndpoint: {},
    contextViews: { navigation: 0, contextPack: 0 },
    continuationRequests: 0,
    responsesWithContinuationCursor: 0,
    statusCounts: {},
    totalRequestBytes: 0,
    totalResponseBytes: 0,
    totalResponseEstTokens: 0,
    totalLatencyMs: 0,
  };

  const writeSummary = () => {
    const payload = {
      ...summary,
      updatedAt: new Date().toISOString(),
      avgLatencyMs: summary.totalRequests ? Number((summary.totalLatencyMs / summary.totalRequests).toFixed(2)) : 0,
    };
    fs.writeFileSync(summaryPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return payload;
  };

  const server = http.createServer((req, res) => {
    const reqChunks = [];
    req.on("data", (chunk) => reqChunks.push(chunk));
    req.on("end", () => {
      const reqBuf = Buffer.concat(reqChunks);
      const reqText = reqBuf.toString("utf8");
      const reqJson = safeParseJson(reqText);
      const t0 = performance.now();
      const requestIndex = ++seq;
      const urlPath = (req.url || "/").split("?")[0];

      const forwardHeaders = { ...req.headers, host: `127.0.0.1:${upstreamPort}` };
      const proxyReq = http.request(
        {
          hostname: "127.0.0.1",
          port: upstreamPort,
          path: req.url || "/",
          method: req.method || "GET",
          headers: forwardHeaders,
        },
        (proxyRes) => {
          const resChunks = [];
          proxyRes.on("data", (chunk) => resChunks.push(chunk));
          proxyRes.on("end", () => {
            const resBuf = Buffer.concat(resChunks);
            const resText = resBuf.toString("utf8");
            const latencyMs = Number((performance.now() - t0).toFixed(2));
            const statusCode = proxyRes.statusCode || 502;
            const resJson = safeParseJson(resText);

            const hasCursor = Boolean(
              resJson?.navigation?.continuation?.cursor ||
              resJson?.contextPack?.continuation?.cursor ||
              resJson?.nextCursor
            );

            summary.totalRequests++;
            summary.byEndpoint[urlPath] = (summary.byEndpoint[urlPath] || 0) + 1;
            summary.statusCounts[String(statusCode)] = (summary.statusCounts[String(statusCode)] || 0) + 1;
            summary.totalRequestBytes += reqBuf.length;
            summary.totalResponseBytes += resBuf.length;
            summary.totalResponseEstTokens += Math.ceil(resBuf.length / 4);
            summary.totalLatencyMs = Number((summary.totalLatencyMs + latencyMs).toFixed(2));
            if (urlPath.endsWith("/context")) {
              if (reqJson?.view === "navigation") summary.contextViews.navigation++;
              else summary.contextViews.contextPack++;
            }
            if (urlPath.endsWith("/context/continue")) {
              summary.continuationRequests++;
            }
            if (hasCursor) summary.responsesWithContinuationCursor++;

            const record = {
              seq: requestIndex,
              timestamp: new Date().toISOString(),
              method: req.method || "GET",
              url: redactText(req.url || "/"),
              endpoint: urlPath,
              statusCode,
              latencyMs,
              requestBytes: reqBuf.length,
              responseBytes: resBuf.length,
              responseSha256: createHash("sha256").update(resBuf).digest("hex"),
              responseEstTokens: Math.ceil(resBuf.length / 4),
              continuationCursorReturned: hasCursor,
              requestHeaders: redactHeaders(req.headers),
              requestBody: redactText(reqText),
              responseHeaders: redactHeaders(proxyRes.headers),
              responseBody: redactText(resText),
            };
            fs.appendFileSync(tracePath, JSON.stringify(record) + "\n", "utf8");
            writeSummary();

            res.writeHead(statusCode, proxyRes.headers);
            res.end(resBuf);
          });
        }
      );

      proxyReq.on("error", (err) => {
        const latencyMs = Number((performance.now() - t0).toFixed(2));
        const body = JSON.stringify({ error: { code: "UPSTREAM_UNAVAILABLE", message: err.message } });
        summary.totalRequests++;
        summary.statusCounts["502"] = (summary.statusCounts["502"] || 0) + 1;
        fs.appendFileSync(
          tracePath,
          JSON.stringify({
            seq: requestIndex,
            timestamp: new Date().toISOString(),
            method: req.method || "GET",
            url: redactText(req.url || "/"),
            endpoint: urlPath,
            statusCode: 502,
            latencyMs,
            requestBytes: reqBuf.length,
            responseBytes: Buffer.byteLength(body),
            error: redactText(err.message),
          }) + "\n",
          "utf8"
        );
        writeSummary();
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(body);
      });

      if (reqBuf.length > 0) proxyReq.write(reqBuf);
      proxyReq.end();
    });
  });

  return {
    tracePath,
    summaryPath,
    start: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(listenPort, "127.0.0.1", () => {
          const addr = server.address();
          resolve({ port: typeof addr === "object" && addr ? addr.port : listenPort, tracePath, summaryPath });
        });
      }),
    stop: () =>
      new Promise((resolve) => {
        const finalSummary = writeSummary();
        server.close(() => resolve(finalSummary));
      }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const upstreamPort = Number(getArg("--upstream-port", ""));
  const listenPort = Number(getArg("--listen-port", "0"));
  const outDir = path.resolve(getArg("--out-dir", path.join(os.tmpdir(), "ct-h1-traces")));

  if (!upstreamPort) {
    console.error("Usage: node eval/phase-h1/trace-proxy.mjs --upstream-port <PORT> [--listen-port <PORT>] [--out-dir <DIR>]");
    process.exit(2);
  }
  const proxy = createTraceProxy({ upstreamPort, listenPort, outDir });
  proxy.start().then(({ port, tracePath, summaryPath }) => {
    console.log(JSON.stringify({ status: "listening", listenUrl: `http://127.0.0.1:${port}`, upstreamUrl: `http://127.0.0.1:${upstreamPort}`, tracePath, summaryPath }));
    const shutdown = () => {
      proxy.stop().then((s) => {
        console.log(JSON.stringify({ status: "stopped", summary: s }));
        process.exit(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}
