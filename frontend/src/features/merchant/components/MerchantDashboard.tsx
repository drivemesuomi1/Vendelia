"use client";

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import type { DealInput, DealRecordDTO, MerchantDealCardDTO, SessionUserDTO } from '@vendelia/shared';
import { useI18n } from '@/i18n/I18nProvider';
import { formatDate, formatMoney, loc } from '@/lib/format';
import { useAppData } from '@/lib/meta-context';
import { Breadcrumbs } from '@/components/ui/Breadcrumbs';
import { Icon } from '@/components/ui/Icon';
import { Notice } from '@/components/ui/Notice';
import { fetchPaymentStatus } from '../api';
import { splitPrice } from '@/features/portal-demo/money';
import { toPreviewDeal } from '../preview';
import { DealForm } from './DealForm';
import { DealPreviewFrame } from './DealPreviewFrame';

type Merchant = NonNullable<SessionUserDTO['merchant']>;
type Status = MerchantDealCardDTO['status'];

/** Status chip in the business's own words ("In review" rather than the admin's "Waiting for review"). */
function StatusChip({ status }: { status: Status }) {
  const { t } = useI18n();
  if (status === 'live') return <span className="chip teal"><Icon name="checkc" />{t('admin.dr.live')}</span>;
  if (status === 'pending') return <span className="chip warn"><Icon name="clock" />{t('business.inReview')}</span>;
  if (status === 'draft') return <span className="chip"><Icon name="doc" />{t('business.draft')}</span>;
  return <span className="chip danger"><Icon name="xc" />{t('admin.dr.rejected')}</span>;
}

/**
 * Admin feedback on a deal, with a dismiss button. Dismissal is remembered in this browser for that deal and
 * review (so newer feedback shows again); nothing is deleted on the server.
 */
function FeedbackNote({ dealId, note, reviewedAt, rejected }: { dealId: string; note: string; reviewedAt: string | null; rejected: boolean }) {
  const { t } = useI18n();
  const key = `vd-feedback-dismissed:${dealId}:${reviewedAt ?? ''}`;
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  useEffect(() => {
    try { setDismissed(localStorage.getItem(key) === '1'); } catch { setDismissed(false); }
  }, [key]);
  if (dismissed !== false) return null;
  const dismiss = () => {
    setDismissed(true);
    try { localStorage.setItem(key, '1'); } catch { /* private mode: hidden until the page reloads */ }
  };
  return (
    <p className={`review-note${rejected ? '' : ' ok'}`}>
      <span><b>{t('business.rejectedReason')}:</b> {note}</span>
      <button type="button" className="review-note-x" onClick={dismiss} aria-label={t('business.dismissFeedback')} title={t('business.dismissFeedback')}><Icon name="x" /></button>
    </p>
  );
}

/**
 * Until Visma Pay approves the business's own merchant application, deals can be prepared but not paid for.
 * Says where the application stands; nothing shows once payments are on (or if the status cannot be loaded).
 */
function PaymentsNotice() {
  const { t } = useI18n();
  const [status, setStatus] = useState<Awaited<ReturnType<typeof fetchPaymentStatus>> | null>(null);
  useEffect(() => { fetchPaymentStatus().then(setStatus).catch(() => setStatus(null)); }, []);
  if (!status || status.ready) return null;
  const tone = status.applicationStatus === 'rejected' || status.applicationStatus === 'signature_cancelled' ? 'warn' : 'indigo';
  return (
    <Notice className="mt" tone={tone} icon="info">
      <p><b>{t('business.pay.title')}</b> {t(`business.pay.st.${status.applicationStatus}`)}</p>
      {status.signupUrl && (
        <p><a className="btn btn-primary btn-sm" href={status.signupUrl} target="_blank" rel="noopener noreferrer">{t('business.pay.openForm')}</a></p>
      )}
    </Notice>
  );
}

