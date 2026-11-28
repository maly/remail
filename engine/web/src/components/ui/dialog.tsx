import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { cn } from '@/lib/utils';
import { useScrollLock } from '@/hooks/useScrollLock';
import { useReturnFocus } from '@/hooks/useReturnFocus';

export const Dialog = DialogPrimitive.Root;
export const DialogClose = DialogPrimitive.Close;

function Overlay({ className }: { className: string }) {
  useScrollLock();
  return <div data-slot="dialog-overlay" aria-hidden="true" className={className} />;
}

export function DialogContent({ className, children, onCloseAutoFocus, ...props }: React.ComponentProps<typeof DialogPrimitive.Content>) {
  const returnFocus = useReturnFocus(onCloseAutoFocus);
  return (
    <DialogPrimitive.Portal>
      <Overlay className="fixed inset-0 z-40 bg-black/25" />
      <DialogPrimitive.Content data-slot="dialog-content" onCloseAutoFocus={returnFocus}
        className={cn('fixed top-1/2 left-1/2 z-50 grid max-h-[90vh] w-[min(520px,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-auto border border-border bg-card p-5 text-card-foreground shadow-[0_8px_30px_var(--shadow)]', className)}
        {...props}>
        {children}
        <DialogPrimitive.Close aria-label="Zavřít"
          className="close-x absolute top-3 right-4 text-xl leading-none text-muted-foreground hover:text-foreground">×</DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="dialog-title"
    className={cn('m-0 pr-6 font-serif text-[21px] leading-tight font-normal', className)} {...props} />;
}
export function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description data-slot="dialog-description"
    className={cn('m-0 text-xs text-muted-foreground', className)} {...props} />;
}
export function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="dialog-footer" className={cn('flex flex-wrap justify-end gap-2', className)} {...props} />;
}
