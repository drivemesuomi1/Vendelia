import type { FastifyInstance } from 'fastify';
import { adminMerchantCreateSchema, adminMerchantPaymentsSchema, localeSchema, merchantCommissionSchema, merchantStatusSchema, uuidSchema } from '@vendelia/shared';
import { HttpProblem } from '../../errors';
import type { MerchantService } from './service';
import { sessionToken } from '../auth/config';
import { DuplicateBusinessIdProblem } from './repository';
/** The app's /api/admin/* hook verifies active admin sessions for every handler. */
export async function merchantRoutes(app: FastifyInstance, { service, auth, boarding, policy, visma }: {
  service: MerchantService; auth: import('../auth/service').AuthService; boarding: import('./boarding').BoardingService;
  policy: import('../../config').PlatformConfig; visma: import('../../integrations/payments/visma-pay').VismaPayClient | null;
}) {
  app.get('/api/admin/merchants', async () => ({ merchants: await service.list() }));
  app.get<{ Params: { id: string } }>('/api/admin/merchants/:id', async request => {
    if (!uuidSchema.safeParse(request.params.id).success) throw new HttpProblem(400, 'invalidId');
    return { merchant: await service.get(request.params.id) };
  });
  app.post('/api/admin/merchants', async (request, reply) => {
    const parsed = adminMerchantCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      const fields: Record<string, string> = {};
      for (const issue of parsed.error.issues) fields[issue.path.join('.')] ??= issue.message;
      return reply.code(400).send({ error: 'validation_failed', message: 'Invalid business details', fields });
    }
    const admin = await auth.current(sessionToken(request.headers.cookie));
    if (admin?.role !== 'admin') throw new HttpProblem(403, 'forbidden');
    const locale = localeSchema.catch('fi').parse(request.headers['x-locale']);
    try {
      return reply.code(201).send(await service.create(parsed.data, admin.id, locale));
    } catch (error) {
      if (error instanceof DuplicateBusinessIdProblem) return reply.code(409).send({
        error: error.code, message: 'Confirm shared business ID before creating this business', businesses: error.businesses,
      });
      throw error;
    }
  });
  // Visma Pay application status and sub-merchant ID, as reported by the Boarding API or Partner Portal.
  app.post<{ Params: { id: string } }>('/api/admin/merchants/:id/payments', async (request, reply) => {
    if (!uuidSchema.safeParse(request.params.id).success) throw new HttpProblem(400, 'invalidId');
    const parsed = adminMerchantPaymentsSchema.safeParse(request.body);
    if (!parsed.success) {
      const fields: Record<string, string> = {};
      for (const issue of parsed.error.issues) fields[issue.path.join('.')] ??= issue.message;
      return reply.code(400).send({ error: 'validation_failed', message: 'Invalid payment details', fields });
    }
    return { merchant: await service.setPayments(request.params.id, parsed.data) };
  });
  app.get('/api/admin/commission', async () => service.commissions(policy, visma));
  // Applies to new purchases only; sold vouchers keep the rate saved on the sale.
  app.put<{ Params: { id: string } }>('/api/admin/merchants/:id/commission', async request => {
    if (!uuidSchema.safeParse(request.params.id).success) throw new HttpProblem(400, 'invalidId');
    const parsed = merchantCommissionSchema.safeParse(request.body);
    if (!parsed.success) throw new HttpProblem(400, 'invalid_request');
    await service.setCommission(request.params.id, parsed.data.commissionBps);
    return service.commissions(policy, visma);
  });
  // Visma Pay Boarding API: start the business's application, re-read its status, or re-send the signing email.
  app.post<{ Params: { id: string } }>('/api/admin/merchants/:id/boarding', async request => {
    if (!uuidSchema.safeParse(request.params.id).success) throw new HttpProblem(400, 'invalidId');
    const locale = localeSchema.catch('fi').parse(request.headers['x-locale']);
    return { merchant: await boarding.start(request.params.id, locale) };
  });
  app.post<{ Params: { id: string } }>('/api/admin/merchants/:id/boarding/refresh', async request => {
    if (!uuidSchema.safeParse(request.params.id).success) throw new HttpProblem(400, 'invalidId');
    return { merchant: await boarding.refresh(request.params.id) };
  });
  app.post<{ Params: { id: string } }>('/api/admin/merchants/:id/boarding/remind', async request => {
    if (!uuidSchema.safeParse(request.params.id).success) throw new HttpProblem(400, 'invalidId');
    await boarding.remind(request.params.id);
    return { ok: true };
  });
  // Visma Pay calls this (https, port 443) whenever an application's status changes; retried until HTTP 200.
  app.post('/api/payments/visma/boarding', async (request, reply) => {
    if (!await boarding.callback(request.body as import('../../integrations/payments/visma-boarding').BoardingCallback)) {
      return reply.code(400).send({ error: 'invalid_request', message: 'Invalid callback' });
    }
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>('/api/admin/merchants/:id/status', async request => {
    const parsed = merchantStatusSchema.safeParse((request.body as { status?: unknown } | null)?.status);
    if (!uuidSchema.safeParse(request.params.id).success || !parsed.success) throw new HttpProblem(400, 'invalid_request');
    return { merchant: await service.setStatus(request.params.id, parsed.data) };
  });
}

/** Merchant IDs always come from the verified session, never from URL/body/query input. */
export async function merchantPortalRoutes(app: FastifyInstance, { repository, auth }: {
  repository: import('./repository').MerchantRepository;
  auth: import('../auth/service').AuthService;
}) {
  app.get('/api/merchant/deals', async request => {
    const user = await auth.current(sessionToken(request.headers.cookie));
    if (!user) throw new HttpProblem(401, 'invalidLogin');
    if (user.role !== 'merchant' || !user.merchant) throw new HttpProblem(403, 'forbidden');
    return { merchant: user.merchant, deals: await repository.ownDeals(user.merchant.id) };
  });
  // Whether customers can pay for this business's deals yet (Visma Pay application approved).
  app.get('/api/merchant/payments', async request => {
    const user = await auth.current(sessionToken(request.headers.cookie));
    if (!user) throw new HttpProblem(401, 'invalidLogin');
    if (user.role !== 'merchant' || !user.merchant) throw new HttpProblem(403, 'forbidden');
    return repository.ownPayments(user.merchant.id);
  });
}
