import { COMPACT_MAX_BYTES, DEFAULT_MAX_BYTES } from "./config.mjs";
import { CliError } from "./errors.mjs";

function serialize(obj, compactSerialization) {
  return compactSerialization ? JSON.stringify(obj) : JSON.stringify(obj, null, 2);
}

function byteLengthOf(obj, compactSerialization) {
  return Buffer.byteLength(serialize(obj, compactSerialization), "utf8");
}

function recordOmitted(omittedMap, key, count = 1) {
  omittedMap[key] = (omittedMap[key] ?? 0) + count;
}

function attachTruncationMetadata(clone, omittedMap, targetBytes) {
  if (!clone.data || typeof clone.data !== "object" || Array.isArray(clone.data)) {
    return;
  }
  const existingMeta =
    clone.data.metadata && typeof clone.data.metadata === "object" && !Array.isArray(clone.data.metadata)
      ? clone.data.metadata
      : {};
  clone.data.metadata = {
    ...existingMeta,
    cliTruncated: true,
    maxBytes: targetBytes,
    omitted: omittedMap,
  };
}

function trimLargestArrays(obj, targetBytes, compactSerialization) {
  if (byteLengthOf(obj, compactSerialization) <= targetBytes) {
    return { value: obj, truncated: false, compactSerialization };
  }

  // If caller asked for pretty JSON + strict byte budget, switch to single-line JSON first before discarding content
  let activeCompact = compactSerialization;
  if (!activeCompact && byteLengthOf(obj, true) <= targetBytes) {
    return { value: obj, truncated: false, compactSerialization: true };
  }
  activeCompact = true;

  const clone = structuredClone(obj);
  const omitted = {};
  let truncated = false;

  const ensureMetadataAttached = () => {
    truncated = true;
    attachTruncationMetadata(clone, omitted, targetBytes);
  };

  const shrinkArrayFields = (node, minLen) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    for (const [k, val] of Object.entries(node)) {
      if (k === "metadata") continue;
      if (Array.isArray(val) && val.length > minLen) {
        while (val.length > minLen && byteLengthOf(clone, activeCompact) > targetBytes) {
          val.pop();
          recordOmitted(omitted, k, 1);
          ensureMetadataAttached();
        }
      } else if (val && typeof val === "object") {
        shrinkArrayFields(val, minLen);
      }
      if (byteLengthOf(clone, activeCompact) <= targetBytes) break;
    }
  };

  // Pass 1: reduce large arrays while keeping at least 1 entry per non-empty array
  shrinkArrayFields(clone, 1);

  // Pass 2: shorten verbose string fields (e.g. excerpt bodies/summaries)
  if (byteLengthOf(clone, activeCompact) > targetBytes) {
    const shortenStrings = (node, maxChars) => {
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) {
        if (k === "metadata" || k === "command") continue;
        if (typeof v === "string" && v.length > maxChars) {
          node[k] = `${v.slice(0, Math.max(0, maxChars - 3))}...`;
          recordOmitted(omitted, `${k}_chars`, v.length - maxChars);
          ensureMetadataAttached();
        } else if (v && typeof v === "object") {
          shortenStrings(v, maxChars);
        }
      }
    };
    shortenStrings(clone, 140);
  }

  // Pass 3: drain remaining arrays down to empty until strictly <= targetBytes (accounting for omitted metadata!)
  if (byteLengthOf(clone, activeCompact) > targetBytes) {
    shrinkArrayFields(clone, 0);
  }

  // Pass 4: if single-item scalar context fields still exceed tight limit, drop optional summary/excerpt objects cleanly
  if (byteLengthOf(clone, activeCompact) > targetBytes && clone.data?.context && typeof clone.data.context === "object") {
    for (const optKey of ["redactionSummary", "warnings", "otherUnits", "excerpts", "citations", "graphRelationships", "relevantSymbols", "relevantFiles"]) {
      if (byteLengthOf(clone, activeCompact) <= targetBytes) break;
      if (optKey in clone.data.context) {
        const prev = clone.data.context[optKey];
        const count = Array.isArray(prev) ? prev.length : 1;
        if (count > 0 || prev !== null) {
          recordOmitted(omitted, optKey, count);
        }
        delete clone.data.context[optKey];
        ensureMetadataAttached();
      }
    }
  }

  if (byteLengthOf(clone, activeCompact) > targetBytes) {
    throw new CliError(
      "BUDGET_EXCEEDED",
      `Serialized response cannot fit within --max-bytes ${targetBytes}. Increase --max-bytes or use a narrower query.`,
      { maxBytes: targetBytes, requiredMinBytes: byteLengthOf(clone, activeCompact) }
    );
  }

  return { value: clone, truncated, compactSerialization: activeCompact };
}

export function formatSuccessEnvelope(commandName, data, options = {}) {
  const compact = Boolean(options.compact);
  const pretty = Boolean(options.pretty);
  const maxBytes = options.maxBytes ?? (compact ? COMPACT_MAX_BYTES : DEFAULT_MAX_BYTES);

  const envelope = {
    success: true,
    command: commandName,
    data,
    error: null,
  };

  // Minified JSON is the default; only emit pretty-printed JSON when --pretty is requested
  const { value, compactSerialization } = trimLargestArrays(envelope, maxBytes, !pretty);
  return serialize(value, compactSerialization);
}

export function formatErrorEnvelope(commandName, err) {
  const envelope = {
    success: false,
    command: commandName || "unknown",
    data: null,
    error: {
      code: err?.code || "INTERNAL_ERROR",
      message: err?.message || "Unexpected CodeTraxis CLI error.",
      ...(err?.details ? { details: err.details } : {}),
    },
  };
  return JSON.stringify(envelope, null, 2);
}
