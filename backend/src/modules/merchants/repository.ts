import type { Sql, TransactionSql } from 'postgres';
import { randomUUID } from 'node:crypto';
import { HttpProblem } from '../../errors';

export interface ProvisioningOperation {
  id: string; merchant_id: string; auth_user_id: string; login_email: string; details_hash: string;
  state: 'pending' | 'complete'; last_error: string | null;
}
import type { AdminMerchantDTO, AdminMerchantInput, AdminMerchantPaymentsInput, MerchantOwnPaymentsDTO, MerchantPaymentsDTO, MerchantStatus, MerchantDealDTO, BusinessIdMatch, VismaApplicationStatus } from '@vendelia/shared';

interface VismaRow {
  status: string; visma_application_status: VismaApplicationStatus; visma_sub_merchant_id: number | null;
  visma_commission_level: string | null; visma_application_id: string | null; visma_status_updated_at: string | null;
}

/** Visma Pay's application form, where the business fills in and signs its application (no login needed). */
export const VISMA_SIGNUP_URL = 'https://signup.vismapay.com';

/** Same rule as checkout: an active business whose Visma Pay application is approved and sub-merchant ID known. */
function merchantPayments(row: VismaRow): MerchantPaymentsDTO {
  const formOpen = row.visma_application_status === 'in_progress' || row.visma_application_status === 'signing_error';
  return {
    signupUrl: formOpen && row.visma_application_id ? `${VISMA_SIGNUP_URL}/${encodeURIComponent(row.visma_application_id)}` : null,
    applicationStatus: row.visma_application_status ?? 'not_started', subMerchantId: row.visma_sub_merchant_id,
    commissionLevel: row.visma_commission_level, applicationId: row.visma_application_id,
    statusUpdatedAt: row.visma_status_updated_at ? new Date(row.visma_status_updated_at).toISOString() : null,
    ready: row.status === 'active' && row.visma_application_status === 'completed' && !!row.visma_sub_merchant_id,
  };
}

export class DuplicateBusinessIdProblem extends HttpProblem {
  constructor(public readonly businesses: BusinessIdMatch[]) { super(409, 'business_id_confirmation_required'); }
}

