import { describe, expect, it } from "vitest";
import { loginSchema } from "@/features/core/auth/form-schemas";
import { productFormSchema } from "@/features/core/products/pages/product-form-state";
import { formResolver } from "@/lib/form-resolver";
import { billCreationSchema, customerCreationSchema } from "@/lib/validation/schemas";

const options = { fields: {}, shouldUseNativeValidation: false } as never;

/*
 * A resolver that does not recognise zod's error throws instead of reporting it,
 * so the form does nothing when Save is pressed. That is what the 3.x resolver
 * does with zod 4, and neither typecheck nor a schema test notices.
 */
describe("form validation reaches the form", () => {
  it("returns field errors with the schema's own words", async () => {
    const result = await formResolver(loginSchema)({ identifier: "", password: "" }, undefined, options);
    expect(result.errors.identifier?.message).toBe("auth.identifierRequired");
    expect(result.errors.password?.message).toBe("auth.passwordRequired");
  });

  it("turns typed number boxes into numbers and fills the defaults", async () => {
    const result = await formResolver(productFormSchema)({ name: " Rice ", sellingPrice: "52.5" } as never, undefined, options);
    expect(result.errors).toEqual({});
    expect(result.values).toMatchObject({ name: "Rice", sellingPrice: 52.5, category: "general", packSizeValue: 1 });
  });

  it("still words the rules that have no message of their own", () => {
    const missing = customerCreationSchema.safeParse({});
    expect(missing.error?.issues[0]?.message).toBe("Required");
    const noChoice = billCreationSchema.safeParse({ items: [] });
    expect(noChoice.error?.issues.find((issue) => issue.path[0] === "billType")?.message).toBe("Required");
    // The compact build says only "Invalid input" unless a locale is loaded.
    const long = customerCreationSchema.safeParse({ name: "x".repeat(121) });
    expect(long.error?.issues[0]?.message).toMatch(/120/);
  });
});
