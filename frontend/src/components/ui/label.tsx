"use client"

import * as React from "react"
import * as LabelPrimitive from "@radix-ui/react-label"

import { cn } from "@/lib/utils"

const FieldId = React.createContext<string | undefined>(undefined)

/**
 * Stands in for the <div> around a caption and its box, and links the two: the
 * Label inside points at the Input, Textarea, SelectTrigger or Switch inside.
 * Without it the caption is only drawn nearby, and a screen reader announces an
 * unnamed box. One box per Field; a second one names itself with `aria-label`.
 * `src/tests/unnamed-fields.test.ts` fails on a box that nothing names.
 */
function Field(props: React.ComponentProps<"div">) {
  return (
    <FieldId.Provider value={React.useId()}>
      <div {...props} />
    </FieldId.Provider>
  )
}

/** The id the surrounding Field's Label points at, unless the box names itself. */
function useFieldId(props: { "aria-label"?: string }) {
  const id = React.useContext(FieldId)
  return props["aria-label"] ? undefined : id
}

const Label = React.forwardRef<
  React.ElementRef<typeof LabelPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof LabelPrimitive.Root>
>(({ className, ...props }, ref) => (
  <LabelPrimitive.Root
    ref={ref}
    htmlFor={React.useContext(FieldId)}
    className={cn("text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70", className)}
    {...props}
  />
))
Label.displayName = LabelPrimitive.Root.displayName

export { Field, Label, useFieldId }
