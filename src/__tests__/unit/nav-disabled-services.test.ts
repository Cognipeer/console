/**
 * The menu leaves out the services an operator switched off (CONSOLE_DISABLED_SERVICES,
 * CONSOLE_ENABLED_SERVICES, the license `services` claim). The decision itself is
 * `computeDisabledServices`; here it is only checked that the navigation follows it.
 *
 * A module the license package alone leaves out keeps its menu entry when its page is the package upsell
 * (`servicesLeftOutOfMenu`); what the environment switches off never stays.
 */
import { describe, expect, it } from 'vitest';
import { ALWAYS_ON_SERVICES, listSwitchableServices } from '@/lib/services/availability/catalog';
import { computeDisabledServices } from '@/lib/services/availability/serviceAvailability';
import {
  ALL_DASHBOARD_SERVICES,
  canUseDashboardService,
  canWriteDashboardService,
  getDashboardServices,
  servicesLeftOutOfMenu,
} from '@/lib/utils/dashboardServices';

const ids = (list: ReadonlyArray<{ id: string }>) => list.map((s) => s.id);

const owner = { role: 'owner', isTenantAdmin: true, isOnPrem: true, planUsageEnabled: true } as const;

/** A license issued before packages (ENTERPRISE, no allow list): every package module stays on. */
const KEEPS_EVERY_MODULE = { allPackageModules: true } as const;
const NO_ENV = { disabled: [], enabled: [] };

/** What the dashboard layout hands the menu: `getDisabledServices` for a tenant, as `servicesLeftOutOfMenu` reads it. */
const switchedOff = (env: { disabled?: string[]; enabled?: string[] }) =>
  servicesLeftOutOfMenu(
    computeDisabledServices({ env: { disabled: env.disabled ?? [], enabled: env.enabled ?? [] }, ...KEEPS_EVERY_MODULE }).values(),
  );

describe('getDashboardServices with switched-off services', () => {
  it('hides a service that is switched off and keeps the others', () => {
    const all = ids(getDashboardServices(owner));
    const list = ids(getDashboardServices({ ...owner, disabledServices: switchedOff({ disabled: ['browser', 'crawler'] }) }));
    expect(all).toEqual(expect.arrayContaining(['browser', 'crawler']));
    expect(list).not.toContain('browser');
    expect(list).not.toContain('crawler');
    // Apps is sold separately: a license without an allow list leaves it out too, and it has no upsell page to keep.
    expect(list).toEqual(all.filter((id) => id !== 'browser' && id !== 'crawler' && id !== 'apps'));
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
    // Nothing switched off by the environment: only Apps, which a license names or leaves out (sold separately), goes.
    expect(base).toContain('apps');
    expect(ids(getDashboardServices({ ...owner, disabledServices: switchedOff({}) }))).toEqual(base.filter((id) => id !== 'apps'));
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

describe('servicesLeftOutOfMenu: the license package', () => {
  it('keeps nothing the environment switched off, whether or not its page is an upsell', () => {
    const hidden = switchedOff({ disabled: ['portals', 'cost', 'flows', 'browser'] });
    for (const id of ['portals', 'cost', 'flows', 'browser']) expect(hidden, id).toContain(id);
    const list = ids(getDashboardServices({ ...owner, disabledServices: hidden }));
    expect(list).not.toContain('portals');
    expect(list).not.toContain('cost');
  });

  it('keeps a module the package leaves out in the menu, where its page is the upsell', () => {
    // The package names only models and agents: portals, connectors, sandbox, cost, SSO ... are not in it.
    const off = computeDisabledServices({ env: NO_ENV, license: { allow: ['models', 'agents'] } });
    expect(off.get('portals')).toEqual({ service: 'portals', source: 'license' });
    const hidden = servicesLeftOutOfMenu(off.values());
    for (const id of ['portals', 'connectors', 'sandbox', 'cost', 'sso', 'flows']) expect(hidden, id).not.toContain(id);

    const list = ids(getDashboardServices({ ...owner, disabledServices: hidden }));
    for (const id of ['portals', 'connectors', 'sandbox', 'cost']) expect(list, id).toContain(id);
    expect(canUseDashboardService({ role: 'owner', disabledServices: hidden }, 'flows')).toBe(true);
  });

  it('hides a service the license leaves out when no upsell page stands in for it', () => {
    const off = computeDisabledServices({ env: NO_ENV, license: { allow: ['models', 'agents'] } });
    const hidden = servicesLeftOutOfMenu(off.values());
    // Not modules with a page of their own, or modules whose pages sit in another service's menu.
    for (const id of ['rag', 'vector', 'browser', 'health', 'mcp-hub', 'canvas', 'agent-rooms']) expect(hidden, id).toContain(id);

    const list = ids(getDashboardServices({ ...owner, disabledServices: hidden }));
    for (const id of ['rag', 'vector', 'browser']) expect(list, id).not.toContain(id);
    expect(list).toEqual(expect.arrayContaining(['models', 'agents']));

    // A license deny entry is the same: the API answers 402 and there is no upsell to show.
    const denied = computeDisabledServices({ env: NO_ENV, license: { deny: ['rag'] }, ...KEEPS_EVERY_MODULE });
    expect(servicesLeftOutOfMenu(denied.values())).toEqual(expect.arrayContaining(['rag']));
  });

  it('hides a service that is off only through a service it requires, even a licensed module', () => {
    // Portals are in the package, agents are not: portals cannot work, and no upgrade of portals alone helps.
    const off = computeDisabledServices({ env: NO_ENV, license: { allow: ['models', 'portals'] } });
    expect(off.get('portals')).toEqual({ service: 'portals', source: 'license', via: 'agents' });
    const hidden = servicesLeftOutOfMenu(off.values());
    expect(hidden).toEqual(expect.arrayContaining(['agents', 'portals']));
  });

  it('hides what the environment switches off even when the license also leaves it out', () => {
    const off = computeDisabledServices({ env: { disabled: ['portals'], enabled: [] }, license: { allow: ['models', 'agents'] } });
    expect(off.get('portals')?.source).toBe('env');
    expect(servicesLeftOutOfMenu(off.values())).toContain('portals');
  });

  it('answers an empty list when nothing is off', () => {
    expect(servicesLeftOutOfMenu([])).toEqual([]);
    expect(switchedOff({})).toEqual(expect.not.arrayContaining(['models', 'agents', 'portals']));
  });
});
