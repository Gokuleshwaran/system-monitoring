'use client';

import { useSelectedMachine } from '../../../../components/machine-scope/machine-scope';

// A placeholder until the machine overview (E8-8, SMD-99) replaces it.
export default function MachinePage() {
  const { ip, machine } = useSelectedMachine();
  return (
    <h1>
      {ip}
      {machine.hostname ? ` (${machine.hostname})` : ''}
    </h1>
  );
}
