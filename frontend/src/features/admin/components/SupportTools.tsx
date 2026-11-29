"use client";

import type { AdminOrderDTO, AdminRefundRequestDTO, AdminVoucherDTO } from "@vendelia/shared";
import { useState } from "react";
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";
import { Icon } from "@/components/ui/Icon";
import { formatDate, loc } from "@/lib/format";
import { useI18n } from "@/i18n/I18nProvider";
import { Notice } from "@/components/ui/Notice";

type Props = {
  orders: AdminOrderDTO[];
  refunds: AdminVoucherDTO[];
  requests: AdminRefundRequestDTO[];
  failed: { orders: boolean; refunds: boolean; requests: boolean };
};

function csvCell(value: unknown): string {
  let text = value == null ? "" : String(value);
  // Prevent spreadsheet formula execution when a downloaded cell starts with a formula marker.
  if (/^[\s]*[=+@\-\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function downloadCsv(filename: string, headers: string[], rows: unknown[][]) {
  const csv = [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${filename}-${new Date().toISOString().slice(0, 10)}.csv`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function wrapPdfText(value: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const supported = new Set(font.getCharacterSet());
  const safe = [...value].map((char) => supported.has(char.codePointAt(0)!) ? char : "?").join("");
  const words = safe.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= maxWidth || !line) {
      line = next;
      if (font.widthOfTextAtSize(line, size) > maxWidth) {
        let part = "";
        for (const char of line) {
          if (font.widthOfTextAtSize(part + char, size) > maxWidth && part) { lines.push(part); part = char; }
          else part += char;
        }
        line = part;
      }
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

async function downloadPdf(filename: string, title: string, headers: string[], rows: unknown[][]) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setAuthor("Vendelia");
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pageWidth = 842;
  const pageHeight = 595;
  const margin = 34;
  const tableWidth = pageWidth - margin * 2;
  const weights = headers.map((header, i) => Math.max(9, Math.min(28,
    Math.max(header.length, ...rows.slice(0, 60).map((row) => String(row[i] ?? "").length))
  )));
  const weightTotal = weights.reduce((sum, n) => sum + n, 0);
  const widths = weights.map((weight) => tableWidth * weight / weightTotal);
  const fontSize = headers.length > 8 ? 6.5 : 7.5;
  const lineHeight = fontSize + 2.5;
  const headerHeight = 26;
  const tableX = margin;
  let pageNumber = 0;
  let page: PDFPage | undefined;
  let y = 0;

  const startPage = () => {
    page = pdf.addPage([pageWidth, pageHeight]);
    pageNumber += 1;
    page!.drawRectangle({ x: 0, y: pageHeight - 8, width: pageWidth, height: 8, color: rgb(0.25, 0.20, 0.72) });
    page!.drawText("VENDELIA  /  ADMIN REPORT", { x: margin, y: pageHeight - 40, size: 8, font: bold, color: rgb(0.38, 0.37, 0.48) });
    page!.drawText(title, { x: margin, y: pageHeight - 67, size: 19, font: bold, color: rgb(0.11, 0.12, 0.18) });
    page!.drawText(`Generated ${new Date().toLocaleString("en-GB", { timeZone: "Europe/Helsinki" })}`, {
      x: margin, y: pageHeight - 84, size: 8, font: regular, color: rgb(0.40, 0.41, 0.47),
    });
    y = pageHeight - 106;
    drawTableHeader();
  };
  const drawTableHeader = () => {
    const bottom = y - headerHeight;
    page!.drawRectangle({ x: tableX, y: bottom, width: tableWidth, height: headerHeight, color: rgb(0.95, 0.95, 0.97) });
    let x = tableX;
    headers.forEach((header, i) => {
      page!.drawText(header.replaceAll("_", " ").toUpperCase(), { x: x + 5, y: bottom + 9, size: 6.2, font: bold, color: rgb(0.36, 0.37, 0.43), maxWidth: widths[i]! - 10 });
      x += widths[i]!;
    });
    y = bottom;
  };

  startPage();
  for (const row of rows) {
    const wrapped = row.map((value, i) => wrapPdfText(value == null ? "" : String(value), regular, fontSize, widths[i]! - 10));
    const rowHeight = Math.max(25, Math.max(...wrapped.map((lines) => lines.length)) * lineHeight + 10);
    if (y - rowHeight < 42) startPage();
    const bottom = y - rowHeight;
    page!.drawRectangle({ x: tableX, y: bottom, width: tableWidth, height: rowHeight, color: rgb(1, 1, 1), borderColor: rgb(0.88, 0.88, 0.90), borderWidth: 0.45 });
    let x = tableX;
    wrapped.forEach((lines, i) => {
      lines.forEach((line, n) => page!.drawText(line, {
        x: x + 5, y: y - 9 - fontSize - n * lineHeight, size: fontSize, font: regular,
        color: rgb(0.16, 0.17, 0.22), maxWidth: widths[i]! - 10,
      }));
      x += widths[i]!;
    });
    y = bottom;
  }
  pdf.getPages().forEach((pdfPage, index) => {
    pdfPage.drawText(`Page ${index + 1} of ${pageNumber}`, { x: pageWidth - margin - 70, y: 20, size: 7, font: regular, color: rgb(0.48, 0.49, 0.54) });
  });
  const bytes = await pdf.save();
  const blob = new Blob([Uint8Array.from(bytes).buffer as ArrayBuffer], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${filename}-${new Date().toISOString().slice(0, 10)}.pdf`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function SupportTools({ orders, refunds, requests, failed }: Props) {
  const { t, locale } = useI18n();
  const [showAllOrders, setShowAllOrders] = useState(false);
  const s = (key: string, vars?: Record<string, string | number>) => t(`admin.supportTools.${key}`, vars);
  const emailRows = orders.map((o) => [o.number, o.createdAt, o.email, o.status, o.emailStatus, o.emailSentAt, o.totalCents, o.paymentMethod]);
  const refundRows = refunds.map((v) => [v.code, v.refundedAt, v.order.number, v.order.status, v.order.email, v.merchant.name, loc(v.title, locale), v.priceCents, v.test ? "yes" : "no", v.order.paymentMethod]);
  const requestRows = requests.map((r) => [r.code, r.requestedAt, r.orderNumber, r.name, r.email, loc(r.title, locale), r.priceCents, r.reason]);
  const statusLabel = (status: AdminOrderDTO["emailStatus"]) =>
    status === "sent" ? s("sentStatus") : status === "failed" ? s("failed") : s("pending");
  const visibleOrders = showAllOrders ? orders : orders.slice(0, 10);

  return (
    <div className="support-page">
      <section className="card pad support-reports">
        <div className="support-section-head">
          <div className="support-section-icon"><Icon name="download" /></div>
          <div><h2>{s("downloads")}</h2><p>{s("downloadsHint")}</p></div>
        </div>
        <div className="support-report-grid">
          <article className="support-report">
            <div className="support-report-top"><span className="support-report-icon"><Icon name="mail" /></span><span className="support-report-count">{orders.length}</span></div>
            <h3>{s("emailReport", { n: orders.length })}</h3><p>{s("emailReportHint")}</p>
            <div className="support-downloads">
              <button className="btn btn-primary support-download" type="button" disabled={failed.orders || !orders.length} onClick={() => downloadCsv(s("emailFile"), ["order_number", "order_created_at", "recipient_email", "order_status", "email_status", "email_sent_at", "total_cents", "payment_method"], emailRows)}><Icon name="download" />{s("downloadCsv")}</button>
              <button className="btn btn-primary support-download" type="button" disabled={failed.orders || !orders.length} onClick={() => void downloadPdf(s("emailFile"), s("emailTitle"), [s("order"), s("created"), s("recipient"), s("orderStatus"), s("status"), s("sent"), s("amountCents"), s("paymentMethod")], emailRows)}><Icon name="download" />{s("downloadPdf")}</button>
            </div>
          </article>
          <article className="support-report">
            <div className="support-report-top"><span className="support-report-icon"><Icon name="refund" /></span><span className="support-report-count">{refunds.length}</span></div>
            <h3>{s("refundReport", { n: refunds.length })}</h3><p>{s("refundReportHint")}</p>
            <div className="support-downloads">
              <button className="btn btn-primary support-download" type="button" disabled={failed.refunds || !refunds.length} onClick={() => downloadCsv(s("refundFile"), ["voucher_code", "refunded_at", "order_number", "order_status", "customer_email", "business", "deal", "amount_cents", "test_order", "payment_method"], refundRows)}><Icon name="download" />{s("downloadCsv")}</button>
              <button className="btn btn-primary support-download" type="button" disabled={failed.refunds || !refunds.length} onClick={() => void downloadPdf(s("refundFile"), s("refundReportTitle"), [s("voucherCode"), s("refundedAt"), s("order"), s("orderStatus"), s("recipient"), s("business"), s("deal"), s("amountCents"), s("test"), s("paymentMethod")], refundRows)}><Icon name="download" />{s("downloadPdf")}</button>
            </div>
          </article>
          <article className="support-report">
            <div className="support-report-top"><span className="support-report-icon"><Icon name="ticket" /></span><span className="support-report-count">{requests.length}</span></div>
            <h3>{s("requestReport", { n: requests.length })}</h3><p>{s("requestReportHint")}</p>
            <div className="support-downloads">
              <button className="btn btn-primary support-download" type="button" disabled={failed.requests || !requests.length} onClick={() => downloadCsv(s("requestFile"), ["voucher_code", "requested_at", "order_number", "customer_name", "customer_email", "deal", "amount_cents", "reason"], requestRows)}><Icon name="download" />{s("downloadCsv")}</button>
              <button className="btn btn-primary support-download" type="button" disabled={failed.requests || !requests.length} onClick={() => void downloadPdf(s("requestFile"), s("requestReportTitle"), [s("voucherCode"), s("requestedAt"), s("order"), s("customer"), s("recipient"), s("deal"), s("amountCents"), s("reason")], requestRows)}><Icon name="download" />{s("downloadPdf")}</button>
            </div>
          </article>
        </div>
        {failed.orders && <Notice tone="warn" icon="info">{s("emailError")}</Notice>}
        {failed.refunds && <Notice tone="warn" icon="info">{s("refundError")}</Notice>}
        {failed.requests && <Notice tone="warn" icon="info">{s("requestError")}</Notice>}
      </section>

      <section className="card support-email-card">
        <div className="support-card-head">
          <div><div className="support-title-line"><h2>{s("emailTitle")}</h2><span className="support-total">{orders.length}</span></div><p>{s("emailHint")}</p></div>
          {orders.length > 10 && <button className="btn btn-ghost btn-sm" type="button" onClick={() => setShowAllOrders((v) => !v)}>{showAllOrders ? s("showRecent") : s("showAll", { n: orders.length })}</button>}
        </div>
        <div className="support-table-scroll"><table className="tbl-compact support-table"><thead><tr>
          <th>{s("order")}</th><th>{s("recipient")}</th><th>{s("status")}</th><th>{s("created")}</th><th>{s("sent")}</th>
        </tr></thead><tbody>
          {visibleOrders.map((o) => <tr key={o.id}>
            <td>{o.number}{o.status === "test" && <small className="muted block">{s("test")}</small>}</td>
            <td>{o.email}</td><td><span className={`support-status ${o.emailStatus}`}><i />{statusLabel(o.emailStatus)}</span></td>
            <td>{formatDate(o.createdAt, locale)}</td><td>{o.emailSentAt ? formatDate(o.emailSentAt, locale) : "—"}</td>
          </tr>)}
          {!orders.length && !failed.orders && <tr><td colSpan={5}>{s("noOrders")}</td></tr>}
        </tbody></table></div>
        {orders.length > 10 && <p className="support-table-foot">{s("showingOrders", { n: visibleOrders.length, total: orders.length })}</p>}
      </section>

      <div className="support-secondary-grid">
        <section className="card support-status-card"><span className="support-report-icon muted-icon"><Icon name="clock" /></span><div><h2>{s("jobs")}</h2><p>{s("jobsUnavailable")}</p></div><span className="support-not-connected">{s("notConnected")}</span></section>
        <section className="card support-status-card"><span className="support-report-icon muted-icon"><Icon name="doc" /></span><div><h2>{s("auditTitle")}</h2><p>{s("auditUnavailable")}</p></div><span className="support-not-connected">{s("notConnected")}</span></section>
      </div>
    </div>
  );
}
