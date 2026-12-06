import type { WorkspaceTrustChoice } from '@nimbalyst/collab-protocol';

export type TrustPermissionMode = 'ask' | 'allow-all' | 'bypass-all';

export interface TrustChoiceSettings {
  permissionMode: TrustPermissionMode;
  allowAllUsesClassifier: boolean;
}

const SETTINGS_BY_CHOICE: Record<WorkspaceTrustChoice, TrustChoiceSettings> = {
  'agent-verified': { permissionMode: 'bypass-all', allowAllUsesClassifier: true },
  'allow-everything': { permissionMode: 'bypass-all', allowAllUsesClassifier: false },
  'allow-edits-only': { permissionMode: 'allow-all', allowAllUsesClassifier: false },
  'ask-every-time': { permissionMode: 'ask', allowAllUsesClassifier: false },
};

export function getTrustChoiceSettings(choice: WorkspaceTrustChoice): TrustChoiceSettings {
  return SETTINGS_BY_CHOICE[choice];
}
