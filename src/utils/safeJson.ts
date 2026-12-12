export interface SafeJsonResult<T> {
  data: T | null;
  rawText: string;
  isJson: boolean;
}

/**
 * Safely parses a Fetch Response body as JSON without throwing SyntaxError
 * when a server or proxy returns HTML (e.g., <!DOCTYPE html>...), plain text, or empty content.
 */
export async function safeParseJsonResponse<T = Record<string, unknown>>(
  resp: Response
): Promise<SafeJsonResult<T>> {
  let rawText = '';
  try {
    rawText = await resp.text();
  } catch {
    return { data: null, rawText: '', isJson: false };
  }

  const cleaned = rawText.replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    return { data: null, rawText, isJson: false };
  }

  try {
    const parsed = JSON.parse(cleaned) as T;
    return { data: parsed, rawText, isJson: true };
  } catch {
    return { data: null, rawText, isJson: false };
  }
}

export function isProxyWarmupHtml(rawText: string): boolean {
  const trimmed = String(rawText || '').trim();
  return (
    (trimmed.startsWith('<') || /<!doctype\s+html|<html[\s>]/i.test(trimmed)) &&
    /<title>\s*Starting Server\.\.\.\s*<\/title>/i.test(trimmed)
  );
}

export function extractSafeApiError(
  resp: Response,
  data: { error?: string; message?: string } | null | undefined,
  rawText: string,
  fallback: string
): string {
  if (data && typeof data.error === 'string' && data.error.trim()) {
    return data.error.trim();
  }
  if (!resp.ok && data && typeof data.message === 'string' && data.message.trim()) {
    return data.message.trim();
  }

  const trimmed = rawText.trim();
  const looksLikeHtml =
    trimmed.startsWith('<') || /<!doctype\s+html|<html[\s>]/i.test(trimmed);

  if (resp.status === 401) {
    return 'Authentication required or session expired. Please sign in again.';
  }
  if (resp.status === 403) {
    return 'Access denied (403).';
  }
  if (resp.status === 404) {
    return 'API endpoint not found (404). Please ensure the server API routes are running.';
  }
  if (resp.status === 413) {
    return 'Uploaded file or payload is too large (413). Please scan fewer pages at once.';
  }
  if (resp.status === 429) {
    return 'Too many requests (429). Please wait a moment and try again.';
  }
  if (resp.status === 502 || resp.status === 503) {
    return `Backend service is temporarily unavailable (${resp.status}).`;
  }
  if (resp.status === 504) {
    return 'Server request timed out (504). Please try again.';
  }
  if (!resp.ok) {
    if (!looksLikeHtml && trimmed && trimmed.length <= 200) {
      return trimmed;
    }
    return `${fallback} (HTTP ${resp.status})`;
  }
  if (looksLikeHtml) {
    if (isProxyWarmupHtml(trimmed)) {
      return 'Server is starting up or temporarily unavailable. Please wait a few seconds and try again.';
    }
    return 'Server returned an HTML page instead of a JSON response. Please refresh or check API routing.';
  }
  return fallback;
}
