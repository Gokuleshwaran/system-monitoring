import type { ReactNode } from 'react';
import { MachineScope } from '../../../../components/machine-scope/machine-scope';
import { MachineTabs } from '../../../../components/machine-scope/machine-tabs';

// Every page of one machine (E8-7). The scope validates the address and loads the machine once for all of them; the
// tabs are inside it, so they only appear for a machine that exists.
export default function MachineLayout({ children }: { children: ReactNode }) {
  return (
    <MachineScope>
      <MachineTabs />
      {children}
    </MachineScope>
  );
}
