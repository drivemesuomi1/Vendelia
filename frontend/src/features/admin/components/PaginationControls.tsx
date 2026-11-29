"use client";

import { useI18n } from "@/i18n/I18nProvider";

const PAGE_SIZES = [10, 20, 30, 50] as const;

export function PaginationControls({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
}) {
  const { t } = useI18n();
  if (total === 0) return null;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(page, pageCount);
  const start = Math.floor((current - 1) / 5) * 5 + 1;
  const end = Math.min(pageCount, start + 4);

  return (
    <div className="pagination-controls">
      <p className="pagination-range">{t("admin.pagination.showing", { from: (current - 1) * pageSize + 1, to: Math.min(current * pageSize, total), total })}</p>
      <div className="pagination-tools">
        <label className="pagination-size">
          <span>{t("admin.pagination.rowsPerPage")}</span>
          <select className="select" value={pageSize} onChange={(event) => onPageSizeChange(Number(event.target.value))}>
            {PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </label>
        {pageCount > 1 && <nav className="pagination-nav" aria-label={t("admin.pagination.navigation")}>
          <button type="button" className="pagination-step" disabled={current === 1} onClick={() => onPageChange(current - 1)}>{t("admin.pagination.previous")}</button>
          {start > 1 && <><button type="button" onClick={() => onPageChange(1)}>1</button><span aria-hidden="true">…</span></>}
          {Array.from({ length: end - start + 1 }, (_, index) => start + index).map((number) => (
            <button key={number} type="button" aria-current={number === current ? "page" : undefined} onClick={() => onPageChange(number)}>{number}</button>
          ))}
          {end < pageCount && <><span aria-hidden="true">…</span><button type="button" onClick={() => onPageChange(pageCount)}>{pageCount}</button></>}
          <button type="button" className="pagination-step" disabled={current === pageCount} onClick={() => onPageChange(current + 1)}>{t("admin.pagination.next")}</button>
        </nav>}
      </div>
    </div>
  );
}
