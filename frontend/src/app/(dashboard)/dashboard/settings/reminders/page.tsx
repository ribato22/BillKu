"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { whatsappService, type ReminderSchedule } from "@/lib/services/whatsapp";
import { ReminderRecovery } from "../../reminder-recovery";

function ScheduleForm({ initial, onSave, onRemove }: {
  initial?: ReminderSchedule; onSave: (saved: ReminderSchedule) => void; onRemove: () => void;
}) {
  const t = useTranslations("settings.reminders");
  const tl = useTranslations("deliveryPilot");
  const offset = initial?.triggerDays ?? -3;
  const [when, setWhen] = useState(offset < 0 ? "before" : offset > 0 ? "after" : "due");
  const [days, setDays] = useState(String(Math.abs(offset) || 1));
  const [active, setActive] = useState(initial?.isActive ?? true);
  const [template, setTemplate] = useState(initial?.template ?? String(tl.raw("defaultSchedule")));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const count = Number(days);
  const triggerDays = when === "due" ? 0 : when === "before" ? -count : count;
  const valid = template.trim() && (when === "due" || (Number.isInteger(count) && count >= 1 && count <= 90));
  async function save() {
    if (!valid || busy) return;
    setError(""); setBusy(true);
    try {
      const fields = { triggerDays, template: template.trim(), isActive: active };
      const result = initial ? await whatsappService.updateSchedule(initial.id, fields)
        : await whatsappService.createSchedule(triggerDays, fields.template, active);
      onSave(result);
      toast.success(t("saveSuccess"));
    } catch (err) { setError(err instanceof Error ? err.message : t("saveError")); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!initial) { onRemove(); return; }
    if (!window.confirm(t("deleteConfirm"))) return;
    setError(""); setBusy(true);
    try { await whatsappService.deleteSchedule(initial.id); onRemove(); }
    catch { setError(t("deleteError")); }
    finally { setBusy(false); }
  }
  return <Card>
    <CardHeader className="flex flex-row items-center justify-between gap-4"><CardTitle>
      {initial ? initial.triggerDays === 0 ? t("onDueDate") : t(initial.triggerDays < 0 ? "daysBefore" : "daysAfter", { days: Math.abs(initial.triggerDays) }) : t("newSchedule")}
    </CardTitle><label className="flex items-center gap-2 text-sm">{active ? t("active") : t("inactive")}
      <Switch checked={active} onCheckedChange={setActive} disabled={busy} /></label></CardHeader>
    <CardContent><form className="grid gap-4" onSubmit={e => { e.preventDefault(); void save(); }}>
      <div className="flex flex-wrap items-end gap-4">
        <label className="grid gap-1 text-sm">{t("trigger")}<select className="h-10 rounded-md border bg-background px-2" value={when} onChange={e => setWhen(e.target.value)}>
          <option value="before">{t("beforeDue")}</option><option value="due">{t("onDue")}</option><option value="after">{t("afterDue")}</option>
        </select></label>
        {when !== "due" && <label className="grid gap-1 text-sm">{t("days")}<Input className="w-24" type="number" min="1" max="90" required value={days} onChange={e => setDays(e.target.value)} /></label>}
      </div>
      <label className="grid gap-1 text-sm">{t("messageTemplate")}<Textarea value={template} required maxLength={4000} onChange={e => setTemplate(e.target.value)} rows={3} /></label>
      <p className="text-sm text-muted-foreground">{tl.raw("variables")}</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2"><Button type="submit" disabled={busy || !valid}>{t("save")}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={remove}>{initial ? t("deleteSchedule") : t("cancel")}</Button></div>
    </form></CardContent>
  </Card>;
}

export default function RemindersSettingsPage() {
  const t = useTranslations("settings.reminders");
  const tl = useTranslations("deliveryPilot");
  const [schedules, setSchedules] = useState<ReminderSchedule[]>([]);
  const [pending, setPending] = useState(true);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void whatsappService.listSchedules()
      .then(rows => { if (active) setSchedules(rows); })
      .catch(() => { if (active) setFailed(true); })
      .finally(() => { if (active) setPending(false); });
    return () => { active = false; };
  }, [revision]);
  function load() {
    setPending(true); setFailed(false); setRevision(value => value + 1);
  }
  return <section className="space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3"><div>
      <h1 className="text-2xl font-bold">{t("title")}</h1><p className="text-muted-foreground">{tl("scheduleInfo")} <Link className="underline" href="/dashboard/settings/whatsapp">WhatsApp</Link></p>
    </div><Button onClick={() => setCreating(true)} disabled={creating || pending || failed}>{t("addSchedule")}</Button></header>
    {!pending && <ReminderRecovery settings key={schedules.map(s => s.id + "/" + s.triggerDays + "/" + s.isActive).join(",")} />}
    {pending ? <p role="status">{tl("loading")}</p> : failed ? <p role="alert">{tl("loadError")} <Button variant="outline" onClick={load}>{tl("retry")}</Button></p>
      : !schedules.length && !creating && <p className="text-muted-foreground">{t("noSchedules")}</p>}
    {schedules.map(schedule => <ScheduleForm key={schedule.id} initial={schedule}
      onSave={saved => setSchedules(rows => rows.map(row => row.id === saved.id ? saved : row))}
      onRemove={() => setSchedules(rows => rows.filter(row => row.id !== schedule.id))} />)}
    {creating && <ScheduleForm onRemove={() => setCreating(false)} onSave={saved => { setSchedules(rows => [...rows, saved]); setCreating(false); }} />}
  </section>;
}