/** Business home: one card per deal with its review state, the admin's feedback, and edit. */
export function MerchantDashboard({ merchant, deals }: { merchant: Merchant; deals: MerchantDealCardDTO[] }) {
  const { t, locale } = useI18n();
  const { meta } = useAppData();
  const base = `/${locale}/business`;
  const count = (s: Status) => deals.filter(d => d.status === s).length;

  return (
    <div className="adm">
      <header className="adm-head">
        <div><h1>{t('business.hello', { name: merchant.name })}</h1><p className="muted small">{t('business.myDealsSub')}</p></div>
        <Link className="btn btn-primary btn-sm" href={`${base}/deals/new`}><Icon name="plus" />{t('business.createDeal')}</Link>
      </header>
      <PaymentsNotice />

      <section className="adm-kpis">
        {([['business.statAll', deals.length], ['business.inReview', count('pending')], ['admin.dr.live', count('live')], ['admin.dr.rejected', count('rejected')]] as const).map(([label, value]) => (
          <div className="kpi-tile" key={label}><p className="kt-label">{t(label)}</p><p className="kt-value">{value}</p></div>
        ))}
      </section>

      {!deals.length ? (
        <section className="panel empty-state" style={{ marginTop: 20 }}>
          <span className="attn-ic indigo"><Icon name="plus" /></span>
          <h3>{t('business.emptyTitle')}</h3>
          <p className="muted small">{t('business.emptyText')}</p>
          <Link className="btn btn-primary btn-sm" href={`${base}/deals/new`}><Icon name="plus" />{t('business.createDeal')}</Link>
        </section>
      ) : (
        <ul className="deal-cards">
          {deals.map(deal => {
            const payout = deal.fromPriceCents !== null
              ? splitPrice(deal.fromPriceCents, deal.vatBps, merchant.commissionBps ?? meta.commissionBps, meta.commissionVatBps).payoutCents : null;
            const live = deal.status === 'live' && merchant.status === 'active';
            return (
              <li key={deal.id} className={`deal-card is-${deal.status}`}>
                <div className="dc-media">
                  {deal.imageUrl ? <img src={deal.imageUrl} alt="" loading="lazy" /> : <span className="dc-noimg"><Icon name="doc" /></span>}
                  <span className="dc-status"><StatusChip status={deal.status} /></span>
                </div>
                <div className="dc-body">
                  <h3 className="dc-title">{loc(deal.title, locale)}</h3>
                  {deal.fromPriceCents !== null && (
                    <p className="dc-price">
                      <span>{t('business.fromPrice', { price: formatMoney(deal.fromPriceCents, locale) })}</span>
                      {payout !== null && <span className="muted">{t('business.youGet', { amount: formatMoney(payout, locale) })}</span>}
                    </p>
                  )}
                  <p className="dc-meta muted">
                    {deal.optionCount > 1 && <>{t('business.optionCount', { n: deal.optionCount })} · </>}
                    {deal.status === 'live' && deal.reviewedAt
                      ? t('business.liveSince', { date: formatDate(deal.reviewedAt, locale) })
                      : t('business.submittedOn', { date: formatDate(deal.submittedAt ?? deal.createdAt, locale) })}
                  </p>
                  {deal.reviewNote && <FeedbackNote dealId={deal.id} note={deal.reviewNote} reviewedAt={deal.reviewedAt} rejected={deal.status === 'rejected'} />}
                </div>
                <div className="dc-actions">
                  <Link className={`btn btn-sm ${deal.status === 'rejected' ? 'btn-primary' : 'btn-secondary'}`} href={`${base}/deals/${deal.id}/edit`}>
                    {t(deal.status === 'rejected' ? 'business.fixResubmit' : 'business.edit')}
                  </Link>
                  {live && <Link className="btn btn-ghost btn-sm" href={`/${locale}/deals/${deal.slug}`}>{t('business.viewLive')}<Icon name="right" /></Link>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const FORM_ID = 'deal-form';

/**
 * Create page (no `record`) or edit page for one of the business's own deals. "Preview" swaps the form for the
 * real public deal page built from what has been typed; the form stays mounted (only hidden), so nothing is lost,
 * and it can be submitted from the preview too. If the details are not valid, the form is shown again with errors.
 */
export function MerchantDealEditor({ record, merchant }: { record?: DealRecordDTO; merchant: Merchant }) {
  const { t, locale } = useI18n();
  const [previewing, setPreviewing] = useState(false);
  const [draft, setDraft] = useState<DealInput | null>(record?.input ?? null);
  const preview = useMemo(() => (draft ? toPreviewDeal(draft, merchant) : null), [draft, merchant]);
  const show = (on: boolean) => {
    setPreviewing(on);
    window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };

  return (
    <div className="adm editor">
      <Breadcrumbs items={[
        { label: t('business.myDeals'), href: `/${locale}/business` },
        ...(record ? [{ label: loc(record.input.title, locale) }, { label: t('business.editDeal') }] : [{ label: t('business.createDeal') }]),
        ...(previewing ? [{ label: t('business.preview') }] : []),
      ]} />
      <header className="adm-head">
        <div>
          <h1>{t(previewing ? 'business.previewTitle' : record ? 'business.editDeal' : 'business.createDeal')}</h1>
          <p className="muted small">{t(previewing ? 'business.previewSub' : record?.status === 'live' ? 'business.editLiveNote' : record ? 'business.editNote' : 'business.reviewNote')}</p>
        </div>
      </header>
      {record?.reviewNote && !previewing && <FeedbackNote dealId={record.id} note={record.reviewNote} reviewedAt={record.reviewedAt} rejected={record.status === 'rejected'} />}
      <div className="editor-form" hidden={previewing}>
        <DealForm key={record?.id ?? 'new'} formId={FORM_ID} dealId={record?.id} initial={record?.input} onDraft={setDraft} onPreview={() => show(true)} onInvalid={() => show(false)} />
      </div>
      {previewing && (
        <DealPreviewFrame
          deal={preview}
          start={<button type="button" className="btn btn-ghost btn-sm preview-back" onClick={() => show(false)}><Icon name="left" />{t('business.backToEditing')}</button>}
          end={<button type="submit" form={FORM_ID} className="btn btn-primary btn-sm"><Icon name="send" />{t('business.submitReview')}</button>}
        />
      )}
    </div>
  );
}
