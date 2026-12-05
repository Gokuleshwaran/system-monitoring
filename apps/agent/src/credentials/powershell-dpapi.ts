// DPAPI through the allow-listed one-shot PowerShell (E6-8). The data goes in on standard input as base64 and comes
// out as base64; nothing secret is ever an argument. Windows PowerShell may print progress records around its output,
// so only the first line that is pure base64 is taken.
import { dpapiCommand, icaclsRestrictCommand } from '../collectors/commands.js';
import { runCommand, runCommandWithInput } from '../collectors/exec.js';
import type { RunCommand, RunCommandWithInput } from '../collectors/exec.js';
import type { Dpapi, RestrictDirectory } from './windows-store.js';

const BASE64_LINE = /^[A-Za-z0-9+/]+={0,2}$/;

function firstBase64Line(output: string): string {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    // Anything after a CLIXML marker on the same line is progress noise.
    const cut = trimmed.includes('<')
      ? trimmed.slice(0, trimmed.indexOf('<'))
      : trimmed;
    if (cut.length > 0 && BASE64_LINE.test(cut)) return cut;
  }
  throw new Error('No data in the output');
}

export function createPowerShellDpapi(
  run: RunCommandWithInput = runCommandWithInput,
): Dpapi {
  return {
    async protect(plain) {
      const input = Buffer.from(plain, 'utf8').toString('base64');
      return firstBase64Line(await run(dpapiCommand('protect'), input));
    },
    async unprotect(protectedBase64) {
      const out = firstBase64Line(
        await run(dpapiCommand('unprotect'), protectedBase64),
      );
      return Buffer.from(out, 'base64').toString('utf8');
    },
  };
}

export function createIcaclsRestrict(
  run: RunCommand = runCommand,
): RestrictDirectory {
  return async (directory) => {
    await run(icaclsRestrictCommand(directory));
  };
}
