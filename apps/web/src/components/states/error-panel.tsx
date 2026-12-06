// A failed request: what failed, the server's message, the request id to quote to an administrator, and a retry.
import styles from './states.module.css';

export function ErrorPanel({
  title,
  error,
  onRetry,
}: {
  /** What could not be done ("Could not load the machine list"). */
  title: string;
  error: { message: string; requestId?: string | undefined };
  onRetry?: () => void;
}) {
  return (
    <div role="alert" className={styles.error}>
      <h3>{title}</h3>
      <p>{error.message}</p>
      {error.requestId ? (
        <p>
          Request id:{' '}
          <span className={styles.requestId}>{error.requestId}</span>
        </p>
      ) : null}
      {onRetry ? (
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}
