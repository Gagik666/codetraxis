export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export interface ApiRequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  accessToken?: string | null;
  onRefreshToken?: () => Promise<string | null>;
}

export async function apiRequest<T>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (options.accessToken) {
    headers.Authorization = `Bearer ${options.accessToken}`;
  }

  const execute = (reqHeaders: Record<string, string>) =>
    fetch(path, {
      method: options.method ?? "GET",
      headers: reqHeaders,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

  let response = await execute(headers);
  if (response.status === 401 && options.onRefreshToken) {
    const nextToken = await options.onRefreshToken();
    if (nextToken) {
      headers.Authorization = `Bearer ${nextToken}`;
      response = await execute(headers);
    }
  }

  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as {
      code?: string;
      message?: string;
    };
    throw new ApiError(
      response.status,
      errBody.code ?? "HTTP_ERROR",
      errBody.message ?? `Request failed with status ${response.status}`
    );
  }

  return (await response.json()) as T;
}
