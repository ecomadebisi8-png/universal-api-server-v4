/* ============================================================
   Request body validation (Zod) — field-level 400s
   ============================================================ */

import { z } from 'zod'

export const emailSchema = z.string().trim().toLowerCase().email().max(254)

export const passwordSchema = z.string().min(8).max(128)

export const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: z.string().max(100).optional(),
  // v4.8.6: optional biodata captured at signup (every field optional)
  display_name: z.string().max(120).optional(),
  age: z.coerce.number().int().min(0).max(130).optional(),
  bio: z.string().max(2000).optional(),
  location: z.string().max(200).optional(),
  occupation: z.string().max(200).optional(),
  phone: z.string().max(40).optional(),
  website: z.string().max(300).optional(),
  birthday: z.string().max(20).optional(),
  pronouns: z.string().max(40).optional(),
})

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
})

export const forgotSchema = z.object({
  email: emailSchema,
})

export const resetSchema = z.object({
  email: emailSchema,
  code: z.string().regex(/^\d{6}$/, 'code must be the 6-digit OTP'),
  new_password: passwordSchema,
})

export const changePasswordSchema = z
  .object({
    current_password: z.string().min(1).max(128),
    new_password: passwordSchema,
  })
  .refine((v) => v.new_password !== v.current_password, {
    message: 'New password must differ from the current password',
    path: ['new_password'],
  })

export const accountDeleteSchema = z.object({
  password: z.string().min(1).max(128),
})

export const adminRoleSchema = z.object({
  role: z.enum(['admin', 'user']),
})

export const adminGrantSchema = z.object({
  email: emailSchema,
  role: z.enum(['admin', 'readonly']),
})

export type ParseResult<T> = { ok: true; data: T } | { ok: false; response: Response }

/** Parse + validate a JSON body. Returns a 400 response with field issues. */
export async function parseWith<T extends z.ZodTypeAny>(
  body: unknown,
  schema: T
): Promise<ParseResult<z.infer<T>>> {
  const result = schema.safeParse(body)
  if (result.success) return { ok: true, data: result.data }
  const issues = result.error.issues.map((i) => ({
    path: i.path.join('.') || '(root)',
    message: i.message,
  }))
  return {
    ok: false,
    response: new Response(
      JSON.stringify({
        error: 'Validation failed',
        code: 'invalid_body',
        issues,
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    ),
  }
}