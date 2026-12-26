import { z } from "@/lib/zod";

const text = (max: number) => z.string().check(z.trim(), z.minLength(1), z.maxLength(max));
export const assistantSupplierInput = z.strictObject({
  name: text(120), mobile: z.optional(z.string().check(z.regex(/^[0-9]{10}$/))), address: z.optional(text(500)),
});
export const assistantExpenseInput = z.strictObject({
  title: text(160), amount: z.number().check(z.positive(), z.lte(1_000_000_000), z.refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.0001)),
  category: text(60), paymentMode: z.enum(["cash", "upi", "bank", "card", "other"]),
  status: z.enum(["paid", "pending"]), recurringInterval: z.literal("none"),
  spentAt: z.string().check(z.iso.datetime()), vendor: z.optional(text(160)), notes: z.optional(text(500)),
});
