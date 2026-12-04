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
