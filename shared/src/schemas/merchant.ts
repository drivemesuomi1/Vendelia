import { z } from 'zod';
import { businessIdSchema } from './common';

/** Same check-digit rule used by the admin form, enforced on the server too. */
export function validFinnishBusinessId(value: string): boolean {
  const match = /^(\d{7})-(\d)$/.exec(value.trim());
  if (!match) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2];
  const remainder = [...match[1]!].reduce((sum, digit, i) => sum + Number(digit) * weights[i]!, 0) % 11;
  return remainder !== 1 && (remainder === 0 ? 0 : 11 - remainder) === Number(match[2]);
}
const name = z.string().trim().min(1, { message: 'required' }).max(150, { message: 'validation_failed' });
export const merchantStatusSchema = z.enum(['active', 'pending', 'suspended']);
export type MerchantStatus = z.infer<typeof merchantStatusSchema>;
export const adminMerchantSchema = z.object({
  name,
  companyName: name,
  businessId: businessIdSchema.refine(validFinnishBusinessId, { message: 'invalidBusinessId' }),
  contactName: z.string().trim().min(1, { message: 'required' }).max(120, { message: 'validation_failed' }),
  publicEmail: z.string().trim().toLowerCase().max(254, { message: 'invalidEmail' }).refine(value => !value || z.string().email().safeParse(value).success, { message: 'invalidEmail' }).default(''),
  phone: z.string().trim().max(40, { message: 'validation_failed' }).default(''),
  cityId: z.string().trim().min(1, { message: 'required' }).max(100, { message: 'validation_failed' }),
  categoryId: z.string().trim().min(1, { message: 'required' }).max(100, { message: 'validation_failed' }),
  status: merchantStatusSchema.default('active'),
}).strict();
export type AdminMerchantInput = z.infer<typeof adminMerchantSchema>;
export const adminMerchantCreateSchema = adminMerchantSchema.extend({
  allowDuplicateBusinessId: z.boolean().optional(),
  login: z.object({
    email: z.string().trim().toLowerCase().max(254).email({ message: 'invalidEmail' }),
    password: z.string().min(12, { message: 'merchantPasswordLength' }).max(72, { message: 'merchantPasswordLength' })
      .refine(value => new TextEncoder().encode(value).length <= 72, { message: 'merchantPasswordLength' }),
  }).strict().optional(),
}).strict();
export type AdminMerchantCreateInput = z.infer<typeof adminMerchantCreateSchema>;

/**
 * Visma Pay merchant application status (Boarding API). Every business signs its own Visma Pay application;
 * checkout opens for its deals only at "completed", once its sub-merchant ID is recorded.
 */
export const VISMA_APPLICATION_STATUSES = ['not_started', 'in_progress', 'awaiting_signature', 'signing_error', 'signed', 'completed', 'signature_cancelled', 'rejected'] as const;
export const vismaApplicationStatusSchema = z.enum(VISMA_APPLICATION_STATUSES);
export type VismaApplicationStatus = z.infer<typeof vismaApplicationStatusSchema>;
export const adminMerchantPaymentsSchema = z.object({
  applicationStatus: vismaApplicationStatusSchema,
  subMerchantId: z.number().int().positive().max(2147483647).nullable(),
  commissionLevel: z.string().trim().max(64).transform(v => v || null).nullable(),
  applicationId: z.string().trim().max(128).transform(v => v || null).nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.applicationStatus === 'completed' && !value.subMerchantId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['subMerchantId'], message: 'required' });
  }
});
export type AdminMerchantPaymentsInput = z.infer<typeof adminMerchantPaymentsSchema>;

/** A business's own commission in basis points of the VAT-exclusive price; null returns it to the platform rate. */
export const merchantCommissionSchema = z.object({ commissionBps: z.number().int().min(0).max(5000).nullable() }).strict();

export interface AdminCommissionDTO {
  defaultBps: number;
  commissionVatBps: number;
  /** Whether real payments are on, so Visma Pay levels matter. */
  vismaEnabled: boolean;
  businesses: {
    id: string; name: string; status: MerchantStatus;
    /** Own rate; null uses the platform rate. */
    commissionBps: number | null;
    /** Per VAT rate of its live deals: the share of the customer's price Visma Pay must withhold, and whether a level exists. */
    levels: { vatBps: number; grossBps: number; configured: boolean }[];
  }[];
}

/** A business's Visma Pay setup, as admins see it. */
export interface MerchantPaymentsDTO {
  applicationStatus: VismaApplicationStatus;
  subMerchantId: number | null;
  commissionLevel: string | null;
  applicationId: string | null;
  statusUpdatedAt: string | null;
  /** Customers can pay for this business's deals. */
  ready: boolean;
  /** Visma Pay's application form for the business, while the business still has to fill it in. */
  signupUrl: string | null;
}

/** What a business sees about its own Visma Pay application. */
export interface MerchantOwnPaymentsDTO {
  applicationStatus: VismaApplicationStatus;
  ready: boolean;
  signupUrl: string | null;
}

export interface BusinessIdMatch { id: string; name: string; companyName: string }

export interface AdminMerchantDTO {
  id: string;
  name: string;
  companyName: string;
  businessId: string;
  contactName: string | null;
  publicEmail: string | null;
  phone: string | null;
  website: string | null;
  cityId: string | null;
  categoryId: string | null;
  status: MerchantStatus;
  createdAt: string;
  updatedAt: string;
  dealCount: number;
  liveDealCount: number;
  payments: MerchantPaymentsDTO;
}

/** A business user's own saved deal list; no draft data from another merchant is included. */
export interface MerchantDealDTO {
  id: string;
  slug: string;
  title: import('./common').LocalizedText;
  imageUrl: string;
  status: 'draft' | 'pending' | 'live' | 'rejected';
  createdAt: string;
  fromPriceCents: number | null;
  optionCount: number;
}

/** A business's own deal with what it needs for the portal card (review outcome included). */
export interface MerchantDealCardDTO extends MerchantDealDTO {
  vatBps: number;
  reviewNote: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
}

/** One deal as stored, in the same shape the deal form submits, plus its review state. */
export interface DealRecordDTO {
  id: string;
  slug: string;
  status: MerchantDealDTO['status'];
  reviewNote: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  createdAt: string;
  input: import('./deal').DealInput;
}

export interface AdminDealDTO extends DealRecordDTO {
  merchantId: string;
  merchantName: string;
  merchantStatus: MerchantStatus;
  /** The business's own commission; null uses the platform rate. */
  merchantCommissionBps: number | null;
}

/** Photo upload from the business portal: base64 bytes of an image already resized in the browser. */
export const dealImageUploadSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  // Base64 expansion for a 1 MiB decoded image.
  data: z.string().min(4).max(1_398_104),
});
