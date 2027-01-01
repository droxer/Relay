import { Switch as SwitchPrimitive } from "@base-ui/react/switch"

import { cn } from "@/lib/utils"

function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        /* Geometry is exact on the 4px grid: a 36px track with 2px padding
           leaves a 32px content box, so a 16px thumb travels exactly 16px
           (translate-x-4) and sits flush at both ends. An inset error ring preserves this travel. */
        "cursor-pointer group/switch relative inline-flex h-5 w-9 shrink-0 items-center rounded-full bg-(--control-track) p-0.5 transition-[background-color,box-shadow] outline-none data-unchecked:hover:bg-field-hover after:absolute after:-inset-x-1 after:-inset-y-3 data-checked:bg-[var(--action)] data-disabled:cursor-not-allowed data-disabled:opacity-(--opacity-disabled) aria-invalid:inset-ring aria-invalid:inset-ring-destructive",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        /* No shadow-sm — the thumb separates from the track by its fill step,
           like every other plane in the flat system. */
        className="pointer-events-none block size-4 rounded-full bg-primary-foreground transition-transform data-checked:translate-x-4 data-unchecked:translate-x-0"
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
