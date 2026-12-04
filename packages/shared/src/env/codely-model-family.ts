import type { TModelFamily } from './types';

export function resolveCodelyModelFamily(
  baseURL?: string,
  modelName?: string,
): TModelFamily | undefined {
  if (baseURL?.trim().toLowerCase() !== 'codely://acp') return undefined;

  switch (modelName) {
    case 'codely-vl':
      return 'glm-v';
    case 'codely-hy4-flash':
      return 'tencent-hy';
    default:
      return undefined;
  }
}
