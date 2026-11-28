import * as React from 'react';
import * as AlertDialogPrimitive from '@radix-ui/react-alert-dialog';
import { cn } from '@/lib/utils';
import { buttonVariants } from './button';
import { useScrollLock } from '@/hooks/useScrollLock';
import { useReturnFocus } from '@/hooks/useReturnFocus';

export const AlertDialog = AlertDialogPrimitive.Root;
export const AlertDialogTrigger = AlertDialogPrimitive.Trigger;

// Plain overlay instead of AlertDialogPrimitive.Overlay: see useScrollLock (CSP).
function Overlay() {
  useScrollLock();
  return <div aria-hidden="true" className="fixed inset-0 z-40 bg-black/30" />;
}

export function AlertDialogContent({ className, onCloseAutoFocus, ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Content>) {
  const returnFocus = useReturnFocus(onCloseAutoFocus);
  return (
    <AlertDialogPrimitive.Portal>
      <Overlay />
      <AlertDialogPrimitive.Content data-slot="alert-dialog-content" onCloseAutoFocus={returnFocus}
        className={cn('fixed top-1/2 left-1/2 z-50 grid w-[min(480px,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 gap-3 border border-border bg-card p-5 text-card-foreground shadow-[0_8px_30px_var(--shadow)]', className)}
        {...props} />
    </AlertDialogPrimitive.Portal>
  );
}
export function AlertDialogTitle({ className, ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return <AlertDialogPrimitive.Title className={cn('m-0 font-serif text-[21px] leading-tight font-normal', className)} {...props} />;
}
export function AlertDialogDescription({ className, ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return <AlertDialogPrimitive.Description className={cn('m-0 text-sm', className)} {...props} />;
}
export function AlertDialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('flex flex-wrap justify-end gap-2', className)} {...props} />;
}
export function AlertDialogCancel({ className, ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Cancel>) {
  return <AlertDialogPrimitive.Cancel className={cn(buttonVariants({ variant: 'outline' }), className)} {...props} />;
}
export function AlertDialogAction({ className, ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Action>) {
  return <AlertDialogPrimitive.Action className={cn(buttonVariants({ variant: 'default' }), className)} {...props} />;
}
