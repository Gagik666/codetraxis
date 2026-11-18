export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
  SERVER_UNAVAILABLE: 3,
  UNAUTHORIZED: 4,
  NO_ACTIVE_PROJECT: 5,
  PROJECT_NOT_READY: 6,
  QUERY_TIMEOUT: 7,
};

export function exitCodeForErrorCode(code) {
  switch (code) {
    case "INVALID_INPUT":
    case "INVALID_ARGUMENTS":
    case "UNKNOWN_COMMAND":
      return EXIT_CODES.INVALID_INPUT;
    case "SERVER_UNAVAILABLE":
    case "INVALID_RUNTIME_METADATA":
      return EXIT_CODES.SERVER_UNAVAILABLE;
    case "UNAUTHORIZED":
    case "RUNTIME_EXPIRED":
    case "ACCESS_DENIED":
      return EXIT_CODES.UNAUTHORIZED;
    case "NO_ACTIVE_PROJECT":
    case "PROJECT_NOT_REGISTERED":
      return EXIT_CODES.NO_ACTIVE_PROJECT;
    case "PROJECT_INDEX_NOT_READY":
    case "STALE_INDEX":
      return EXIT_CODES.PROJECT_NOT_READY;
    case "QUERY_TIMEOUT":
      return EXIT_CODES.QUERY_TIMEOUT;
    default:
      return EXIT_CODES.ERROR;
  }
}

export class CliError extends Error {
  constructor(code, message, details = undefined, exitCode = exitCodeForErrorCode(code)) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.details = details;
    this.exitCode = exitCode;
  }
}
