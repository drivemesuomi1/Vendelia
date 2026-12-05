'use client';

import { Fragment, useEffect, useState } from 'react';
import Link from 'next/link';
import type { MerchantPayoutPreviewDTO } from '@vendelia/shared';
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';
import { useI18n } from '@/i18n/I18nProvider';
import { api, ApiError } from '@/lib/api-client';
import { formatMoney, formatPct, itemTitle } from '@/lib/format';
import { dateTime } from '@/features/admin/format';
import { Icon } from '@/components/ui/Icon';
import { Notice } from '@/components/ui/Notice';
import { examplePayoutPreview, payoutPreviewTotals } from '../payout-preview';

type DatePeriod = 'all' | 'this-month' | 'last-month' | 'custom';

function helsinkiDate(value: string | Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Helsinki', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(value instanceof Date ? value : new Date(value));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function monthBounds(offset: number): { from: string; to: string } {
  const [year, month] = helsinkiDate(new Date()).split('-').map(Number);
  const first = new Date(Date.UTC(year!, month! - 1 + offset, 1));
  const targetYear = first.getUTCFullYear(), targetMonth = first.getUTCMonth();
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const pad = (value: number) => String(value).padStart(2, '0');
  return { from: `${targetYear}-${pad(targetMonth + 1)}-01`, to: `${targetYear}-${pad(targetMonth + 1)}-${pad(lastDay)}` };
}

