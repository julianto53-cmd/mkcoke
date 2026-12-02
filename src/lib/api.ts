class ApiClient {
  private token: string | null = null;
  private csrfToken: string | null = null;

  setCredentials(token: string | null, csrfToken: string | null) {
    this.token = token;
    this.csrfToken = csrfToken;
  }

  getToken() {
    return this.token;
  }

  async request<T>(
    url: string,
    options: RequestInit & {
      extraHeaders?: Record<string, string>;
      retries?: number;
    } = {}
  ): Promise<T> {
    const {
      extraHeaders,
      headers: customHeaders,
      retries = 0,
      ...restOptions
    } = options;
    const method = (restOptions.method || 'GET').toUpperCase();
    const headers: Record<string, string> = {
      ...(restOptions.body && !(restOptions.body instanceof FormData)
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(customHeaders as Record<string, string> | undefined),
      ...(extraHeaders || {}),
    };

    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (
      this.csrfToken &&
      method !== 'GET' &&
      method !== 'HEAD' &&
      method !== 'OPTIONS'
    ) {
      headers['X-CSRF-Token'] = this.csrfToken;
    }

    const resolvedUrl = url.startsWith('/api/') ? url.slice(1) : url;
    let lastErr: unknown;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const res = await fetch(resolvedUrl, {
          ...restOptions,
          method,
          headers,
        });

        const contentType = res.headers.get('content-type') || '';
        const data = contentType.includes('application/json')
          ? await res.json().catch(() => ({}))
          : {};

        if (!res.ok) {
          const isTransientStatus =
            res.status === 429 ||
            res.status === 502 ||
            res.status === 503 ||
            res.status === 504;
          if (isTransientStatus && attempt < retries) {
            const delayMs =
              Math.min(4000, 350 * Math.pow(2, attempt)) +
              Math.floor(Math.random() * 400);
            await new Promise((r) => window.setTimeout(r, delayMs));
            continue;
          }
          throw new Error(
            (data as any)?.error || `Permintaan gagal (HTTP ${res.status}).`
          );
        }

        return data as T;
      } catch (err: any) {
        lastErr = err;
        const isNetworkError =
          err instanceof TypeError ||
          String(err?.message || '').toLowerCase().includes('fetch') ||
          String(err?.message || '').toLowerCase().includes('network');
        if (isNetworkError && attempt < retries) {
          const delayMs =
            Math.min(4000, 350 * Math.pow(2, attempt)) +
            Math.floor(Math.random() * 400);
          await new Promise((r) => window.setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new Error('Permintaan ke server gagal.');
  }
}

export const api = new ApiClient();

export function formatDateTime(iso: string | Date | null | undefined): string {
  if (!iso) return '-';
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return '-';
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

export function formatDurationSeconds(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
