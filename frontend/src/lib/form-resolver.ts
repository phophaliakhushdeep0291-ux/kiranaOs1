import { zodResolver } from "@hookform/resolvers/zod";
import type { FieldValues, Resolver } from "react-hook-form";
import type { z } from "@/lib/zod";

/**
 * zodResolver for a form whose fields are typed by what the schema returns.
 *
 * A number box holds text until it is validated, so the schema's input type for
 * a coerced field is `unknown`, and a field with a default is optional there.
 * These forms give every field a defaultValue and read it back as its final
 * type, which is what the cast states.
 */
export function formResolver<Output extends FieldValues>(schema: z.ZodMiniType<Output, FieldValues>): Resolver<Output, unknown, Output> {
  return zodResolver(schema) as unknown as Resolver<Output, unknown, Output>;
}
