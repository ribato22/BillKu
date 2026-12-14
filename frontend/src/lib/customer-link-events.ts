import { authService } from "./auth";

// Ask other open views to re-read their document. Never broadcast a customer URL.
function openChannel() {
  const scope = authService.getCacheScope();
  if (!scope || typeof BroadcastChannel === "undefined") return;
  return new BroadcastChannel("billku-customer-links:" + scope);
}

export function notifyCustomerLinksChange() {
  const channel = openChannel();
  channel?.postMessage("refresh");
  channel?.close();
}

export function onCustomerLinksChange(refresh: () => void) {
  const channel = openChannel();
  if (channel) {
    channel.onmessage = refresh;
    return () => channel.close();
  }
  window.addEventListener("focus", refresh);
  return () => window.removeEventListener("focus", refresh);
}
