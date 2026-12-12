"use client";

import { useState, type FormEvent } from "react";
import { VISMA_APPLICATION_STATUSES, type AdminMerchantDTO, type VismaApplicationStatus } from "@vendelia/shared";
import { Field, TextInput } from "@/components/ui/Field";
import { Icon } from "@/components/ui/Icon";
import { Notice } from "@/components/ui/Notice";
import { useToast } from "@/components/ui/Toast";
import { useI18n } from "@/i18n/I18nProvider";
import { ApiError } from "@/lib/api-client";
import { formatDate } from "@/lib/format";
import { refreshBoarding, remindBoarding, setMerchantPayments, startBoarding } from "../api";

/**
 * The business's Visma Pay merchant application, as Visma Pay reports it (Boarding API or Partner Portal).
 * Customers can pay for its deals only once the status is "completed" and the sub-merchant ID is filled in.
 */
export function MerchantPaymentsPanel({ merchant, onSaved }: { merchant: AdminMerchantDTO; onSaved: (m: AdminMerchantDTO) => void }) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const p = merchant.payments;
  const [form, setForm] = useState({
    applicationStatus: p.applicationStatus,
    subMerchantId: p.subMerchantId?.toString() ?? "",
    commissionLevel: p.commissionLevel ?? "",
    applicationId: p.applicationId ?? "",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const err = (k: string) => (errors[k] ? t(`errors.${errors[k]}`) : undefined);

  const [busy, setBusy] = useState<string | null>(null);
  /** Boarding API actions; a failure names the reason (not configured, already started, Visma Pay refused). */
  async function act(name: string, run: () => Promise<AdminMerchantDTO | null>, done: string) {
    setBusy(name);
    try {
      const saved = await run();
      if (saved) onSaved(saved);
      toast(t(done));
    } catch (error) {
      toast(t(`errors.${error instanceof ApiError ? error.code : "network"}`));
    } finally {
      setBusy(null);
    }
  }
  // Only for a business with no live application: a second one would duplicate it at Visma Pay.
  const canStart = !p.ready && ["not_started", "signature_cancelled", "rejected"].includes(p.applicationStatus);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const sub = form.subMerchantId.trim();
    if (sub && !/^\d{1,10}$/.test(sub)) return setErrors({ subMerchantId: "invalidNumber" });
    setErrors({});
    setSaving(true);
    try {
      const { merchant: saved } = await setMerchantPayments(merchant.id, {
        applicationStatus: form.applicationStatus, subMerchantId: sub ? Number(sub) : null,
        commissionLevel: form.commissionLevel.trim() || null, applicationId: form.applicationId.trim() || null,
      });
      onSaved(saved);
      toast(t("admin.saved"));
    } catch (error) {
      if (error instanceof ApiError && Object.keys(error.fields).length) setErrors(error.fields);
      else toast(t("errors.network"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-h">
        <div>
          <h2>{t("admin.pay.title")}</h2>
          <p className="muted small">{t("admin.pay.hint")}</p>
        </div>
        {p.ready
          ? <span className="chip teal"><Icon name="checkc" />{t("admin.pay.ready")}</span>
          : <span className="chip warn"><Icon name="clock" />{t("admin.pay.notReady")}</span>}
      </div>
      <div className="stack" style={{ padding: "0 var(--s2) var(--s2)" }}>
        <p className="small">{t("admin.pay.boardingHint")}</p>
        {p.signupUrl && (
          <p className="small">
            {t("admin.pay.formLink")}{" "}
            <a className="row-link" href={p.signupUrl} target="_blank" rel="noopener noreferrer">{p.signupUrl.replace(/^https:\/\//, "")}</a>{" "}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigator.clipboard?.writeText(p.signupUrl!).then(() => toast(t("admin.pay.copied")))}>
              <Icon name="doc" />{t("admin.pay.copy")}
            </button>
          </p>
        )}
        <div className="row wrap-row" style={{ gap: 8 }}>
          {canStart && (
            <button type="button" className="btn btn-primary btn-sm" disabled={!!busy}
              onClick={() => act("start", async () => (await startBoarding(merchant.id, locale)).merchant, "admin.pay.started")}>
              {t("admin.pay.start")}
            </button>
          )}
          {p.applicationId && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy}
              onClick={() => act("refresh", async () => (await refreshBoarding(merchant.id)).merchant, "admin.pay.refreshed")}>
              {t("admin.pay.refresh")}
            </button>
          )}
          {p.applicationStatus === "awaiting_signature" && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy}
              onClick={() => act("remind", async () => { await remindBoarding(merchant.id); return null; }, "admin.pay.reminded")}>
              {t("admin.pay.remind")}
            </button>
          )}
        </div>
      </div>
      <details style={{ padding: "0 var(--s2) var(--s2)" }}>
        <summary className="small">{t("admin.pay.manual")}</summary>
      <form className="stack" onSubmit={submit} style={{ paddingTop: "var(--s1)" }} noValidate>
        <p className="hint">{t("admin.pay.manualHint")}</p>
        <Field id="pay-status" label={t("admin.pay.status")}>
          <select id="pay-status" className="select" value={form.applicationStatus}
            onChange={(e) => set("applicationStatus", e.target.value as VismaApplicationStatus)}>
            {VISMA_APPLICATION_STATUSES.map((s) => <option key={s} value={s}>{t(`admin.pay.st.${s}`)}</option>)}
          </select>
        </Field>
        <Field id="pay-sub" label={t("admin.pay.subMerchantId")} hint={t("admin.pay.subMerchantHint")} error={err("subMerchantId")}>
          <TextInput id="pay-sub" inputMode="numeric" value={form.subMerchantId} onChange={(e) => set("subMerchantId", e.target.value)} error={err("subMerchantId")} hint />
        </Field>
        <Field id="pay-cp" label={t("admin.pay.commissionLevel")} hint={t("admin.pay.commissionHint")}>
          <TextInput id="pay-cp" value={form.commissionLevel} onChange={(e) => set("commissionLevel", e.target.value)} hint />
        </Field>
        <Field id="pay-app" label={t("admin.pay.applicationId")}>
          <TextInput id="pay-app" value={form.applicationId} onChange={(e) => set("applicationId", e.target.value)} />
        </Field>
        {p.statusUpdatedAt && <p className="hint">{t("admin.pay.updated", { date: formatDate(p.statusUpdatedAt, locale) })}</p>}
        {merchant.status !== "active" && <Notice tone="warn" icon="info"><p>{t("admin.pay.inactive")}</p></Notice>}
        <button className="btn btn-primary" type="submit" disabled={saving} style={{ alignSelf: "flex-start" }}>{t("admin.save")}</button>
      </form>
      </details>
    </section>
  );
}
