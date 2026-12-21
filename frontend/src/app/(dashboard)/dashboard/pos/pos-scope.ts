import { authService } from "@/lib/auth";

export function isCurrentPosScope(scope: string) {
  const active = authService.getCacheScope();
  return active === scope.split(":")[0] || active === scope + ":cashier" || active === scope + ":supervisor";
}
