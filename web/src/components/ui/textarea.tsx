import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-12 w-full rounded-md border border-field bg-surface-sheet px-3 py-1.5 text-sm text-foreground transition-[color,box-shadow,border-color] outline-none selection:bg-primary selection:text-primary-foreground hover:border-field-hover placeholder:text-muted-soft focus-visible:ring-0 disabled:cursor-not-allowed disabled:opacity-(--opacity-disabled) aria-invalid:border-destructive",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
