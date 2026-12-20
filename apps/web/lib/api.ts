const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:4000';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Per-request ceiling. A request that never gets an answer must end in a clear error, not an
 * endless spinner - the hosted backend runs on a free tier that can be slow to wake up. */
const REQUEST_TIMEOUT_MS = 30_000;

export const NETWORK_ERROR_CODE = 'NETWORK_ERROR';

const TOKEN_STORAGE_KEY = 'bcm.tokens';

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
}

export function getStoredTokens(): StoredTokens | null {
  if (typeof window === 'undefined') return null;
  const raw = window.localStorage.getItem(TOKEN_STORAGE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredTokens;
  } catch {
    return null;
  }
}

export function setStoredTokens(tokens: StoredTokens | null): void {
  if (typeof window === 'undefined') return;
  if (tokens) {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(tokens));
  } else {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

let refreshPromise: Promise<StoredTokens | null> | null = null;

async function refreshTokens(): Promise<StoredTokens | null> {
  const current = getStoredTokens();
  if (!current) return null;

  const res = await fetchWithTimeout(`${API_BASE_URL}/api/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: current.refreshToken }),
  });
  if (!res.ok) {
    setStoredTokens(null);
    return null;
  }
  const body = await res.json();
  const tokens: StoredTokens = { accessToken: body.tokens.accessToken, refreshToken: body.tokens.refreshToken };
  setStoredTokens(tokens);
  return tokens;
}

/** fetch() with a timeout, where a network failure/timeout surfaces as an ApiError (status 0)
 * rather than a bare TypeError - so callers can tell "server unreachable" from a real error. */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    const timedOut = err instanceof DOMException && err.name === 'AbortError';
    throw new ApiError(
      0,
      NETWORK_ERROR_CODE,
      timedOut
        ? 'The server is taking too long to respond - it may be waking up. Please try again in a moment.'
        : 'Could not reach the server. Check your connection and try again.'
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wakes the hosted backend (free-tier hosts sleep when idle) and resolves once it answers.
 * Polls the dependency-free liveness endpoint; ANY HTTP response counts as awake, including a
 * 404 from an older deploy that predates that endpoint. Resolves false if it never answers.
 */
export async function waitForBackend(
  options: { maxWaitMs?: number; onAttempt?: (attempt: number) => void } = {}
): Promise<boolean> {
  const { maxWaitMs = 180_000, onAttempt } = options;
  const deadline = Date.now() + maxWaitMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    onAttempt?.(attempt);
    try {
      await fetchWithTimeout(`${API_BASE_URL}/api/system/live`, { method: 'GET' }, 20_000);
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }
  return false;
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  json?: unknown;
  body?: BodyInit;
  skipAuth?: boolean;
}

async function request<T>(path: string, options: RequestOptions = {}, isRetry = false): Promise<T> {
  const { json, skipAuth, headers, ...rest } = options;
  const tokens = skipAuth ? null : getStoredTokens();

  const finalHeaders = new Headers(headers);
  if (json !== undefined) {
    finalHeaders.set('Content-Type', 'application/json');
  }
  if (tokens?.accessToken) {
    finalHeaders.set('Authorization', `Bearer ${tokens.accessToken}`);
  }

  const res = await fetchWithTimeout(`${API_BASE_URL}${path}`, {
    ...rest,
    headers: finalHeaders,
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });

  if (res.status === 401 && !skipAuth && !isRetry) {
    const refreshed = await (refreshPromise ??= refreshTokens().finally(() => {
      refreshPromise = null;
    }));
    if (refreshed) {
      return request<T>(path, options, true);
    }
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const contentType = res.headers.get('content-type') ?? '';
  const payload = contentType.includes('application/json') ? await res.json().catch(() => null) : null;

  if (!res.ok) {
    const message = payload?.error?.message ?? res.statusText;
    throw new ApiError(res.status, payload?.error?.code ?? 'UNKNOWN', message, payload?.error?.details);
  }

  return payload as T;
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => request<T>(path, { ...options, method: 'GET' }),
  post: <T>(path: string, json?: unknown, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'POST', json }),
  patch: <T>(path: string, json?: unknown, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'PATCH', json }),
  delete: <T>(path: string, options?: RequestOptions) => request<T>(path, { ...options, method: 'DELETE' }),
  postForm: <T>(path: string, formData: FormData, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'POST', body: formData }),
};

export { API_BASE_URL };
