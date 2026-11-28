import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle,
} from './ui/alert-dialog';
import { buttonVariants } from './ui/button';

export interface RemoveTarget { editionId: number; itemId: string; label: string }

/** Removing a saved item that has a research (V0.2): the reader decides explicitly whether the research and its
 * conversation are deleted too. Deleting covers ReMail's data and the local agent session, never the original mail. */
export function RemoveSavedDialog({ target, onClose, onConfirm }: {
  target: RemoveTarget | null; onClose(): void; onConfirm(t: RemoveTarget, deleteResearch: boolean): void;
}) {
  return (
    <AlertDialog open={target !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      {target && (
        <AlertDialogContent data-testid="remove-saved-dialog">
          <AlertDialogTitle>Odebrat z Uloženo na později?</AlertDialogTitle>
          <AlertDialogDescription>
            K položce „{target.label}“ existuje rešerše. Můžete ji ponechat (zůstane dostupná, dokud je dostupné vydání),
            nebo ji smazat i s celou navazující konverzací. Smazání nelze vrátit; týká se dat ReMailu a lokální session
            agenta, ne původní pošty ani dat u poskytovatele modelu.
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>Zrušit</AlertDialogCancel>
            <AlertDialogAction className={buttonVariants({ variant: 'outline' })} onClick={() => onConfirm(target, false)}>
              Odebrat, rešerši ponechat
            </AlertDialogAction>
            <AlertDialogAction onClick={() => onConfirm(target, true)}>Odebrat a smazat rešerši</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  );
}
