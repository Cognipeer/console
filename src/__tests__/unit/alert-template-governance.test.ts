/**
 * The Governance alert templates (the starter rules Governance used to offer on its own Rules screen): valid rules on
 * the Governance metrics, never in the default set, and part of the catalog only where the enterprise collector exists.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(),
  getTenantDatabase: vi.fn(),
  runWithTenantScope: vi.fn(),
}));
vi.mock('@/lib/email/mailer', () => ({ sendEmail: vi.fn() }));

import { validateRuleInput } from '@/lib/services/alerts/alertService';
import {
  activeTemplates,
  ALERT_TEMPLATES,
  DEFAULT_ALERT_TEMPLATE_KEYS,
  GOVERNANCE_ALERT_TEMPLATES,
  getAlertTemplate,
  templateRuleInput,
} from '@/lib/services/alerts/alertTemplates';
import { ALERT_MODULE_METRICS, getMetricDef } from '@/lib/services/alerts/metricCatalog';
import { getCollectorForMetric } from '@/lib/services/alerts/metrics';

describe('the Governance alert templates', () => {
  it.each(GOVERNANCE_ALERT_TEMPLATES.map((def) => [def.key, def] as const))('%s: a valid rule on a Governance metric', (_key, def) => {
    expect(def.module).toBe('governance');
    expect(getMetricDef(def.metric)?.module).toBe('governance');
    expect(ALERT_MODULE_METRICS.governance).toContain(def.metric);
    const rule = validateRuleInput(templateRuleInput(def), { mode: 'create' });
    expect(rule).toMatchObject({ module: 'governance', metric: def.metric, enabled: true });
    expect(def.default).toBeUndefined();
  });

  it('has unique keys and names, apart from the rest of the catalog', () => {
    const all = [...ALERT_TEMPLATES, ...GOVERNANCE_ALERT_TEMPLATES];
    expect(new Set(all.map((def) => def.key)).size).toBe(all.length);
    expect(new Set(all.map((def) => def.name)).size).toBe(all.length);
  });

  it('is not part of the default set', () => {
    for (const def of GOVERNANCE_ALERT_TEMPLATES) expect(DEFAULT_ALERT_TEMPLATE_KEYS).not.toContain(def.key);
  });

  it('is in the catalog only where the collector exists', () => {
    const collectorHere = GOVERNANCE_ALERT_TEMPLATES.some((def) => getCollectorForMetric(def.metric));
    expect(activeTemplates().length).toBe(ALERT_TEMPLATES.length + (collectorHere ? GOVERNANCE_ALERT_TEMPLATES.length : 0));
    // Without the enterprise collector (this test, a community build) the keys are unknown.
    if (!collectorHere) expect(getAlertTemplate('governance-high-findings')).toBeUndefined();
  });
});
