import { AdminOnly } from '../../../../../components/app-shell';
import { MachineSettings } from '../../../../../components/machine-settings/machine-settings';

// Agent settings of the selected machine (E8-16). Administrators only: the configuration endpoints are admin-only.
export default function MachineSettingsPage() {
  return (
    <AdminOnly>
      <MachineSettings />
    </AdminOnly>
  );
}
