import { z } from 'zod';

/**
 * Lightweight Zod request body validation middleware.
 * Uses passthrough() so existing optional frontend fields are never silently broken.
 */
export function validateBody(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const firstIssue = result.error.issues[0];
      return res.status(400).json({
        success: false,
        message: firstIssue
          ? `${firstIssue.path.join('.') || 'body'}: ${firstIssue.message}`
          : 'Invalid request payload',
      });
    }
    req.body = result.data;
    next();
  };
}

export const loginSchema = z.object({
  phone: z.union([z.string(), z.number()]).transform((v) => String(v).trim()).refine((v) => v.length >= 7, 'Valid phone number required'),
  password: z.string().min(1, 'Password is required'),
});

export const customerCreateSchema = z.object({
  name: z.string().trim().min(1, 'Customer name is required').max(120),
  mobile: z.union([z.string(), z.number()]).transform((v) => String(v).trim()).refine((v) => v.length >= 7, 'Valid mobile number required'),
}).passthrough();

export const expenseCreateSchema = z.object({
  date: z.string().min(8, 'Valid date is required'),
  amount: z.coerce.number().finite().positive('Amount must be greater than 0'),
  description: z.string().trim().min(1, 'Description is required').max(300),
}).passthrough();
