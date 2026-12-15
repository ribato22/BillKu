import { NextResponse, type NextRequest } from "next/server";

export const config = { matcher: "/api/:path*" };

// The web and API containers may wake at different times. Only probe on
// demand. Concurrent requests may share readiness, never user data or bodies.
const backend = new URL(process.env.BACKEND_URL || "http://localhost:4000");
const health = new URL("/health", backend);
let readyUntil = 0;
let pending: Promise<boolean> | undefined;

async function waitForApi() {
  const deadline = Date.now() + 10_000;
  for (const pause of [0, 200, 400, 800, 1200, 1600, 1600, 1600, 1600]) {
    if (Date.now() + pause >= deadline) break;
    if (pause) await new Promise(resolve => setTimeout(resolve, pause));
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const response = await fetch(health, {
        cache: "no-store", redirect: "manual", credentials: "omit",
        signal: AbortSignal.timeout(Math.min(remaining, 1500)),
      });
      await response.body?.cancel();
      if (response.ok) {
        readyUntil = Date.now() + 15_000;
        return true;
      }
      if (response.status < 500 && response.status !== 408) break;
    } catch {
      // The private hostname or listener may not be ready yet.
    }
  }
  return false;
}

export async function proxy(request: NextRequest) {
  if (Date.now() >= readyUntil) {
    pending ??= waitForApi().finally(() => { pending = undefined; });
    if (!await pending) {
      return NextResponse.json({ message: "Layanan belum siap. Coba lagi sebentar." }, {
        status: 503, headers: { "Cache-Control": "private, no-store", "Retry-After": "2" },
      });
    }
  }

  // Next forwards the original request once, including its cookies and body.
  // Both the health probe and rewrite use the same server-configured origin.
  if (request.signal.aborted) return new NextResponse(null, { status: 499 });
  const target = new URL(backend);
  target.pathname = backend.pathname.replace(/\/$/, "") + request.nextUrl.pathname;
  target.search = request.nextUrl.search;
  return NextResponse.rewrite(target);
}
