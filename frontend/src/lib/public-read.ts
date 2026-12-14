export type PublicReadError = "missing" | "offline" | "failed";
export type PublicReadState = "loading" | "retrying" | PublicReadError;

function waitForRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(finish, delay);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

// Only public GETs can be replayed. A checkout button's preflight omits onRetry.
export async function readPublicJson<T>(
  url: string, signal: AbortSignal, onRetry?: () => void,
): Promise<{ value: T } | { error: PublicReadError }> {
  for (const delay of onRetry ? [0, 1000, 3000] : [0]) {
    if (signal.aborted) break;
    if (!navigator.onLine) return { error: "offline" };
    if (delay) {
      onRetry?.();
      await waitForRetry(delay, signal);
      if (signal.aborted) break;
      if (!navigator.onLine) return { error: "offline" };
    }

    const attempt = new AbortController();
    const cancel = () => attempt.abort();
    const timeout = setTimeout(cancel, 8000);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const response = await fetch(url, { credentials: "omit", cache: "no-store", signal: attempt.signal });
      if (response.ok) return { value: await response.json() };
      if (response.status === 404) return { error: "missing" };
      if (![408, 500, 502, 503, 504].includes(response.status)) return { error: "failed" };
    } catch {
      if (!navigator.onLine) return { error: "offline" };
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
    }
  }
  return { error: "failed" };
}
