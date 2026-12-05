// The arguments of `agent enroll` (E6-9). The token is NEVER an argument: a value on the command line lands in the
// shell history and in the process list. The only inputs are `--token-file <path>`, `--token-stdin`, or (with
// neither) a hidden prompt; `--replace` allows enrolling a host that already holds a credential.
import type { TokenSource } from './token-input.js';

export type EnrollArgs =
  | {
      readonly ok: true;
      readonly source: TokenSource;
      readonly replace: boolean;
    }
  | { readonly ok: false; readonly message: string };

export const ENROLL_USAGE =
  'usage: agent enroll [--token-file PATH | --token-stdin] [--replace]   (the token is never a command-line value)';

export function parseEnrollArgs(args: readonly string[]): EnrollArgs {
  let source: TokenSource = { kind: 'prompt' };
  let chosen = false;
  let replace = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '--replace') {
      replace = true;
    } else if (arg === '--token-stdin') {
      if (chosen) return { ok: false, message: 'Choose one token source' };
      source = { kind: 'stdin' };
      chosen = true;
    } else if (arg === '--token-file') {
      const path = args[i + 1];
      if (chosen) return { ok: false, message: 'Choose one token source' };
      if (path === undefined || path.startsWith('--') || path === '') {
        return { ok: false, message: '--token-file needs a path' };
      }
      source = { kind: 'file', path };
      chosen = true;
      i += 1;
    } else if (/^--token(=|$)/.test(arg) || /^smdt_/.test(arg)) {
      // Never echo the value: it may be the token itself.
      return {
        ok: false,
        message:
          'A token must not be given on the command line (it would stay in the shell history). Use --token-file, --token-stdin or the prompt.',
      };
    } else {
      return { ok: false, message: 'Unknown argument' };
    }
  }
  return { ok: true, source, replace };
}
