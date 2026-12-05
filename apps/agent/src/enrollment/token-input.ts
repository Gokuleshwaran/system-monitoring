// How the one-time enrollment token reaches the agent (E6-9, docs/security/enrollment-credentials-design.md 4.4).
// It is NEVER a command-line value (the shell history and the process list would keep it). It comes from an
// interactive prompt that does not echo, from a file the agent refuses if group or others can read it, or from
// standard input. It is held as a `SecretString`, never written to disk or logs, and forgotten after use.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { SecretString } from '../transport/credentials.js';

export type TokenSource =
  | { readonly kind: 'prompt' }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'stdin' };

export type TokenInputErrorCode =
  'invalid_token' | 'insecure_file' | 'unreadable' | 'no_terminal';

/** A fixed message: never the token, never part of it. */
export class TokenInputError extends Error {
  constructor(
    readonly code: TokenInputErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TokenInputError';
  }
}

const TOKEN_SHAPE = /^smdt_[A-Za-z0-9_-]{43}$/;
const MAX_INPUT_BYTES = 1024;

/** A terminal that can be read without echo; `readable` is stdin. */
export interface TokenTerminal {
  readonly isTTY: boolean;
  setRawMode(enabled: boolean): void;
  on(event: 'data', listener: (chunk: Buffer) => void): void;
  off(event: 'data', listener: (chunk: Buffer) => void): void;
  resume(): void;
  pause(): void;
}

export interface TokenInputDeps {
  /** Standard input as a terminal (for the prompt). */
  readonly terminal: TokenTerminal;
  /** Standard input as a stream (for `--token-stdin`). */
  readonly stdin: AsyncIterable<Buffer | string> & { readonly isTTY?: boolean };
  /** Where the prompt text goes (standard error). */
  readonly write: (text: string) => void;
  readonly platform?: NodeJS.Platform;
  /** The running user, for the ownership check of a token file; defaults to the real one. */
  readonly uid?: number | undefined;
}

function validate(text: string): SecretString {
  const token = text.trim();
  if (!TOKEN_SHAPE.test(token)) {
    // The text is not echoed, not even its length or prefix.
    throw new TokenInputError(
      'invalid_token',
      'That is not an enrollment token (it starts with smdt_ and is 48 characters long)',
    );
  }
  return new SecretString(token);
}

async function readFileToken(
  path: string,
  deps: TokenInputDeps,
): Promise<SecretString> {
  const platform = deps.platform ?? process.platform;
  let handle;
  try {
    handle = await open(
      path,
      platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ELOOP') {
      throw new TokenInputError('insecure_file', `${path} is a symbolic link`);
    }
    throw new TokenInputError('unreadable', `${path} cannot be read`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new TokenInputError(
        'insecure_file',
        `${path} is not a regular file`,
      );
    }
    if (platform !== 'win32') {
      const uid = deps.uid ?? process.getuid?.();
      if (uid !== undefined && info.uid !== uid) {
        throw new TokenInputError(
          'insecure_file',
          `${path} is owned by another user`,
        );
      }
      if ((info.mode & 0o077) !== 0) {
        throw new TokenInputError(
          'insecure_file',
          `${path} can be read by group or others: set mode 0600`,
        );
      }
    }
    if (info.size > MAX_INPUT_BYTES) {
      throw new TokenInputError(
        'invalid_token',
        `${path} is not an enrollment token file`,
      );
    }
    return validate(await handle.readFile({ encoding: 'utf8' }));
  } finally {
    await handle.close();
  }
}

async function readStdinToken(deps: TokenInputDeps): Promise<SecretString> {
  if (deps.stdin.isTTY === true) {
    throw new TokenInputError(
      'no_terminal',
      'Standard input is a terminal: pipe the token in, or leave out --token-stdin to be prompted',
    );
  }
  let text = '';
  for await (const chunk of deps.stdin) {
    text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (text.length > MAX_INPUT_BYTES) {
      throw new TokenInputError(
        'invalid_token',
        'The input is not an enrollment token',
      );
    }
  }
  return validate(text);
}

function readPromptToken(deps: TokenInputDeps): Promise<SecretString> {
  const { terminal } = deps;
  if (!terminal.isTTY) {
    return Promise.reject(
      new TokenInputError(
        'no_terminal',
        'There is no terminal to prompt on: use --token-file or --token-stdin',
      ),
    );
  }
  return new Promise<SecretString>((resolve, reject) => {
    let typed = '';
    deps.write('Enrollment token (input is hidden): ');
    terminal.setRawMode(true);
    terminal.resume();
    const finish = (action: () => void): void => {
      terminal.off('data', onData);
      terminal.setRawMode(false);
      terminal.pause();
      deps.write('\n');
      action();
    };
    const onData = (chunk: Buffer): void => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003' || char === '\u0004') {
          // Ctrl+C or Ctrl+D: cancelled.
          finish(() => reject(new TokenInputError('unreadable', 'Cancelled')));
          return;
        }
        if (char === '\r' || char === '\n') {
          finish(() => {
            try {
              resolve(validate(typed));
            } catch (error) {
              reject(error as Error);
            }
          });
          return;
        }
        if (char === '\u007f' || char === '\b') {
          typed = typed.slice(0, -1);
        } else if (typed.length < MAX_INPUT_BYTES) {
          typed += char;
        }
      }
    };
    terminal.on('data', onData);
  });
}

/** Reads the token from the chosen source and validates its shape. Throws `TokenInputError`. */
export function readEnrollmentToken(
  source: TokenSource,
  deps: TokenInputDeps,
): Promise<SecretString> {
  switch (source.kind) {
    case 'file':
      return readFileToken(source.path, deps);
    case 'stdin':
      return readStdinToken(deps);
    case 'prompt':
      return readPromptToken(deps);
  }
}
