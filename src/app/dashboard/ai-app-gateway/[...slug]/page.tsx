import { PackageUpgradeNotice } from '@/components/license/PackageUpgradeNotice';

// Any path under this module's dashboard folder: the module is not in this installation. A real page of the
// export wins over this catch-all; the enterprise build does not have this file.
export default function Page() {
  return <PackageUpgradeNotice feature="ai-app-gateway" reason="installation" />;
}
