// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './confirm-dialog';
import { SecretOnce } from './secret-once';
import { useCursorPaging } from './use-cursor-paging';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SecretOnce', () => {
  function show(dismiss = vi.fn()) {
    render(
      <SecretOnce
        label="Enrollment token"
        secret="smdt_example"
        note="Keep it safe."
        onDismiss={dismiss}
      />,
    );
    return dismiss;
  }

  it('copies the secret and says so', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await screen.findByText('Copied to the clipboard.');
    expect(writeText).toHaveBeenCalledWith('smdt_example');
  });

  it('tells the admin to copy by hand when the browser refuses', async () => {
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await screen.findByText(/did not allow copying/);
  });

  it('is dismissed by the admin and offers the value read-only', () => {
    const dismiss = show();
    const field = screen.getByLabelText('Enrollment token') as HTMLInputElement;
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe('smdt_example');
    fireEvent.click(screen.getByRole('button', { name: 'I have saved it' }));
    expect(dismiss).toHaveBeenCalledOnce();
  });
});

describe('ConfirmDialog', () => {
  it('runs the action only on confirm and shows a failure inside the dialog', async () => {
    const onConfirm = vi.fn().mockRejectedValue(new Error('boom'));
    const onClose = vi.fn();
    render(
      <ConfirmDialog
        title="Revoke?"
        confirmLabel="Revoke"
        onConfirm={onConfirm}
        onClose={onClose}
      >
        <p>This cannot be undone.</p>
      </ConfirmDialog>,
    );
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await screen.findByRole('alert');
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Cancel and on the Escape key, but not while working', async () => {
    let finish: () => void = () => undefined;
    const onConfirm = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const onClose = vi.fn();
    render(
      <ConfirmDialog
        title="Rotate?"
        confirmLabel="Rotate"
        onConfirm={onConfirm}
        onClose={onClose}
      >
        <p>Sure?</p>
      </ConfirmDialog>,
    );
    const dialog = document.querySelector('dialog');
    if (!dialog) throw new Error('no dialog');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }));
    await screen.findByRole('button', { name: 'Working…' });
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());
  });
});

describe('useCursorPaging', () => {
  it('stacks cursors, goes back and resets when the filters change', () => {
    const { result, rerender } = renderHook(({ key }) => useCursorPaging(key), {
      initialProps: { key: 'a' },
    });
    expect(result.current.page).toBe(1);
    expect(result.current.onPrevious).toBeNull();
    expect(result.current.next(null)).toBeNull();

    act(() => result.current.next('c2')?.());
    expect(result.current.page).toBe(2);
    expect(result.current.cursor).toBe('c2');
    act(() => result.current.next('c3')?.());
    expect(result.current.cursor).toBe('c3');
    act(() => result.current.onPrevious?.());
    expect(result.current.cursor).toBe('c2');

    rerender({ key: 'b' });
    expect(result.current.page).toBe(1);
    expect(result.current.cursor).toBeUndefined();
  });
});
