'use client';

// A secret that the server shows exactly once (E8-17): an enrollment token or a new agent credential. It lives only in
// this component's props: it is never written to storage, the URL, the data cache or a log, and it is gone when the
// admin dismisses it or leaves the page. Copying uses the clipboard; if that is refused, the text is selected to copy by hand.
import { useState } from 'react';
import styles from './admin.module.css';

export function SecretOnce({
  label,
  secret,
  note,
  onDismiss,
}: {
  label: string;
  secret: string;
  note: string;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState<'yes' | 'no' | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied('yes');
    } catch {
      setCopied('no');
    }
  };

  return (
    <section className={styles.secret}>
      <h3>{label}</h3>
      <p role="status">
        <strong>Shown only once.</strong> {note}
      </p>
      <input
        readOnly
        value={secret}
        aria-label={label}
        className={styles.secretValue}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div className={styles.actions}>
        <button type="button" onClick={() => void copy()}>
          Copy
        </button>
        <button type="button" onClick={onDismiss}>
          I have saved it
        </button>
      </div>
      {copied === 'yes' ? <p role="status">Copied to the clipboard.</p> : null}
      {copied === 'no' ? (
        <p role="status">
          The browser did not allow copying. Select the text above and copy it
          by hand.
        </p>
      ) : null}
    </section>
  );
}
