import { CliError } from "./errors.mjs";

export async function callLocalApi(conn, method, routePath, body = undefined, timeoutMs = 12_000) {
  const url = `${conn.baseUrl}${routePath}`;
  const headers = {
    Authorization: `Bearer ${conn.token}`,
    Accept: "application/json",
    // Explicit CLI identity; never masquerades as browser Web UI.
    "X-CodeTraxis-Client": "codetraxis-cli",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
    if (isTimeout) {
      throw new CliError("QUERY_TIMEOUT", `CodeTraxis Local API timed out after ${timeoutMs}ms.`);
    }
    throw new CliError(
      "SERVER_UNAVAILABLE",
      "Unable to connect to CodeTraxis Local API.",
      {
        cause: err instanceof Error ? err.message : String(err),
        hint: "Ensure CodeTraxis is running, or configure CODETRAXIS_LOCAL_API_URL when running in a remote container or sandbox.",
      }
    );
  }

  const rawText = await resp.text();
  let json;
  try {
    json = JSON.parse(rawText);
  } catch {
    throw new CliError(
      "INTERNAL_ERROR",
      `Unexpected non-JSON response from CodeTraxis Local API (HTTP ${resp.status}).`
    );
  }

  if (!resp.ok) {
    const errObj = json?.error || {};
    const code = typeof errObj.code === "string" ? errObj.code : "INTERNAL_ERROR";
    const message =
      typeof errObj.message === "string"
        ? errObj.message
        : `CodeTraxis Local API request failed (HTTP ${resp.status}).`;
    throw new CliError(code, message, errObj.details);
  }

  if (json?.project?.stale) {
    const stages = Array.isArray(json.project.staleStages)
      ? json.project.staleStages.join(", ")
      : "";
    process.stderr.write(
      `[codetraxis-cli] Warning: project index has stale stage(s)${stages ? ` (${stages})` : ""}. Verify edited files directly before changing code.\n`
    );
  }

  return json;
}
