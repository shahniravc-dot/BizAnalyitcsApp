import { z } from 'zod';

export const verticalIds = ['home-art', 'fashion', 'beauty', 'food', 'jewelry'] as const;
export const roles = ['owner', 'admin', 'analyst', 'read-only'] as const;
export type Role = (typeof roles)[number];
export const uuid = z.uuid();
export const createTenantSchema = z.object({ name: z.string().trim().min(2).max(100) }).strict();
export const storeSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    vertical: z.enum(verticalIds),
    timezone: z
      .string()
      .max(80)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: value });
          return true;
        } catch {
          return false;
        }
      }, 'Use an IANA timezone'),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .refine(
        (value) => Intl.supportedValuesOf('currency').includes(value),
        'Use a supported ISO currency',
      ),
  })
  .strict();
export type StoreInput = z.infer<typeof storeSchema>;
export interface Store extends StoreInput {
  id: string;
  tenant_id: string;
  created_at: string;
}
export interface Membership {
  tenant_id: string;
  name: string;
  role: Role;
}
export interface Session {
  userId: string;
  email: string;
  name: string;
  csrfToken: string;
  sessionHash: string;
}
export function canManageStores(role: Role): boolean {
  return role === 'owner' || role === 'admin';
}
export interface Health {
  status: 'ready' | 'unavailable';
  services: Record<string, 'ready' | 'unavailable'>;
}
