"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { OrderDTO } from "@vendelia/shared";
import { Icon } from "@/components/ui/Icon";
import { Notice } from "@/components/ui/Notice";
import { useI18n } from "@/i18n/I18nProvider";
import { formatDate, formatMoney } from "@/lib/format";
import { useCart } from "@/features/cart/store";
import { VoucherCard } from "@/features/vouchers/components/VoucherCard";
import { downloadOrderPdf, fetchOrder } from "../api";
import { CheckoutSteps } from "./CheckoutSteps";

/** Thank-you page with every voucher from the order. */
export function SuccessView({ orderId }: { orderId: string }) {
  const { t, locale } = useI18n();
  const [order, setOrder] = useState<OrderDTO | null>(null);
  const [failed, setFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const cart = useCart();

  // A Visma Pay order can still be confirming when the customer lands here: ask again for up to two minutes.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    const load = () => fetchOrder(orderId).then((next) => {
      if (stopped) return;
      setOrder(next);
      if (next.status === "pending" && Date.now() - started < 120_000) timer = setTimeout(load, 3000);
    }).catch(() => { if (!stopped) setFailed(true); });
    load();
    return () => { stopped = true; clearTimeout(timer); };
  }, [orderId]);

  // A confirmed order (also after returning from an external payment page) always leaves the cart empty.
  const paid = order?.status === "paid" || order?.status === "test_unpaid";
  // Only while it still has items: clear() changes with the items, so an empty cart must not be cleared again.
  const { ready: cartReady, clear: clearCart, count: cartCount } = cart;
  useEffect(() => { if (paid && cartReady && cartCount > 0) clearCart(); }, [paid, cartReady, cartCount, clearCart]);

  if (failed) {
    return (
      <main className="wrap" style={{ paddingTop: "var(--s4)", maxWidth: 900 }}>
        <Notice tone="warn" icon="info">{t("checkout.orderNotVisible")}</Notice>
        <Link className="btn btn-primary" style={{ marginTop: 16 }} href={`/${locale}/account/vouchers`}>{t("nav.myVouchers")}</Link>
      </main>
    );
  }
  if (!order) return <main className="wrap empty"><div className="spin" aria-hidden="true" /></main>;
  if (order.status === "pending" || order.status === "failed") {
    return (
      <main className="wrap" style={{ paddingTop: "var(--s4)", maxWidth: 900, textAlign: "center" }}>
        <CheckoutSteps current={order.status === "pending" ? 3 : 2} />
        {order.status === "pending" ? (
          <div className="stack" style={{ alignItems: "center" }}>
            <div className="spin" aria-hidden="true" />
            <h1 style={{ fontSize: "clamp(22px,3.5vw,28px)" }} role="status">{t("checkout.confirmingPayment")}</h1>
            <p className="muted">{t("checkout.confirmingHint", { number: order.number })}</p>
          </div>
        ) : (
          <div className="stack" style={{ alignItems: "center" }}>
            <Notice tone="warn" icon="info">{t("errors.paymentFailed")}</Notice>
            <Link className="btn btn-primary" href={`/${locale}/checkout`}>{t("checkout.tryAgain")}</Link>
          </div>
        )}
      </main>
    );
  }

  const n = order.vouchers.length;
  const cancelUntil = order.vouchers[0]?.cancellableUntil;
  const emailed = order.emailStatus === "sent";
  async function download() {
    setDownloading(true);
    setDownloadFailed(false);
    try {
      await downloadOrderPdf(order!.id);
    } catch {
      setDownloadFailed(true);
    } finally {
      setDownloading(false);
    }
  }
  return (
    <main className="wrap" style={{ paddingTop: "var(--s4)", maxWidth: 900 }}>
      <CheckoutSteps current={3} />
      <div style={{ textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: "var(--s2)" }}>
        <div className="success-ic"><Icon name="check" /></div>
        <h1 style={{ fontSize: "clamp(26px,4vw,34px)" }}>{t(order.test ? "checkout.thanksOrder" : "checkout.thanks")}</h1>
        <p className="muted">
          {emailed && <>{t(n === 1 ? "checkout.sentOne" : "checkout.sentMany", { n, email: order.email })}{" "}</>}
          {t("checkout.orderMeta", { number: order.number, total: formatMoney(order.totalCents, locale) })}
        </p>
        <button className="btn btn-secondary" type="button" onClick={download} disabled={downloading}>
          <Icon name="doc" />{t("checkout.downloadPdf")}
        </button>
        {downloadFailed && <p className="err-msg" role="alert">{t("checkout.downloadFailed")}</p>}
      </div>
      {!emailed && <Notice className="mt" tone="warn" icon="info">{t("checkout.emailFailed")}</Notice>}
      <div className="stack" style={{ marginTop: "var(--s4)" }}>
        {order.vouchers.map((v) => <VoucherCard key={v.code} v={v} />)}
      </div>
      <div className="row wrap-row" style={{ justifyContent: "center", marginTop: "var(--s3)" }}>
        <Link className="btn btn-primary" href={`/${locale}/account/vouchers`}>{t("nav.myVouchers")}</Link>
        <Link className="btn btn-secondary" href={`/${locale}`}>{t("checkout.keepBrowsing")}</Link>
      </div>
      {cancelUntil && <p className="hint" style={{ textAlign: "center", marginTop: "var(--s2)" }}>{t("checkout.cancelHint", { date: formatDate(cancelUntil, locale) })}</p>}
    </main>
  );
}
