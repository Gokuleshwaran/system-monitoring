'use client';

// A confirmation before an action that is hard to undo (E8-17): a native `<dialog>` opened as a modal, so focus stays
// inside it and Escape cancels. Where the browser (or the test DOM) has no `showModal`, it is shown as a plain open
// dialog. The action runs only on the confirm button, and its failure is shown inside the dialog with the request id.
import { useEffect, useRef, useState } from 'react';
import { failureText } from './failure';
import styles from './admin.module.css';

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  children: React.ReactNode;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }, []);

  const confirm = async () => {
    setPending(true);
    setFailure(null);
    try {
      await onConfirm();
    } catch (error) {
      setFailure(failureText('Could not complete the action', error));
      setPending(false);
    }
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby="confirm-title"
      className={styles.dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onClose();
      }}
    >
      <h2 id="confirm-title">{title}</h2>
      {children}
      {failure ? (
        <p role="alert" className={styles.error}>
          {failure}
        </p>
      ) : null}
      <div className={styles.actions}>
        <button type="button" disabled={pending} onClick={onClose}>
          Cancel
        </button>
        <button type="button" disabled={pending} onClick={() => void confirm()}>
          {pending ? 'Working…' : confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
