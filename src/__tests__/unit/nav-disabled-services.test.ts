/**
 * The menu leaves out the services an operator switched off (CONSOLE_DISABLED_SERVICES,
 * CONSOLE_ENABLED_SERVICES, the license `services` claim). The decision itself is
 * `computeDisabledServices`; here it is only checked that the navigation follows it.
 */
import { describe, expect, it } from 'vitest';
import { ALWAYS_ON_SERVICES, listSwitchableServices } from '@/lib/services/availability/catalog';
import { computeDisabledServices } from '@/lib/services/availability/serviceAvailability';
import {
  ALL_DASHBOARD_SERVICES,
  canUseDashboardService,
  canWriteDashboardService,
  getDashboardServices,
} from '@/lib/utils/dashboardServices';

const ids = (list: ReadonlyArray<{ id: string }>) => list.map((s) => s.id);

const owner = { role: 'owner', isTenantAdmin: true, isOnPrem: true, planUsageEnabled: true } as const;

/** What the dashboard layout hands the menu: the ids `getDisabledServices` returns for a tenant. */
const switchedOff = (env: { disabled?: string[]; enabled?: string[] }) => [
  ...computeDisabledServices({ env: { disabled: env.disabled ?? [], enabled: env.enabled ?? [] } }).keys(),
];

describe('getDashboardServices with switched-off services', () => {
  it('hides a service that is switched off and keeps the others', () => {
    const all = ids(getDashboardServices(owner));
    const list = ids(getDashboardServices({ ...owner, disabledServices: switchedOff({ disabled: ['browser', 'crawler'] }) }));
    expect(all).toEqual(expect.arrayContaining(['browser', 'crawler']));
    expect(list).not.toContain('browser');
    expect(list).not.toContain('crawler');
    expect(list).toEqual(all.filter((id) => id !== 'browser' && id !== 'crawler'));
  });

  it('hides an enterprise module\'s entry when the module is switched off', () => {
    expect(ids(getDashboardServices(owner))).toContain('cost');
    expect(ids(getDashboardServices({ ...owner, disabledServices: ['cost'] }))).not.toContain('cost');
  });

  it('hides the services that depend on a switched-off one, as the allowlist computes them', () => {
    // models off takes agents, RAG, evaluations and (through agents) portals with it.
    const list = ids(getDashboardServices({ ...owner, disabledServices: switchedOff({ disabled: ['models'] }) }));
    for (const id of ['models', 'agents', 'rag', 'evaluations', 'portals']) expect(list, id).not.toContain(id);
    expect(list).toContain('vector');

    // CONSOLE_ENABLED_SERVICES is an allowlist: only the listed ones (and the always-on ones) stay.
    const allowed = ids(getDashboardServices({ ...owner, disabledServices: switchedOff({ enabled: ['models', 'agents'] }) }));
    expect(allowed).toEqual(expect.arrayContaining(['models', 'agents']));
    for (const id of ['rag', 'vector', 'browser', 'portals']) expect(allowed, id).not.toContain(id);
  });

  it('hides an entry whose permission gate is switched off, not only one whose own id is', () => {
    // "usage" is gated by the license service, not by an id of its own.
    expect(ids(getDashboardServices(owner))).toContain('usage');
    expect(ids(getDashboardServices({ ...owner, disabledServices: ['license'] }))).not.toContain('usage');
  });

  it('never hides the Services home entry', () => {
    const list = ids(getDashboardServices({ ...owner, disabledServices: ['services-home', ...listSwitchableServices()] }));
    expect(list).toContain('services-home');
  });

  it('leaves the always-on administration services and drops every other switchable one', () => {
    const list = ids(getDashboardServices({ ...owner, disabledServices: switchedOff({ disabled: listSwitchableServices() }) }));
    const menu = ids(ALL_DASHBOARD_SERVICES);
    for (const id of ALWAYS_ON_SERVICES.filter((service) => menu.includes(service))) expect(list, id).toContain(id);
    for (const id of listSwitchableServices().filter((service) => menu.includes(service))) expect(list, id).not.toContain(id);
  });

  it('changes nothing for an empty or omitted set', () => {
    const base = ids(getDashboardServices(owner));
    expect(ids(getDashboardServices({ ...owner, disabledServices: [] }))).toEqual(base);
    expect(ids(getDashboardServices({ ...owner, disabledServices: undefined }))).toEqual(base);
    expect(ids(getDashboardServices({ ...owner, disabledServices: switchedOff({}) }))).toEqual(base);
    expect(ids(getDashboardServices())).toEqual(ids(getDashboardServices({ disabledServices: [] })));
  });

  it('judges the services home list the same way', () => {
    const list = ids(getDashboardServices({ ...owner, servicesHomeOnly: true, disabledServices: ['browser'] }));
    expect(list).not.toContain('browser');
    expect(list).toContain('models');
  });
});

describe('pages that sit inside another service\'s menu', () => {
  it('are not offered or creatable while their service is switched off', () => {
    // Webhooks (in Agents) and Flows (runs, in Agent Observability) have no menu entry of their own.
    for (const service of ['webhooks', 'flows'] as const) {
      expect(canUseDashboardService({ role: 'owner' }, service), service).toBe(true);
      expect(canUseDashboardService({ role: 'owner', disabledServices: [service] }, service), service).toBe(false);
      expect(canWriteDashboardService({ role: 'owner', disabledServices: [service] }, service), service).toBe(false);
    }
    expect(canUseDashboardService({ role: 'owner', disabledServices: ['webhooks'] }, 'flows')).toBe(true);
  });
});
