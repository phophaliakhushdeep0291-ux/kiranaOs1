import { z } from "zod";
import { editSchema } from "../../utils/validationSchemas.js";

export const createExpenseSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(160),
  clientExpenseId: z.string().trim().min(8).max(160).optional(),
  locationId: z.string().min(1).optional(),
  title: z.string().min(1).max(160),
  amount: z.coerce.number().finite().nonnegative(),
  category: z.string().min(1).max(60).default("general"),
  paymentMode: z.enum(["cash", "upi", "bank", "card", "other"]).default("cash"),
  vendor: z.string().max(160).optional(),
  status: z.enum(["paid", "pending"]).default("paid"),
  recurringInterval: z.enum(["none", "daily", "weekly", "monthly"]).default("none"),
  nextDueOn: z.string().optional(),
  notes: z.string().max(500).optional(),
  spentAt: z.string().optional(),
});

export const updateExpenseSchema = editSchema(
  createExpenseSchema.omit({ idempotencyKey: true, clientExpenseId: true }),
);

export const expenseQuerySchema = z.object({
  locationId: z.string().optional(),
  category: z.string().optional(),
  status: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  search: z.string().optional(),
});
