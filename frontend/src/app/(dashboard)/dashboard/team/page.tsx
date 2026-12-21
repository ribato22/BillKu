"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Copy, RefreshCw } from "lucide-react";
import { authService, type BusinessRole } from "@/lib/auth";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

const inviteRoles = ["staff", "cashier", "supervisor", "admin"] as const;
type InviteRole = typeof inviteRoles[number];
interface Member {
  id: string;
  role: BusinessRole;
  user: { email: string };
  status: "pending" | "active";
}
interface Invitation { url: string; email: string; role: InviteRole; expiresAt: string }

export default function TeamPage() {
  const { role } = useAuth();
  const t = useTranslations("team");
  const locale = useLocale();
  const owner = role === "owner";
  const [inviteRole, setInviteRole] = useState<InviteRole>("staff");
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [invite, setInvite] = useState<Invitation | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback((signal?: AbortSignal) => authService.fetchWithAuth("/team", { signal })
    .then(async res => {
      if (!res.ok) throw new Error();
      const { data } = await res.json();
      if (!signal?.aborted) setMembers(data);
    }).catch(() => {
      if (signal?.aborted) return;
      setMembers(null);
      setError(t("loadError"));
    }).finally(() => { if (!signal?.aborted) setLoading(false); }), [t]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function makeInvite(email: string, inviteRole: InviteRole) {
    if (busy || loading) return;
    setBusy(true);
    setError("");
    setInvite(null);
    setCopied(false);
    try {
      const res = await authService.fetchWithAuth("/team/invite", {
        method: "POST", body: JSON.stringify({ email: email.trim(), role: owner ? inviteRole : "staff" }),
      });
      if (!res.ok) throw new Error();
      const { data } = await res.json();
      const url = new URL(data.invitePath, window.location.origin);
      if (url.origin !== window.location.origin || url.pathname !== "/accept-invite" || !url.hash.startsWith("#token=")) throw new Error();
      setInvite({ url: url.href, email, role: data.role, expiresAt: data.expiresAt });
      await load();
    } catch { setError(t("inviteError")); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    await makeInvite(String(values.get("email")), inviteRole);
  }

  async function update(member: Member, newRole?: InviteRole) {
    if (busy || !owner) return;
    if (!newRole && !window.confirm(t("removeConfirm", { email: member.user.email }))) return;
    setBusy(true);
    setError("");
    try {
      const url = "/team/" + encodeURIComponent(member.id) + (newRole ? "/role" : "");
      const res = await authService.fetchWithAuth(url, newRole
        ? { method: "PATCH", body: JSON.stringify({ role: newRole }) }
        : { method: "DELETE" });
      if (!res.ok) throw new Error();
      if (invite?.email.toLowerCase() === member.user.email.toLowerCase()) setInvite(null);
      await load();
    } catch { setError(t(newRole ? "roleChangeError" : "removeError")); }
    finally { setBusy(false); }
  }

  const selectClass = "h-9 w-full rounded-md border bg-background px-3 text-sm";
  const options = inviteRoles.map(value => <option value={value} key={value}>{t(value)}</option>);
  return <div className="max-w-3xl space-y-6">
    <header className="space-y-1"><h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
      <p className="text-muted-foreground">{t("subtitle")}</p></header>
    <Card>
      <CardHeader><CardTitle>{t("inviteTitle")}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
          <div className="min-w-36 flex-1 space-y-2">
            <Label htmlFor="invite-email">{t("emailLabel")}</Label>
            <Input id="invite-email" name="email" type="email" autoComplete="off" required maxLength={254} />
          </div>
          {owner && <div className="min-w-36 flex-1 space-y-2"><Label htmlFor="invite-role">{t("roleLabel")}</Label>
            <select id="invite-role" name="role" value={inviteRole} disabled={busy} className={selectClass}
              aria-describedby="invite-access" onChange={event => setInviteRole(event.target.value as InviteRole)}>
              {options}
            </select></div>}
          <Button type="submit" disabled={busy || loading}>{t("inviteButton")}</Button>
        </form>
        <p id="invite-access" aria-live="polite" className="text-sm text-muted-foreground">
          {t(`access.${owner ? inviteRole : "staff"}`)}
        </p>
        {invite && <div className="space-y-2 rounded border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="invite-link">{t("inviteLink")}</Label>
            <span className="text-sm font-medium">{t(invite.role)}</span>
          </div>
          <div className="flex flex-wrap gap-2">
            <Input id="invite-link" value={invite.url} readOnly onFocus={e => e.target.select()} className="min-w-32 flex-1" />
            <Button type="button" variant="outline" onClick={async () => {
              try { await navigator.clipboard.writeText(invite.url); setCopied(true); }
              catch { const input = document.getElementById("invite-link") as HTMLInputElement; input.focus(); input.select(); }
            }}><Copy aria-hidden="true" />{copied ? t("copied") : t("copy")}</Button>
          </div>
          <p role="status" className="break-words text-sm text-muted-foreground">{t("shareHint", {
            email: invite.email, date: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(invite.expiresAt)),
          })}</p>
        </div>}
      </CardContent>
    </Card>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">{t("membersCount", { count: members?.length ?? 0 })}</h2>
        <Button variant="ghost" size="icon" aria-label={t("reload")} disabled={loading || busy}
          onClick={() => { setError(""); setLoading(true); void load(); }}><RefreshCw aria-hidden="true" /></Button>
      </div>
      {loading ? <p role="status">{t("loading")}</p> : members && (members.length === 0 ? <p>{t("noMembers")}</p> :
        <ul className="divide-y border-y">{members.map(member => <li key={member.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="min-w-0"><p className="break-all font-medium">{member.user.email}</p>
            <p className="text-sm text-muted-foreground">{t(member.role)} · {t(member.status === "pending" ? "pending" : "active")}</p></div>
          <div className="flex flex-wrap items-center gap-2">
            {member.status === "pending" && member.role !== "owner" && (owner || member.role === "staff") &&
              <Button variant="outline" size="sm" disabled={busy} onClick={() => makeInvite(member.user.email, member.role as InviteRole)}>{t("reissue")}</Button>}
            {owner && member.role !== "owner" && <>
              {member.status === "active" && <select aria-label={t("memberRole", { email: member.user.email })}
                value={member.role} disabled={busy} className={selectClass + " w-auto"} onChange={event => update(member, event.target.value as InviteRole)}>
                {options}</select>}
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => update(member)}>{t(member.status === "pending" ? "revoke" : "remove")}</Button>
            </>}
          </div>
        </li>)}</ul>)}
    </section>
  </div>;
}
