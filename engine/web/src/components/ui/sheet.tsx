import * as React from 'react';
import * as SheetPrimitive from '@radix-ui/react-dialog';
import { cn } from '@/lib/utils';
import { useScrollLock } from '@/hooks/useScrollLock';
import { useReturnFocus } from '@/hooks/useReturnFocus';

// shadcn/ui Sheet (right side), sized and styled as the K3/4 source panel (#panel).
export const Sheet = SheetPrimitive.Root;

// Plain overlay instead of SheetPrimitive.Overlay: see useScrollLock (CSP).
function Overlay() {
  useScrollLock();
  return <div data-slot="sheet-overlay" aria-hidden="true" className="fixed inset-0 z-30 bg-black/10" />;
}

export function SheetContent({ className, children, onCloseAutoFocus, ...props }: React.ComponentProps<typeof SheetPrimitive.Content>) {
  const returnFocus = useReturnFocus(onCloseAutoFocus);
  return (
    <SheetPrimitive.Portal>
      <Overlay />
      <SheetPrimitive.Content data-slot="sheet-content" onCloseAutoFocus={returnFocus}
        className={cn('fixed inset-y-0 right-0 z-30 w-[min(720px,100%)] overflow-auto border-l border-border bg-card px-[22px] py-5 text-card-foreground shadow-[-8px_0_30px_var(--shadow)] outline-none', className)}
        {...props}>
        <SheetPrimitive.Close aria-label="Zavřít" className="close-x float-right text-xl leading-none">×</SheetPrimitive.Close>
        {children}
      </SheetPrimitive.Content>
    </SheetPrimitive.Portal>
  );
}
export function SheetTitle({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Title>) {
  // Serif like the dialog title: a panel title is a message subject or an item headline (The Serif Means News Rule).
  return <SheetPrimitive.Title data-slot="sheet-title" className={cn('mt-1.5 mb-1 pr-6 font-serif text-[21px] leading-tight font-normal', className)} {...props} />;
}
export function SheetDescription({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return <SheetPrimitive.Description data-slot="sheet-description" className={cn('meta m-0', className)} {...props} />;
}