function csvCell(value: unknown): string {
  let text = value == null ? '' : String(value);
  if (/^[\s]*[=+@\-\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function downloadPayoutCsv(filename: string, headers: string[], rows: unknown[][]) {
  const csv = [headers, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${filename}-${new Date().toISOString().slice(0, 10)}.csv`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function wrapText(value: string, font: PDFFont, size: number, width: number): string[] {
  const supported = new Set(font.getCharacterSet());
  const safe = [...value].map(char => supported.has(char.codePointAt(0)!) ? char : '?').join('');
  const words = safe.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= width || !line) line = next;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

async function downloadPayoutPdf(filename: string, title: string, note: string, headers: string[], rows: unknown[][], summaryTitle: string, summary: [string, string][]) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setAuthor('Vendelia');
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const width = 842, height = 595, margin = 30, tableWidth = width - margin * 2;
  const weights = headers.map((header, i) => Math.max(8, Math.min(24, Math.max(header.length, ...rows.slice(0, 40).map(row => String(row[i] ?? '').length)))));
  const totalWeight = weights.reduce((sum, item) => sum + item, 0);
  const colWidths = weights.map(item => tableWidth * item / totalWeight);
  const fontSize = headers.length > 10 ? 5.3 : headers.length > 9 ? 5.8 : 6.5;
  const lineHeight = fontSize + 2;
  let page: PDFPage;
  let y = 0;
  let pageNo = 0;
  const drawHeader = () => {
    page = pdf.addPage([width, height]);
    pageNo += 1;
    page.drawRectangle({ x: 0, y: height - 7, width, height: 7, color: rgb(.25, .2, .72) });
    page.drawText('VENDELIA  /  BUSINESS REPORT', { x: margin, y: height - 36, size: 8, font: bold, color: rgb(.38, .37, .48) });
    page.drawText(title, { x: margin, y: height - 61, size: 17, font: bold, color: rgb(.11, .12, .18) });
    page.drawText(note, { x: margin, y: height - 79, size: 7, font: regular, color: rgb(.4, .41, .47), maxWidth: tableWidth });
    y = height - 94;
    const bottom = y - 24;
    page.drawRectangle({ x: margin, y: bottom, width: tableWidth, height: 24, color: rgb(.95, .95, .97) });
    let x = margin;
    headers.forEach((header, i) => {
      page.drawText(header.toUpperCase(), { x: x + 3, y: bottom + 8, size: 5.5, font: bold, color: rgb(.36, .37, .43), maxWidth: colWidths[i]! - 6 });
      x += colWidths[i]!;
    });
    y = bottom;
  };
  drawHeader();
  for (const row of rows) {
    const wrapped = row.map((value, i) => wrapText(String(value ?? ''), regular, fontSize, colWidths[i]! - 6));
    const rowHeight = Math.max(22, Math.max(...wrapped.map(lines => lines.length)) * lineHeight + 8);
    if (y - rowHeight < 35) drawHeader();
    const bottom = y - rowHeight;
    page!.drawRectangle({ x: margin, y: bottom, width: tableWidth, height: rowHeight, color: rgb(1, 1, 1), borderColor: rgb(.88, .88, .9), borderWidth: .4 });
    let x = margin;
    wrapped.forEach((lines, i) => {
      lines.forEach((line, index) => page!.drawText(line, { x: x + 3, y: y - 7 - fontSize - index * lineHeight, size: fontSize, font: regular, color: rgb(.16, .17, .22), maxWidth: colWidths[i]! - 6 }));
      x += colWidths[i]!;
    });
    y = bottom;
  }
  page = pdf.addPage([width, height]);
  pageNo += 1;
  page.drawRectangle({ x: 0, y: height - 7, width, height: 7, color: rgb(.25, .2, .72) });
  page.drawText('VENDELIA  /  BUSINESS REPORT', { x: margin, y: height - 36, size: 8, font: bold, color: rgb(.38, .37, .48) });
  page.drawText(summaryTitle, { x: margin, y: height - 64, size: 18, font: bold, color: rgb(.11, .12, .18) });
  page.drawText(note, { x: margin, y: height - 82, size: 7, font: regular, color: rgb(.4, .41, .47), maxWidth: tableWidth });
  let summaryY = height - 112;
  for (const [label, value] of summary) {
    page.drawRectangle({ x: margin, y: summaryY - 28, width: tableWidth, height: 28, color: rgb(.97, .97, .98), borderColor: rgb(.88, .88, .9), borderWidth: .4 });
    page.drawText(label, { x: margin + 10, y: summaryY - 18, size: 9, font: regular, color: rgb(.3, .31, .38) });
    page.drawText(value, { x: width - margin - 190, y: summaryY - 18, size: 9, font: bold, color: rgb(.11, .12, .18), maxWidth: 180 });
    summaryY -= 34;
  }
  pdf.getPages().forEach((item, index) => item.drawText(`Page ${index + 1} of ${pageNo}`, { x: width - margin - 68, y: 17, size: 7, font: regular, color: rgb(.48, .49, .54) }));
  const bytes = await pdf.save();
  const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes).buffer as ArrayBuffer], { type: 'application/pdf' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${filename}-${new Date().toISOString().slice(0, 10)}.pdf`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function MerchantPayouts() {
  const { t, locale } = useI18n();
  const tr = (key: string) => t(`business.payoutPreview.${key}`);
  const [data, setData] = useState<MerchantPayoutPreviewDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [example, setExample] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [period, setPeriod] = useState<DatePeriod>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true); setError(null);
    api<MerchantPayoutPreviewDTO>('/api/merchant/payouts')
      .then(value => { if (active) setData(value); })
      .catch(e => { if (active) setError(e instanceof ApiError ? e.code : 'network'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [version]);
  const current = example ? examplePayoutPreview(data?.commissionBps, data?.commissionVatBps) : data;
  const allRows = current?.rows ?? [];
  const invalidRange = Boolean(dateFrom && dateTo && dateFrom > dateTo);
  const inDateRange = (date: string) => (!dateFrom || helsinkiDate(date) >= dateFrom) && (!dateTo || helsinkiDate(date) <= dateTo);
  const rows = period === 'all' ? allRows : allRows.filter(row => inDateRange(row.redeemedAt));
  const totals = payoutPreviewTotals(rows);
  const query = search.trim().toLocaleLowerCase(locale);
  const visible = rows.filter(row => `${row.code} ${row.orderNumber} ${itemTitle(row.title, null, row.optionLabel, locale)}`.toLocaleLowerCase(locale).includes(query));
  const choosePeriod = (next: DatePeriod) => {
    setPeriod(next);
    if (next === 'all') { setDateFrom(''); setDateTo(''); }
    if (next === 'this-month' || next === 'last-month') {
      const bounds = monthBounds(next === 'this-month' ? 0 : -1);
      setDateFrom(bounds.from); setDateTo(bounds.to);
    }
  };
  const updateDate = (which: 'from' | 'to', value: string) => {
    setPeriod('custom');
    if (which === 'from') setDateFrom(value); else setDateTo(value);
  };
  const rangeLabel = period === 'all' ? tr('allTime') : `${dateFrom || '…'} – ${dateTo || '…'}`;
  const money = (cents: number) => formatMoney(cents, locale);
  const ready = example || (!loading && !!data && !error);
  const metrics: [string, string, string][] = [
    ['gross', money(totals.grossCents), 'grossHint'],
    ['fees', money(totals.feeCents), 'feesHint'],
    ['redeemed', String(totals.count), 'redeemedHint'],
  ];
  const reportFilename = 'vendelia-business-payout-preview';
  const reportHeaders = [tr('reportType'), tr('reportVoucher'), tr('reportDeal'), tr('reportOrder'), tr('reportIssued'), tr('reportRedeemed'), tr('reportGrossCents'), tr('reportSaleVatCents'), tr('reportNetCents'), tr('reportCommissionCents'), tr('reportCommissionVatCents'), tr('reportEarningsCents'), tr('reportTest'), tr('reportCount')];
  const reportRows = rows.map(row => [tr('reportVoucherRecord'), row.code, itemTitle(row.title, null, row.optionLabel, locale), row.orderNumber, row.issuedAt, row.redeemedAt, row.grossCents, row.saleVatCents, row.netCents, row.commissionCents, row.commissionVatCents, row.payoutCents, row.test ? tr('test') : '', '']);
  const sum = (pick: (row: (typeof rows)[number]) => number) => rows.reduce((total, row) => total + pick(row), 0);
  reportRows.push([tr('reportTotalsRecord'), '', '', '', '', '', sum(row => row.grossCents), sum(row => row.saleVatCents), sum(row => row.netCents), sum(row => row.commissionCents), sum(row => row.commissionVatCents), sum(row => row.payoutCents), '', rows.length]);
  const pdfMoney = (cents: number) => `EUR ${(cents / 100).toFixed(2)}`;
  const reportPdfRows = rows.map(row => [row.code, itemTitle(row.title, null, row.optionLabel, locale), row.orderNumber, dateTime(row.issuedAt, locale), dateTime(row.redeemedAt, locale), pdfMoney(row.grossCents), pdfMoney(row.saleVatCents), pdfMoney(row.netCents), pdfMoney(row.commissionCents), pdfMoney(row.commissionVatCents), pdfMoney(row.payoutCents), row.test ? tr('test') : '']);
  const reportNote = `${tr('reportGenerated')} ${new Date().toLocaleString(locale, { timeZone: 'Europe/Helsinki' })} · ${tr('reportPeriod')}: ${rangeLabel} · ${t('business.payoutPreview.reportRows', { count: rows.length })}${current?.hasMore ? ` · ${tr('reportLatestOnly')}` : ''}${rows.some(row => row.test) ? ` · ${tr('reportIncludesTest')}` : ''}`;
  const reportSummary: [string, string][] = [[tr('reportCount'), String(rows.length)], [tr('gross'), money(totals.grossCents)], [tr('saleVat'), money(sum(row => row.saleVatCents))], [tr('netSale'), money(sum(row => row.netCents))], [tr('commission'), money(sum(row => row.commissionCents))], [tr('commissionVat'), money(sum(row => row.commissionVatCents))], [tr('earnings'), money(totals.payoutCents)]];
  const reportDownloadName = `${reportFilename}-${period === 'all' ? 'all-time' : `${dateFrom || 'start'}-to-${dateTo || 'end'}`}`;
  return (
    <div className="adm payout-page">
      <header className="adm-head">
        <div><p className="payout-eyebrow">{tr('eyebrow')}</p><h1>{tr('title')}</h1><p className="muted small">{tr('subtitle')}</p></div>
        <div className="row wrap-row" style={{ gap: 8 }}>
          <button className="btn btn-ghost btn-sm" onClick={() => { setExample(!example); setExpanded(null); setSearch(''); }}>{tr(example ? 'showOwn' : 'showExample')}</button>
          <button className="btn btn-secondary btn-sm" disabled={loading || example} onClick={() => setVersion(v => v + 1)}><Icon name="clock" />{tr('refresh')}</button>
        </div>
      </header>
      <Notice tone={example ? 'warn' : 'indigo'} icon="info">{tr(example ? 'exampleNotice' : 'previewNotice')}</Notice>
      {error && !example && <Notice tone="danger" icon="xc">{t(`errors.${error}`)} <button className="btn btn-ghost btn-sm" onClick={() => setVersion(v => v + 1)}>{tr('retry')}</button></Notice>}
      {loading && !example ? <div className="panel payout-loading" role="status">{tr('loading')}</div> : ready && <>
        <section className="payout-overview" aria-label={tr('summary')}>
          <div className="payout-projection">
            <div className="row between"><span className="payout-symbol"><Icon name="bank" /></span><span className="chip">{tr('preview')}</span></div>
            <p>{tr('projected')}</p><strong className="payout-amount">{money(totals.payoutCents)}</strong>
            <p className="payout-projection-note">{tr('projectionNote')}</p>
            <div className="payout-schedule"><Icon name="clock" /><span>{tr('schedule')}</span></div>
          </div>
          <div className="payout-metrics">
            {metrics.map(([label, value, hint]) => <div className="panel payout-metric" key={label}><span className="muted small">{tr(label)}</span><strong>{value}</strong><span className="muted small">{tr(hint)}</span></div>)}
          </div>
        </section>
        {rows.some(r => r.test) && <p className="payout-test-note"><Icon name="info" />{t('business.payoutPreview.testIncluded', { amount: money(totals.testPayoutCents) })}</p>}
        {current?.hasMore && <Notice tone="warn">{tr('limited')}</Notice>}
        <section className="payout-date-filter" aria-label={tr('reportPeriod')}>
          <label>{tr('reportPeriod')}<select value={period} onChange={event => choosePeriod(event.target.value as DatePeriod)}>
            <option value="all">{tr('allTime')}</option><option value="this-month">{tr('thisMonth')}</option><option value="last-month">{tr('lastMonth')}</option><option value="custom">{tr('customRange')}</option>
          </select></label>
          <label>{tr('fromDate')}<input type="date" value={dateFrom} onChange={event => updateDate('from', event.target.value)} /></label>
          <label>{tr('toDate')}<input type="date" value={dateTo} onChange={event => updateDate('to', event.target.value)} /></label>
          {invalidRange && <span className="payout-date-error" role="alert">{tr('invalidDateRange')}</span>}
        </section>
        <section className="panel payout-report-card">
          <div><h2>{tr('downloadReport')}</h2><p className="muted small">{tr('downloadReportHint')}</p></div>
          <div className="row wrap-row payout-report-buttons">
            <button className="btn btn-primary" type="button" disabled={example || !rows.length || invalidRange} onClick={() => downloadPayoutCsv(reportDownloadName, reportHeaders, reportRows)}><Icon name="download" />{tr('downloadCsv')}</button>
            <button className="btn btn-primary" type="button" disabled={example || !rows.length || invalidRange} onClick={() => void downloadPayoutPdf(reportDownloadName, tr('reportTitle'), reportNote, [tr('reportVoucher'), tr('reportDeal'), tr('reportOrder'), tr('issuedAt'), tr('redeemedAt'), tr('gross'), tr('saleVat'), tr('netSale'), tr('commission'), tr('commissionVat'), tr('earnings'), tr('test')], reportPdfRows, tr('reportTotals'), reportSummary)}><Icon name="download" />{tr('downloadPdf')}</button>
          </div>
        </section>
        <section className="panel">
          <div className="panel-h payout-table-header"><div><h2>{tr('activity')}</h2><p className="muted small">{tr('activityHint')}</p></div><label className="payout-search"><Icon name="search" /><input aria-label={tr('search')} placeholder={tr('search')} value={search} onChange={e => setSearch(e.target.value)} /></label></div>
          {!rows.length ? <div className="empty-state"><span className="attn-ic indigo"><Icon name="ticket" /></span><h3>{tr('emptyTitle')}</h3><p className="muted">{tr('emptyText')}</p><Link className="btn btn-primary" href={`/${locale}/business/redeem`}><Icon name="scan" />{t('business.redeem')}</Link></div>
          : !visible.length ? <p className="payout-loading">{tr('noResults')}</p> : <div className="table-wrap"><table className="payout-table"><thead><tr><th>{tr('voucher')}</th><th>{tr('redeemedAt')}</th><th className="num">{tr('gross')}</th><th className="num">{tr('fees')}</th><th className="num">{tr('earnings')}</th><th><span className="sr-only">{tr('details')}</span></th></tr></thead><tbody>{visible.map(row => {
            const open = expanded === row.code;
            const facts: [string, string][] = [[tr('order'), row.orderNumber], [tr('issuedAt'), dateTime(row.issuedAt, locale)], [tr('saleVat'), `${money(row.saleVatCents)} (${formatPct(row.vatBps, locale)})`], [tr('netSale'), money(row.netCents)], [tr('commission'), `${money(row.commissionCents)} (${formatPct(current!.commissionBps, locale)})`], [tr('commissionVat'), `${money(row.commissionVatCents)} (${formatPct(current!.commissionVatBps, locale)})`]];
            return <Fragment key={row.code}><tr><td><button className="payout-code" aria-expanded={open} aria-controls={`detail-${row.code}`} onClick={() => setExpanded(open ? null : row.code)}>{row.code}</button><span className="payout-deal">{itemTitle(row.title, null, row.optionLabel, locale)}</span>{row.test && <span className="chip warn">{tr('test')}</span>}</td><td className="small">{dateTime(row.redeemedAt, locale)}</td><td className="num">{money(row.grossCents)}</td><td className="num muted">−{money(row.feeCents)}</td><td className="num"><strong>{money(row.payoutCents)}</strong><span className="payout-estimate">{tr('estimate')}</span></td><td><button className="btn btn-ghost btn-sm" aria-expanded={open} aria-controls={`detail-${row.code}`} onClick={() => setExpanded(open ? null : row.code)}>{tr(open ? 'close' : 'details')}</button></td></tr>{open && <tr id={`detail-${row.code}`} className="payout-expanded"><td colSpan={6}><div className="payout-breakdown"><div><h3>{tr('breakdown')}</h3><p className="muted small">{tr('calculation')}</p>{row.dealSlug && <Link className="row-link" href={`/${locale}/deals/${row.dealSlug}`}>{tr('viewDeal')} →</Link>}</div><dl className="facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}<div className="payout-detail-total"><dt>{tr('earnings')}</dt><dd>{money(row.payoutCents)}</dd></div></dl></div></td></tr>}</Fragment>;
          })}</tbody></table></div>}
        </section>
        <footer className="payout-footer"><Icon name="help" /><p>{tr('footer')}</p></footer>
      </>}
    </div>
  );
}
