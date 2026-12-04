import { describe, expect, it } from '@rstest/core';
import { decideModelConfigFromIntentConfig } from '../../../src/env/parse-model-config';

const baseConfig = {
  MIDSCENE_MODEL_NAME: 'default-model',
  MIDSCENE_MODEL_BASE_URL: 'https://api.example.com',
  MIDSCENE_MODEL_API_KEY: 'base-key',
  MIDSCENE_INSIGHT_MODEL_NAME: 'insight-model',
  MIDSCENE_INSIGHT_MODEL_BASE_URL: 'https://insight.example.com',
  MIDSCENE_INSIGHT_MODEL_API_KEY: 'insight-key',
};

describe('decideModelConfigFromIntentConfig', () => {
  it.each([
    ['codely-vl', undefined, 'glm-v'],
    ['codely-vl', 'tencent-hy', 'glm-v'],
    ['codely-hy4-flash', 'codely-vl', 'tencent-hy'],
    ['codely-hy4-flash', 'glm-v', 'tencent-hy'],
    ['other-codely-model', 'qwen3', 'qwen3'],
  ])(
    'resolves the Codely model %s with configured family %s',
    (modelName, family, expected) => {
      const result = decideModelConfigFromIntentConfig('default', {
        MIDSCENE_MODEL_BASE_URL: 'codely://acp',
        MIDSCENE_MODEL_NAME: modelName,
        MIDSCENE_MODEL_FAMILY: family,
      });
      expect(result).toMatchObject({
        modelName,
        modelFamily: expected,
        openaiBaseURL: 'codely://acp',
      });
      expect(result?.openaiApiKey).toBeUndefined();
    },
  );

  it('resolves the family of a dedicated Codely locate model', () => {
    const result = decideModelConfigFromIntentConfig('locate', {
      MIDSCENE_LOCATE_MODEL_BASE_URL: 'codely://acp',
      MIDSCENE_LOCATE_MODEL_NAME: 'codely-hy4-flash',
    });
    expect(result?.modelFamily).toBe('tencent-hy');
  });

  it('keeps the configured family when an HTTP model uses the same name', () => {
    const result = decideModelConfigFromIntentConfig('default', {
      MIDSCENE_MODEL_BASE_URL: 'https://api.example.com',
      MIDSCENE_MODEL_NAME: 'codely-hy4-flash',
      MIDSCENE_MODEL_FAMILY: 'qwen3',
    });
    expect(result?.modelFamily).toBe('qwen3');
  });

  it('returns undefined when model name missing', () => {
    expect(decideModelConfigFromIntentConfig('insight', {})).toBeUndefined();
  });

  it('parses intent specific config', () => {
    const result = decideModelConfigFromIntentConfig('insight', baseConfig)!;
    expect(result.intent).toBe('insight');
    expect(result.slot).toBe('insight');
    expect(result.modelName).toBe('insight-model');
    expect(result.openaiApiKey).toBe('insight-key');
    expect(result.openaiBaseURL).toBe('https://insight.example.com');
  });

  it('falls back to default config when intent specific config missing', () => {
    const result = decideModelConfigFromIntentConfig('planning', baseConfig);
    expect(result).toBeUndefined();
  });
});