export class MerchantRepository {
  constructor(private readonly sql: Sql) {}
  async list(id: string | null = null): Promise<AdminMerchantDTO[]> {
    const rows = await this.sql`
      SELECT m.id, m.display_name AS name, m.company_name AS "companyName", m.business_id AS "businessId",
        m.contact_name AS "contactName", m.public_email AS "publicEmail", m.public_phone AS phone, m.website,
        m.city_id AS "cityId", m.category_id AS "categoryId", m.status,
        to_json(m.created_at) AS "createdAt", to_json(m.updated_at) AS "updatedAt",
        (SELECT count(*)::int FROM public.deals d WHERE d.merchant_id = m.id) AS "dealCount",
        (SELECT count(*)::int FROM public.deals d WHERE d.merchant_id = m.id AND d.status = 'live') AS "liveDealCount",
        m.visma_application_status, m.visma_sub_merchant_id, m.visma_commission_level, m.visma_application_id,
        to_json(m.visma_status_updated_at) AS visma_status_updated_at
      FROM public.merchants m WHERE (${id}::uuid IS NULL OR m.id = ${id}::uuid)
      ORDER BY m.created_at DESC, m.id`;
    return rows.map(({ visma_application_status, visma_sub_merchant_id, visma_commission_level, visma_application_id, visma_status_updated_at, ...row }) => ({
      ...row, createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(),
      payments: merchantPayments({ status: row.status, visma_application_status, visma_sub_merchant_id, visma_commission_level, visma_application_id, visma_status_updated_at }),
    })) as AdminMerchantDTO[];
  }
  async ownDeals(merchantId: string): Promise<MerchantDealDTO[]> {
    const rows = await this.sql`
      SELECT d.id, d.slug, d.title, d.image_url AS "imageUrl", d.status, to_json(d.created_at) AS "createdAt",
        (SELECT min(o.price_cents) FROM public.deal_options o WHERE o.deal_id = d.id AND o.active) AS "fromPriceCents",
        (SELECT count(*)::int FROM public.deal_options o WHERE o.deal_id = d.id AND o.active) AS "optionCount"
      FROM public.deals d WHERE d.merchant_id = ${merchantId} ORDER BY d.created_at DESC, d.id`;
    return rows.map(row => ({ ...row, createdAt: new Date(row.createdAt).toISOString() })) as MerchantDealDTO[];
  }
  private async lock(tx: TransactionSql, businessId: string) {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`FI:${businessId}`}, 0))`;
  }
  private async validateReferences(tx: TransactionSql, input: AdminMerchantInput) {
    const rows = await tx`SELECT 1 FROM public.cities c CROSS JOIN public.categories cat
      WHERE c.id=${input.cityId} AND c.active AND cat.id=${input.categoryId} AND cat.active`;
    if (!rows.length) throw new HttpProblem(400, 'invalidMerchantReference');
  }
  private async confirmBusinessId(tx: TransactionSql, businessId: string, allowed: boolean) {
    if (allowed) return;
    const matches = await tx<BusinessIdMatch[]>`SELECT id, display_name AS name, company_name AS "companyName"
      FROM public.merchants WHERE country_code='FI' AND business_id=${businessId} ORDER BY created_at, id`;
    if (matches.length) throw new DuplicateBusinessIdProblem(matches);
  }
  private async insertMerchant(tx: TransactionSql, input: AdminMerchantInput, id: string) {
    await tx`INSERT INTO public.merchants
      (id, country_code, business_id, company_name, display_name, contact_name, public_email, public_phone, city_id, category_id, status)
      VALUES (${id}, 'FI', ${input.businessId}, ${input.companyName}, ${input.name}, ${input.contactName},
        ${input.publicEmail || null}, ${input.phone || null}, ${input.cityId}, ${input.categoryId}, ${input.status})`;
    return id;
  }
  async create(input: AdminMerchantInput, allowDuplicateBusinessId = false): Promise<string> {
    return this.sql.begin(async tx => {
      await this.lock(tx, input.businessId);
      await this.confirmBusinessId(tx, input.businessId, allowDuplicateBusinessId);
      await this.validateReferences(tx, input);
      return this.insertMerchant(tx, input, randomUUID());
    });
  }
  async prepareProvisioning(input: AdminMerchantInput, email: string, fingerprint: string, adminId: string, allowDuplicateBusinessId = false): Promise<ProvisioningOperation> {
    return this.sql.begin(async tx => {
      await this.lock(tx, input.businessId);
      const [current] = await tx<ProvisioningOperation[]>`SELECT * FROM public.merchant_account_provisioning WHERE details_hash=${fingerprint}`;
      if (current) return current;
      await this.confirmBusinessId(tx, input.businessId, allowDuplicateBusinessId);
      await this.validateReferences(tx, input);
      const [operation] = await tx<ProvisioningOperation[]>`INSERT INTO public.merchant_account_provisioning
        (business_id,merchant_id,auth_user_id,login_email,details_hash,created_by)
        VALUES (${input.businessId},${randomUUID()},${randomUUID()},${email},${fingerprint},${adminId}) RETURNING *`;
      return operation!;
    });
  }
  async completeProvisioning(id: string, fingerprint: string, input: AdminMerchantInput, ensureAuthUser: (operation: ProvisioningOperation) => Promise<void>, allowDuplicateBusinessId = false): Promise<string> {
    return this.sql.begin(async tx => {
      await this.lock(tx, input.businessId);
      const [operation] = await tx<ProvisioningOperation[]>`SELECT * FROM public.merchant_account_provisioning WHERE id=${id}`;
      if (!operation || operation.details_hash !== fingerprint) throw new HttpProblem(409, 'provisioningConflict');
      if (operation.state === 'complete') return operation.merchant_id;
      await this.validateReferences(tx, input);
      await this.confirmBusinessId(tx, input.businessId, allowDuplicateBusinessId);
      await ensureAuthUser(operation);
      await this.insertMerchant(tx, input, operation.merchant_id);
      await tx`INSERT INTO public.profiles(user_id,display_name,role) VALUES (${operation.auth_user_id},${input.contactName},'merchant')`;
      await tx`INSERT INTO public.merchant_members(user_id,merchant_id,member_role) VALUES (${operation.auth_user_id},${operation.merchant_id},'owner')`;
      await tx`UPDATE public.merchant_account_provisioning SET state='complete',last_error=NULL,updated_at=now() WHERE id=${id}`;
      return operation.merchant_id;
    });
  }
  async recordProvisioningError(id: string, code: string) {
    await this.sql`UPDATE public.merchant_account_provisioning SET last_error=${code},updated_at=now() WHERE id=${id} AND state='pending'`;
  }
  /** Records what Visma Pay reported for the business (Boarding API status, or Partner Portal by hand). */
  async setPayments(id: string, input: AdminMerchantPaymentsInput): Promise<boolean> {
    const rows = await this.sql`UPDATE public.merchants SET
        visma_application_status = ${input.applicationStatus}, visma_sub_merchant_id = ${input.subMerchantId},
        visma_commission_level = ${input.commissionLevel}, visma_application_id = ${input.applicationId},
        visma_status_updated_at = CASE WHEN visma_application_status IS DISTINCT FROM ${input.applicationStatus}
          THEN now() ELSE visma_status_updated_at END,
        updated_at = now()
      WHERE id = ${id} RETURNING id`;
    return rows.length > 0;
  }
  /** The business's own payment status for its portal; no keys or commission codes. */
  async ownPayments(merchantId: string): Promise<MerchantOwnPaymentsDTO> {
    const [row] = await this.sql<VismaRow[]>`SELECT status, visma_application_status, visma_sub_merchant_id, visma_commission_level,
        visma_application_id, to_json(visma_status_updated_at) AS visma_status_updated_at
      FROM public.merchants WHERE id = ${merchantId}`;
    if (!row) throw new HttpProblem(404, 'not_found');
    const payments = merchantPayments(row);
    return { applicationStatus: payments.applicationStatus, ready: payments.ready, signupUrl: payments.signupUrl };
  }
  async setCommission(id: string, commissionBps: number | null): Promise<boolean> {
    const rows = await this.sql`UPDATE public.merchants SET commission_bps = ${commissionBps}, updated_at = now() WHERE id = ${id} RETURNING id`;
    return rows.length > 0;
  }
  /** Every business with its rate, fixed Visma Pay level and the VAT rates of its live deals. */
  async commissions() {
    return this.sql<{ id: string; name: string; status: MerchantStatus; commission_bps: number | null; cp: string | null; vat: number[] }[]>`
      SELECT m.id, m.display_name AS name, m.status, m.commission_bps, m.visma_commission_level AS cp,
        coalesce((SELECT jsonb_agg(DISTINCT d.vat_bps) FROM public.deals d WHERE d.merchant_id = m.id AND d.status = 'live'), '[]'::jsonb) AS vat
      FROM public.merchants m ORDER BY m.display_name, m.id`;
  }
  async setStatus(id: string, status: MerchantStatus): Promise<boolean> {
    const rows = await this.sql`UPDATE public.merchants SET status = ${status}, updated_at = now() WHERE id = ${id} RETURNING id`;
    return rows.length > 0;
  }
}
