/**
 * Unit tests - the knowledge base screening schemas of openapi.yaml.
 *
 * `shapeProblems` folds `allOf` parts into one object, so it cannot see the defect a JSON Schema validator does: an
 * `allOf` over a closed (`additionalProperties: false`) base refuses every property the base does not declare, i.e.
 * `onViolation` on the retrieval stage. The stages are therefore checked for being closed objects
 * that declare every property themselves, and against the configurations the API accepts.
 */

import { describe, expect, it } from 'vitest';
import { componentSchema, shapeProblems } from '../helpers/openapiShape';

describe('RagSafetyConfig in openapi.yaml', () => {
  it('declares each stage as one closed object, never as an allOf over a closed base', () => {
    for (const name of ['RagSafetyStage', 'RagRetrievalSafetyStage', 'RagSafetyConfig']) {
      const schema = componentSchema(name);
      expect(schema.allOf, name).toBeUndefined();
      expect(schema.additionalProperties, name).toBe(false);
    }
    expect(Object.keys(componentSchema('RagRetrievalSafetyStage').properties).sort())
      .toEqual(['guardrailKey', 'onViolation', 'piiAction', 'piiPolicyKey']);
    expect(componentSchema('RagSafetyStage').properties.onViolation).toBeUndefined();
  });

  it('accepts the configurations the API accepts, both onViolation values included', () => {
    for (const onViolation of ['drop', 'fail']) {
      expect(shapeProblems({ retrieval: { guardrailKey: 'shield', onViolation } }, 'RagSafetyConfig', { strict: true })).toEqual([]);
    }
    expect(shapeProblems({
      ingest: { piiPolicyKey: 'kvkk', piiAction: 'mask' },
      query: { piiPolicyKey: 'kvkk', guardrailKey: 'shield' },
      retrieval: { piiPolicyKey: 'kvkk', piiAction: 'block', guardrailKey: 'shield', onViolation: 'drop' },
    }, 'RagSafetyConfig', { strict: true })).toEqual([]);
  });

  it('refuses what the API refuses: unknown settings, onViolation outside retrieval, unknown values', () => {
    expect(shapeProblems({ retrieval: { guardrailKey: 'shield', onFail: 'drop' } }, 'RagSafetyConfig', { strict: true })).not.toEqual([]);
    expect(shapeProblems({ query: { guardrailKey: 'shield', onViolation: 'drop' } }, 'RagSafetyConfig', { strict: true })).not.toEqual([]);
    expect(shapeProblems({ retrieval: { onViolation: 'ignore' } }, 'RagSafetyConfig', { strict: true })).not.toEqual([]);
    expect(shapeProblems({ ingest: { piiAction: 'tokenize' } }, 'RagSafetyConfig', { strict: true })).not.toEqual([]);
    expect(shapeProblems({ indexing: {} }, 'RagSafetyConfig', { strict: true })).not.toEqual([]);
  });
});
