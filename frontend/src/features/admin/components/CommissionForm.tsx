"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import type { AdminCommissionDTO } from "@vendelia/shared";
import { Icon } from "@/components/ui/Icon";
import { Notice } from "@/components/ui/Notice";
import { useToast } from "@/components/ui/Toast";
import { useI18n } from "@/i18n/I18nProvider";
import { ApiError } from "@/lib/api-client";
import { formatPct } from "@/lib/format";
import { setMerchantCommission } from "../api";

/**
 * Commission per business. Sales keep the rate they were made at. With Visma Pay on, every rate needs a Visma Pay
 * level for each VAT rate the business sells at; without one, checkout refuses the sale instead of charging wrongly.
 */
export function CommissionForm({ initial }: { initial: AdminCommissionDTO }) {
  const { t, locale } = useI18n();
  const [data, setData] = useState(initial);
  return (
    <div className="stack">
      <Notice tone="indigo" icon="info"><p>{t("admin.comm.intro", { rate: formatPct(data.defaultBps, locale) })} {t("admin.snapshotNote")}</p></Notice>
      <section className="panel">
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t("admin.comm.business")}</th><th>{t("admin.comm.rate")}</th><th>{t("admin.comm.levels")}</th></tr></thead>
            <tbody>
              {data.businesses.map((b) => (
                <tr key={b.id}>
                  <td><Link className="row-link" href={`/${locale}/admin/businesses/${b.id}`}><b>{b.name}</b></Link></td>
                  <td><RateCell key={String(b.commissionBps)} business={b} defaultBps={data.defaultBps} onSaved={setData} /></td>
                  <td>
                    {!b.levels.length ? <span className="muted small">{t("admin.comm.noDeals")}</span> : b.levels.map((l) => (
                      <p className="small" key={l.vatBps}>
                        {t("admin.comm.level", { vat: formatPct(l.vatBps, locale), gross: formatPct(l.grossBps, locale) })}{" "}
                        {data.vismaEnabled && (l.configured
                          ? <span className="chip teal"><Icon name="checkc" />{t("admin.comm.ok")}</span>
                          : <span className="chip warn"><Icon name="info" />{t("admin.comm.missing")}</span>)}
                      </p>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <p className="hint">{t("admin.comm.levelsHint")}</p>
    </div>
  );
}

function RateCell({ business: b, defaultBps, onSaved }: { business: AdminCommissionDTO["businesses"][number]; defaultBps: number; onSaved: (d: AdminCommissionDTO) => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const [value, setValue] = useState(b.commissionBps === null ? "" : String(b.commissionBps / 100));
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const text = value.trim().replace(",", ".");
    const bps = text === "" ? null : /^\d{1,2}(\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : NaN;
    if (bps !== null && !(bps <= 5000)) return setError(true);
    setError(false);
    setSaving(true);
    try {
      onSaved(await setMerchantCommission(b.id, bps));
      toast(t("admin.saved"));
    } catch (e2) {
      toast(t(`errors.${e2 instanceof ApiError ? e2.code : "network"}`));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <div className="row" style={{ gap: 8 }}>
        <input className="input" style={{ width: 90 }} inputMode="decimal" value={value} placeholder={String(defaultBps / 100)}
          aria-label={t("admin.comm.rateFor", { name: b.name })} aria-invalid={error || undefined} onChange={(e) => setValue(e.target.value)} />
        <span>%</span>
        <button className="btn btn-secondary btn-sm" type="submit" disabled={saving}>{t("admin.save")}</button>
      </div>
      {error && <span className="err-msg" role="alert">{t("admin.commissionRange")}</span>}
    </form>
  );
}
