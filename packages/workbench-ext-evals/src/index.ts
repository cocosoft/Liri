/**
 * T10 first-party extension pilot manifest: wb-evals.
 * Keep UI/nav descriptors in the extension package; host only validates and loads on demand.
 */
import type { WorkbenchExtensionManifest } from '@openliri/workbench-sdk';

export const WB_EVALS_EXTENSION_ID = 'openliri.wb-evals';

export const WB_EVALS_MANIFEST: WorkbenchExtensionManifest = {
  manifestVersion: 1,
  id: WB_EVALS_EXTENSION_ID,
  name: '消融评测',
  version: '1.0.0',
  moduleId: 'ext.openliri.wb-evals',
  workbench: {
    group: 'modules',
    nav: {
      label: { default: '消融评测', zh: '消融评测', en: 'Evals' },
      icon: 'dashboard',
      order: 40,
      description: {
        default: 'Ablation evaluation reports',
        zh: '消融评测报告',
        en: 'Ablation evaluation reports',
      },
    },
    ui: {
      mode: 'declarative',
      apiVersion: 1,
      schema: {
        title: '消融评测',
        type: 'table',
        columns: ['name', 'status', 'score'],
        rows: [],
      },
    },
  },
  capabilities: ['workbench.ui'],
  permissions: [],
};

export default WB_EVALS_MANIFEST;
