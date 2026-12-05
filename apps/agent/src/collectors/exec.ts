// Runs one allow-listed program and returns its text output. No shell is involved: the arguments are passed as
// an array, so nothing can be interpreted. The environment is reduced to what the tools need.
import { execFile } from 'node:child_process';
import type { AllowedCommand } from './commands.js';

const MAX_OUTPUT_BYTES = 1024 * 1024;

export type RunCommand = (command: AllowedCommand) => Promise<string>;

export const runCommand: RunCommand = (command) =>
  new Promise((resolve, reject) => {
    execFile(
      command.executable,
      [...command.args],
      {
        timeout: command.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        env: {
          SystemRoot: process.env['SystemRoot'],
          PATH: process.env['PATH'],
          LC_ALL: 'C',
        },
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });

/** Runs one allow-listed program with `input` on its standard input and returns its text output (no shell). */
export type RunCommandWithInput = (
  command: AllowedCommand,
  input: string,
) => Promise<string>;

export const runCommandWithInput: RunCommandWithInput = (command, input) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      command.executable,
      [...command.args],
      {
        timeout: command.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        env: {
          SystemRoot: process.env['SystemRoot'],
          PATH: process.env['PATH'],
          LC_ALL: 'C',
        },
      },
      (error, stdout) => {
        // The error is replaced by a fixed one: its message can carry the command line.
        if (error) reject(new Error('The command failed'));
        else resolve(stdout);
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
