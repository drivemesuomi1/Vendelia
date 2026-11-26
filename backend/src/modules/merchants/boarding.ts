import type { Sql } from 'postgres';
import type { AdminMerchantDTO, Locale, VismaApplicationStatus } from '@vendelia/shared';
import { HttpProblem } from '../../errors';
import { applicationStatus, VismaBoardingError, type BoardingCallback, type VismaBoardingClient } from '../../integrations/payments/visma-boarding';
import type { MerchantService } from './service';

/** An application in these states is still alive at Visma Pay; starting another would duplicate it. */
const OPEN: VismaApplicationStatus[] = ['in_progress', 'awaiting_signature', 'signing_error', 'signed', 'completed'];

/**
 * Each business's own Visma Pay merchant application through the Boarding API. Vendelia prefills what it knows
 * (Visma Pay fetches the registered company details itself); the business completes and signs the form on
 * Visma Pay's site. Status changes arrive by callback, or by "refresh" where the callback cannot reach us.
 */
export class BoardingService {
  constructor(private readonly sql: Sql, private readonly merchants: MerchantService, private readonly client: VismaBoardingClient | null) {}

  get enabled() { return !!this.client; }

  async start(merchantId: string, locale: Locale): Promise<AdminMerchantDTO> {
    const client = this.need();
    const [m] = await this.sql<{
      business_id: string; company_name: string; display_name: string; contact_name: string | null; public_email: string | null;
      public_phone: string | null; website: string | null; app_status: VismaApplicationStatus; app_id: string | null; login_email: string | null;
    }[]>`
      SELECT m.business_id, m.company_name, m.display_name, m.contact_name, m.public_email, m.public_phone, m.website,
        m.visma_application_status AS app_status, m.visma_application_id AS app_id,
        (SELECT u.email FROM public.merchant_members mm JOIN auth.users u ON u.id = mm.user_id
          WHERE mm.merchant_id = m.id AND mm.is_active ORDER BY (mm.member_role = 'owner') DESC, mm.created_at LIMIT 1) AS login_email
      FROM public.merchants m WHERE m.id = ${merchantId}`;
    if (!m) throw new HttpProblem(404, 'not_found');
    if (m.app_id && OPEN.includes(m.app_status)) throw new HttpProblem(409, 'boardingExists');
    let id: string;
    try {
      id = await client.create({
        businessId: m.business_id, companyName: m.company_name, marketingName: m.display_name, contactName: m.contact_name,
        supportEmail: m.public_email, supportPhone: m.public_phone, websiteUrl: m.website, merchantEmail: m.login_email,
        lang: locale === 'fi' ? 'fi' : 'en',
      });
    } catch (error) {
      throw this.failed('create', error);
    }
    await this.sql`UPDATE public.merchants SET visma_application_id = ${id}, visma_application_status = 'in_progress',
      visma_status_updated_at = now(), updated_at = now() WHERE id = ${merchantId}`;
    return this.merchants.get(merchantId);
  }

  /** Asks Visma Pay for the current status (for when the callback could not reach this server). */
  async refresh(merchantId: string): Promise<AdminMerchantDTO> {
    const client = this.need();
    const id = await this.applicationId(merchantId);
    let status: VismaApplicationStatus | null;
    try {
      status = applicationStatus(await client.status(id));
    } catch (error) {
      throw this.failed('status', error);
    }
    if (status) await this.apply(id, status, null);
    return this.merchants.get(merchantId);
  }

  /** Re-sends the signing email; Visma Pay allows it only while waiting for signatures. */
  async remind(merchantId: string): Promise<void> {
    const client = this.need();
    const id = await this.applicationId(merchantId);
    try {
      await client.remind(id);
    } catch (error) {
      if (error instanceof VismaBoardingError && error.status === 403) throw new HttpProblem(409, 'boardingWrongState');
      throw this.failed('remind', error);
    }
  }

  /**
   * Status callback from Visma Pay. Returns false when it is not genuine or names no Vendelia business.
   * When Visma Pay created the merchant account automatically (merchantCreated 1), its sub-merchant ID is stored,
   * which switches payments on for the business.
   */
  async callback(body: BoardingCallback): Promise<boolean> {
    const item = body?.boardingItem;
    if (!this.client || !item || !this.client.verifyCallback(item)) return false;
    const status = applicationStatus(item.boardingStatus!);
    if (!status) return false;
    const subMerchantId = status === 'completed' && item.merchantCreated === 1 && Number.isInteger(item.subMerchantId) && item.subMerchantId! > 0
      ? item.subMerchantId! : null;
    return this.apply(item.id!, status, subMerchantId);
  }

  private async apply(applicationId: string, status: VismaApplicationStatus, subMerchantId: number | null) {
    const rows = await this.sql`UPDATE public.merchants SET
        visma_status_updated_at = CASE WHEN visma_application_status IS DISTINCT FROM ${status} THEN now() ELSE visma_status_updated_at END,
        visma_application_status = ${status},
        visma_sub_merchant_id = coalesce(${subMerchantId}::integer, visma_sub_merchant_id),
        updated_at = now()
      WHERE visma_application_id = ${applicationId} RETURNING id`;
    return rows.length > 0;
  }

  private async applicationId(merchantId: string) {
    const [row] = await this.sql<{ id: string | null }[]>`SELECT visma_application_id AS id FROM public.merchants WHERE id = ${merchantId}`;
    if (!row) throw new HttpProblem(404, 'not_found');
    if (!row.id) throw new HttpProblem(409, 'boardingMissing');
    return row.id;
  }

  private need() {
    if (!this.client) throw new HttpProblem(503, 'boardingUnavailable');
    return this.client;
  }

  private failed(action: string, error: unknown) {
    const detail = error instanceof VismaBoardingError
      ? `${error.message} ${error.errors.map((e) => `${e.field}: ${e.error}`).join('; ')}` : error instanceof Error ? error.message : String(error);
    console.error(`Visma Pay boarding ${action} failed:`, detail);
    return new HttpProblem(502, 'boardingFailed');
  }
}
