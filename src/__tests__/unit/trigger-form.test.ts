/**
 * The Studio trigger editor's form ↔ API mapping (triggerForm.ts): what a
 * save sends for each type (the `type` and the one settings object named after
 * it), what it refuses before sending, and how a stored trigger fills the form.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { messages } from '@/lib/i18n/messages';
import {
  CONNECTOR_TEMPLATE_VARIABLES,
  TRIGGER_TYPES,
  WEBHOOK_EVENT_SUGGESTIONS,
  WEBHOOK_FILTER_EXAMPLES,
  WEBHOOK_FILTER_OPS,
  WEBHOOK_PRESET_AUTH,
  WEBHOOK_PRESETS,
  WEBHOOK_SAMPLES,
  WEBHOOK_TEMPLATE_VARIABLES,
  connectorTriggerLabel,
  emptyTriggerForm,
  formFromTrigger,
  parseMetadataLines,
  triggerBodyFromForm,
  toLocalInputValue,
  webhookVariableValue,
  withTriggerLocale,
  type TriggerRow,
} from '@/components/agents/studio/triggerForm';
import { DEFAULT_WEBHOOK_HEADER_NAME, WEBHOOK_PRESET_AUTH as SERVER_PRESET_AUTH, WEBHOOK_PRESETS as SERVER_PRESETS } from '@/lib/services/agents/agentTriggerWebhookAuth';
import { WEBHOOK_CONTEXT_ROOTS, boundedView, firstFilterMiss, parseFilterRules, renderWebhookTemplate } from '@/lib/services/agents/agentTriggerWebhookView';

const now = new Date('2026-10-18T10:00:00Z');
const base = () => ({ ...emptyTriggerForm('Europe/Istanbul', now), name: 'Digest', prompt: 'Summarise.' });

/** What every stored trigger carries besides its type and the settings object of that type. */
const rest = {
  id: 'trg1', object: 'agent.trigger' as const, agent: 'report-bot', name: 'Digest', description: null, enabled: true,
  prompt: 'Summarise.', variables: { region: 'eu' },
  version: 2, class: 'deferred' as const, metadata: { team: 'ops' }, callback: { url: 'https://example.com/hook', signed: true },
  response_format: { type: 'json_object' }, session: null, next_fire_at: null, last_fire_at: null, last_run_id: null, last_status: null, last_error: null,
  created_at: null, updated_at: null,
};

/** A weekday schedule trigger. */
const stored = (): TriggerRow => ({ ...rest, type: 'schedule', schedule: { cron: '0 9 * * 1-5', timezone: 'Europe/Istanbul' } });
/** A once trigger: only its own settings object is present. */
const storedOnce = (runAt: string): TriggerRow => ({ ...rest, type: 'once', once: { run_at: runAt } });

describe('triggerBodyFromForm', () => {
  it('a schedule sends cron + timezone and the run settings', () => {
    const built = triggerBodyFromForm({ ...base(), metadataText: 'team=ops\n\nticket = OPS-1', runClass: 'deferred', version: 3 }, [], null, now);
    expect(built).toEqual({ ok: true, body: expect.objectContaining({
      name: 'Digest', enabled: true, prompt: 'Summarise.', version: 3, class: 'deferred', metadata: { team: 'ops', ticket: 'OPS-1' },
      callback: null, response_format: null, variables: null, type: 'schedule', schedule: { cron: '0 9 * * 1-5', timezone: 'Europe/Istanbul' },
    }) });
  });

  it('once "in N" sends delay_seconds; once "at" sends run_at and refuses a past time', () => {
    const delay = triggerBodyFromForm({ ...base(), type: 'once', onceMode: 'in', delayAmount: 2, delayUnit: 'hours' }, [], null, now);
    expect(delay.ok && [delay.body.type, delay.body.once]).toEqual(['once', { delay_seconds: 7200 }]);
    expect(delay.ok && ['schedule', 'webhook'].some((key) => key in delay.body)).toBe(false);
    const at = new Date('2026-10-18T12:00:00Z');
    const later = triggerBodyFromForm({ ...base(), type: 'once', onceMode: 'at', runAtLocal: toLocalInputValue(at) }, [], null, now);
    expect(later.ok && [later.body.type, later.body.once]).toEqual(['once', { run_at: at.toISOString() }]);
    const past = triggerBodyFromForm({ ...base(), type: 'once', onceMode: 'at', runAtLocal: toLocalInputValue(new Date('2026-10-18T08:00:00Z')) }, [], null, now);
    expect(past).toEqual({ ok: false, problem: { field: 'runAtLocal', key: 'oncePast' } });
  });

  it('manual sends only the type, with no settings object', () => {
    const built = triggerBodyFromForm({ ...base(), type: 'manual' }, [], null, now);
    expect(built.ok && built.body.type).toBe('manual');
    expect(built.ok && ['schedule', 'once', 'webhook'].some((key) => key in built.body)).toBe(false);
  });

  it('refuses a missing name, a bad cron, bad metadata lines and bad JSON before sending', () => {
    expect(triggerBodyFromForm({ ...base(), name: ' ' }, [], null, now)).toMatchObject({ ok: false, problem: { field: 'name' } });
    expect(triggerBodyFromForm({ ...base(), cron: '0 0 9 * * *' }, [], null, now)).toMatchObject({ ok: false, problem: { field: 'cron' } });
    expect(triggerBodyFromForm({ ...base(), metadataText: 'no equals sign' }, [], null, now)).toMatchObject({ ok: false, problem: { field: 'metadataText' } });
    expect(triggerBodyFromForm({ ...base(), responseFormatText: '{oops' }, [], null, now)).toMatchObject({ ok: false, problem: { field: 'responseFormatText' } });
  });

  it('sends only the variables the agent declares that were given', () => {
    const declared = [{ name: 'region', type: 'string' as const }, { name: 'days', type: 'integer' as const }];
    const built = triggerBodyFromForm({ ...base(), variables: { region: 'eu', days: undefined, stale: 'x' } }, declared, null, now);
    expect(built.ok && built.body.variables).toEqual({ region: 'eu' });
  });

  it('the callback secret is sent only when one was typed', () => {
    const kept = triggerBodyFromForm({ ...base(), callbackUrl: 'https://example.com/hook', callbackSigned: true }, [], null, now);
    expect(kept.ok && kept.body.callback).toEqual({ url: 'https://example.com/hook' });
    const replaced = triggerBodyFromForm({ ...base(), callbackUrl: 'https://example.com/hook', callbackSecret: 'a-new-secret-12345' }, [], null, now);
    expect(replaced.ok && replaced.body.callback).toEqual({ url: 'https://example.com/hook', secret: 'a-new-secret-12345' });
  });

  it('editing a once trigger whose time already passed, without touching it, leaves its type and time out', () => {
    const row = storedOnce('2026-10-01T06:00:00.000Z');
    const built = triggerBodyFromForm({ ...formFromTrigger(row, 'UTC'), name: 'Renamed' }, [], row, now);
    expect(built.ok).toBe(true);
    expect(built.ok && ['type', 'once'].some((key) => key in built.body)).toBe(false);
  });
});

describe('webhook trigger', () => {
  const webhookForm = () => ({ ...base(), type: 'webhook' as const });
  const storedWebhook = (webhook: Record<string, unknown>): TriggerRow => ({
    ...rest, type: 'webhook', webhook: { url: 'https://console.example.com/api/public/hooks/t/wh_x', ...webhook },
  });

  it('the preset and auth lists match the server’s', () => {
    expect([...WEBHOOK_PRESETS]).toEqual([...SERVER_PRESETS]);
    expect(WEBHOOK_PRESET_AUTH).toEqual(SERVER_PRESET_AUTH);
    expect(emptyTriggerForm().webhookHeaderName).toBe(DEFAULT_WEBHOOK_HEADER_NAME);
    for (const variable of WEBHOOK_TEMPLATE_VARIABLES) expect(WEBHOOK_CONTEXT_ROOTS).toContain(variable.split('.')[0]);
  });

  it('the auth select offers the generic modes only and the tags are roots the server knows', () => {
    expect([...WEBHOOK_PRESET_AUTH.generic].sort()).toEqual(['bearer', 'header', 'signature', 'standard_webhooks']);
  });

  it('sends preset, auth, events, then the filter rows', () => {
    const built = triggerBodyFromForm({
      ...webhookForm(), webhookEvents: ['pull_request'],
      webhookFilter: [{ path: 'payload.pull_request.draft', op: 'neq', value: 'true' }, { path: 'payload.labels.*.name', op: 'in', value: 'bug, ui ,' }, { path: '', op: 'eq', value: '' }],
    }, [], null, now);
    expect(built.ok && built.body.type).toBe('webhook');
    expect(built.ok && built.body.webhook).toEqual({
      preset: 'generic', auth: 'bearer', events: ['pull_request'], include_payload: true,
      filter: [
        { path: 'payload.pull_request.draft', op: 'neq', value: 'true' },
        { path: 'payload.labels.*.name', op: 'in', value: ['bug', 'ui'] },
      ],
    });
  });

  it('every one-click example is a filter the server accepts', () => {
    for (const preset of WEBHOOK_PRESETS) {
      for (const example of WEBHOOK_FILTER_EXAMPLES[preset]) {
        const built = triggerBodyFromForm({ ...webhookForm(), webhookPreset: preset, webhookAuth: WEBHOOK_PRESET_AUTH[preset][0], webhookSecret: 'whsec_x', webhookFilter: example.rows }, [], null, now);
        expect(built.ok, example.key).toBe(true);
        expect(parseFilterRules((built.ok && (built.body.webhook as { filter: unknown }).filter)).ok, example.key).toBe(true);
      }
    }
  });

  it('header auth sends the header name; a rule without its value is refused', () => {
    const header = triggerBodyFromForm({ ...webhookForm(), webhookPreset: 'generic', webhookAuth: 'header', webhookHeaderName: 'X-Token' }, [], null, now);
    expect(header.ok && header.body.webhook).toMatchObject({ auth: 'header', header_name: 'X-Token' });
    const missing = triggerBodyFromForm({ ...webhookForm(), webhookFilter: [{ path: 'payload.action', op: 'eq', value: '' }] }, [], null, now);
    expect(missing).toEqual({ ok: false, problem: { field: 'webhookFilter', key: 'filterRowInvalid' } });
    const exists = triggerBodyFromForm({ ...webhookForm(), webhookFilter: [{ path: 'payload.sender', op: 'exists', value: '' }] }, [], null, now);
    expect(exists.ok && (exists.body.webhook as { filter: unknown }).filter).toEqual([{ path: 'payload.sender', op: 'exists' }]);
  });

  it('Standard Webhooks needs the sender’s secret unless the stored trigger already has one', () => {
    const form = { ...webhookForm(), webhookPreset: 'generic' as const, webhookAuth: 'standard_webhooks' as const };
    expect(triggerBodyFromForm(form, [], null, now)).toEqual({ ok: false, problem: { field: 'webhookSecret', key: 'standardSecretRequired' } });
    const pasted = triggerBodyFromForm({ ...form, webhookSecret: ' whsec_abc ' }, [], null, now);
    expect(pasted.ok && pasted.body.webhook).toMatchObject({ auth: 'standard_webhooks', secret: 'whsec_abc' });
    const row = storedWebhook({ preset: 'generic', auth: 'standard_webhooks' });
    const kept = triggerBodyFromForm(form, [], row, now);
    expect(kept.ok && 'secret' in (kept.body.webhook as object)).toBe(false);
    // A secret typed for another auth mode is never sent (the server generates those).
    const other = triggerBodyFromForm({ ...webhookForm(), webhookSecret: 'whsec_abc' }, [], null, now);
    expect(other.ok && 'secret' in (other.body.webhook as object)).toBe(false);
  });

  it('a stored webhook fills the form', () => {
    const form = formFromTrigger(storedWebhook({
      preset: 'generic', auth: 'bearer', header_name: null, events: ['merge_request'], include_payload: false,
      filter: [{ path: 'payload.user.username', op: 'in', value: ['jane', 'joe'] }],
    }), 'UTC');
    expect(form).toMatchObject({
      type: 'webhook', webhookPreset: 'generic', webhookAuth: 'bearer', webhookEvents: ['merge_request'], webhookIncludePayload: false,
      webhookFilter: [{ path: 'payload.user.username', op: 'in', value: 'jane, joe' }], webhookSecret: '',
    });
  });

  it('a mapping field keeps a template as text and brings a literal to the declared type', () => {
    expect(webhookVariableValue({ name: 'n', type: 'integer' }, '{{payload.number}}')).toBe('{{payload.number}}');
    expect(webhookVariableValue({ name: 'n', type: 'integer' }, '7')).toBe(7);
    expect(webhookVariableValue({ name: 'n', type: 'number' }, '1.')).toBe('1.');
    expect(webhookVariableValue({ name: 'b', type: 'boolean' }, 'false')).toBe(false);
    expect(webhookVariableValue({ name: 'j', type: 'json' }, '{"a":1}')).toEqual({ a: 1 });
    expect(webhookVariableValue({ name: 's', type: 'string' }, '42')).toBe('42');
  });
});

describe('connector trigger', () => {
  const connectorRow = (connector: Record<string, unknown> = {}): TriggerRow => ({
    ...rest, type: 'connector',
    connector: {
      connector_id: 'c1', trigger: 'pull_request', params: { repository: 'acme/api' }, schedule: null, events: ['pull_request.opened'],
      filter: [{ path: 'payload.pull_request.draft', op: 'neq', value: 'true' }], include_payload: false, subscription_id: 'sub1',
      package_id: 'cognipeer.github', kind: 'webhook', label: 'GitHub', ...connector,
    },
    connector_available: true,
  } as unknown as TriggerRow);
  const picked = (value: Partial<NonNullable<ReturnType<typeof emptyTriggerForm>['connector']>> = {}) => ({
    connectorId: 'c1', trigger: 'pull_request', params: { repository: 'acme/api' }, events: ['pull_request.opened'], scheduleCron: '', scheduleTimezone: 'UTC', ...value,
  });
  const connectorForm = (value = picked()) => ({ ...base(), type: 'connector' as const, connector: value });

  it('the type list is the server’s, with connector last', () => {
    const plugin = readFileSync(path.resolve(__dirname, '../../server/api/plugins/agent-triggers.ts'), 'utf8');
    const server = /const TRIGGER_TYPES[^=]*=\s*\[([^\]]+)\]/.exec(plugin)?.[1].split(',').map((item) => item.trim().replace(/'/g, '')).filter(Boolean);
    expect([...TRIGGER_TYPES]).toEqual(server);
    expect(TRIGGER_TYPES.at(-1)).toBe('connector');
  });

  it('sends the picker’s value, the filter rows and the payload choice in the API’s spelling', () => {
    const built = triggerBodyFromForm({
      ...connectorForm(), webhookIncludePayload: false,
      webhookFilter: [{ path: 'payload.pull_request.draft', op: 'neq', value: 'true' }, { path: 'payload.labels.*.name', op: 'in', value: 'bug, ui' }, { path: '', op: 'eq', value: '' }],
    }, [], null, now);
    expect(built.ok && built.body.type).toBe('connector');
    expect(built.ok && built.body.connector).toEqual({
      connector_id: 'c1', trigger: 'pull_request', params: { repository: 'acme/api' }, events: ['pull_request.opened'],
      filter: [{ path: 'payload.pull_request.draft', op: 'neq', value: 'true' }, { path: 'payload.labels.*.name', op: 'in', value: ['bug', 'ui'] }],
      include_payload: false,
    });
    expect(built.ok && ['schedule', 'once', 'webhook'].some((key) => key in built.body)).toBe(false);
  });

  it('a poll trigger sends its schedule; a webhook one sends none', () => {
    const poll = triggerBodyFromForm(connectorForm(picked({ scheduleCron: ' */5 * * * * ', scheduleTimezone: 'Europe/Istanbul' })), [], null, now);
    expect(poll.ok && (poll.body.connector as { schedule?: unknown }).schedule).toEqual({ cron: '*/5 * * * *', timezone: 'Europe/Istanbul' });
    const push = triggerBodyFromForm(connectorForm(), [], null, now);
    expect(push.ok && 'schedule' in (push.body.connector as object)).toBe(false);
  });

  it('refuses a missing connector or trigger and a half-written filter row before sending', () => {
    expect(triggerBodyFromForm({ ...base(), type: 'connector' }, [], null, now)).toEqual({ ok: false, problem: { field: 'connector', key: 'connectorRequired' } });
    expect(triggerBodyFromForm(connectorForm(picked({ trigger: '' })), [], null, now)).toMatchObject({ ok: false, problem: { field: 'connector', key: 'connectorRequired' } });
    expect(triggerBodyFromForm({ ...connectorForm(), webhookFilter: [{ path: 'payload.x', op: 'eq', value: '' }] }, [], null, now))
      .toEqual({ ok: false, problem: { field: 'webhookFilter', key: 'filterRowInvalid' } });
  });

  it('leaves the judging of a connector schedule to the Connectors module: whatever is typed goes to the server (trimmed), which answers in the module’s words', () => {
    // Core's cron-parser is not the connector grammar: it takes `L`, `#` and `?`, which the module refuses, and refuses `W`, a macro,
    // a seconds field and a number out of range, which the module words itself. The form must neither refuse nor reword any of them.
    for (const cron of ['0 0 9 * * *', '@daily', '0 9 1W * *', '0 9 L * *', '0 9 * * 5#2', '60 * * * *', '*/0 * * * *', '0 9 * * funday', 'a b c d e']) {
      const built = triggerBodyFromForm(connectorForm(picked({ scheduleCron: `  ${cron}  `, scheduleTimezone: 'Europe/Istanbul' })), [], null, now);
      expect(built.ok, cron).toBe(true);
      expect(built.ok && (built.body.connector as { schedule?: unknown }).schedule, cron).toEqual({ cron, timezone: 'Europe/Istanbul' });
    }
  });

  it('a schedule trigger keeps its own check: it still refuses a cron cron-parser cannot read', () => {
    for (const cron of ['0 0 9 * * *', '@daily', '60 * * * *', '']) {
      expect(triggerBodyFromForm({ ...base(), cron }, [], null, now), cron).toEqual({ ok: false, problem: { field: 'cron', key: 'previewInvalid' } });
    }
  });

  describe('clearing the schedule field of a saved poll trigger', () => {
    const pollRow = () => connectorRow({ kind: 'poll', trigger: 'issues', schedule: { cron: '*/10 * * * *', timezone: 'Europe/Istanbul' } });
    const scheduleOf = (built: ReturnType<typeof triggerBodyFromForm>) => (built.ok ? (built.body.connector as Record<string, unknown>) : null);

    it('sends schedule: null, which returns it to the package’s own schedule (an omitted one would keep the stored cron)', () => {
      const row = pollRow();
      const form = formFromTrigger(row, 'UTC');
      expect(form.connector).toMatchObject({ trigger: 'issues', scheduleCron: '*/10 * * * *', scheduleTimezone: 'Europe/Istanbul' });
      // Emptied, or only blanks left in the field.
      for (const emptied of ['', '   ']) {
        const connector = scheduleOf(triggerBodyFromForm({ ...form, connector: { ...form.connector!, scheduleCron: emptied } }, [], row, now));
        expect(connector, JSON.stringify(emptied)).toHaveProperty('schedule', null);
      }
      // With a cron in the field, that cron is sent.
      const kept = scheduleOf(triggerBodyFromForm({ ...form, connector: { ...form.connector!, scheduleCron: ' 0 * * * * ' } }, [], row, now));
      expect(kept).toHaveProperty('schedule', { cron: '0 * * * *', timezone: 'Europe/Istanbul' });
    });

    it('sends no schedule where there was none to clear: a new trigger, a webhook one, another trigger or connector picked, a conversion', () => {
      const row = pollRow();
      const emptied = (value: Partial<NonNullable<ReturnType<typeof emptyTriggerForm>['connector']>>) => connectorForm(picked({ scheduleCron: '', ...value }));
      // New: nothing stored. The package's schedule applies.
      expect(scheduleOf(triggerBodyFromForm(emptied({ trigger: 'issues' }), [], null, now))).not.toHaveProperty('schedule');
      // A webhook-kind trigger has no schedule.
      const webhookRow = connectorRow();
      expect(scheduleOf(triggerBodyFromForm(formFromTrigger(webhookRow, 'UTC'), [], webhookRow, now))).not.toHaveProperty('schedule');
      // The person moved the trigger to another trigger, or to another connector: nothing of the stored schedule is theirs any more.
      expect(scheduleOf(triggerBodyFromForm(emptied({ trigger: 'pull_request' }), [], row, now))).not.toHaveProperty('schedule');
      expect(scheduleOf(triggerBodyFromForm(emptied({ connectorId: 'c2', trigger: 'issues' }), [], row, now))).not.toHaveProperty('schedule');
    });
  });

  it('a stored connector trigger opens as a connector form, not as manual, and sends back what it was', () => {
    const row = connectorRow({ kind: 'poll', schedule: { cron: '*/10 * * * *', timezone: 'UTC' } });
    const form = formFromTrigger(row, 'Europe/Istanbul');
    expect(form).toMatchObject({
      type: 'connector', webhookIncludePayload: false, webhookFilter: [{ path: 'payload.pull_request.draft', op: 'neq', value: 'true' }],
      connector: { connectorId: 'c1', trigger: 'pull_request', params: { repository: 'acme/api' }, events: ['pull_request.opened'], scheduleCron: '*/10 * * * *', scheduleTimezone: 'UTC' },
    });
    const built = triggerBodyFromForm(form, [], row, now);
    expect(built.ok && built.body.connector).toEqual({
      connector_id: 'c1', trigger: 'pull_request', params: { repository: 'acme/api' }, events: ['pull_request.opened'],
      schedule: { cron: '*/10 * * * *', timezone: 'UTC' }, filter: [{ path: 'payload.pull_request.draft', op: 'neq', value: 'true' }], include_payload: false,
    });
  });

  it('a stored webhook connector trigger has no schedule in its form', () => {
    expect(formFromTrigger(connectorRow(), 'UTC').connector).toMatchObject({ scheduleCron: '', scheduleTimezone: 'UTC' });
  });

  it('the tags offered are roots the server knows, and a connector event has no headers', () => {
    for (const variable of CONNECTOR_TEMPLATE_VARIABLES) expect(WEBHOOK_CONTEXT_ROOTS).toContain(variable.split('.')[0]);
    expect(CONNECTOR_TEMPLATE_VARIABLES.some((variable) => variable.startsWith('headers'))).toBe(false);
  });
});

describe('formFromTrigger', () => {
  it('fills the form from a stored trigger (never a secret)', () => {
    const form = formFromTrigger(stored(), 'UTC');
    expect(form).toMatchObject({
      name: 'Digest', type: 'schedule', cron: '0 9 * * 1-5', timezone: 'Europe/Istanbul', variables: { region: 'eu' },
      version: 2, runClass: 'deferred', metadataText: 'team=ops', callbackUrl: 'https://example.com/hook', callbackSigned: true, callbackSecret: '',
    });
    expect(JSON.parse(form.responseFormatText)).toEqual({ type: 'json_object' });
  });

  it('an unknown type opens as manual', () => {
    // A type a newer server knows: the form falls back to manual rather than failing.
    const row = { ...rest, type: 'something-new' } as unknown as TriggerRow;
    expect(formFromTrigger(row, 'UTC').type).toBe('manual');
  });
});

describe('session override', () => {
  // The form only carries the override: the Session Rooms module (Enterprise) edits it.
  it('a form without one sends no session; one that was set is sent as it is', () => {
    const plain = triggerBodyFromForm(base(), [], null, now);
    expect(plain.ok && 'session' in plain.body).toBe(false);
    const override = { scope: 'key' as const, keyFrom: 'event.release.id', whenBusy: 'queue' as const };
    const set = triggerBodyFromForm({ ...base(), session: override }, [], null, now);
    expect(set.ok && set.body.session).toEqual(override);
  });

  it('an edit sends the session only when it changed; null hands it back to the agent', () => {
    const row = { ...stored(), session: { scope: 'workspace' as const } };
    const unchanged = triggerBodyFromForm(formFromTrigger(row, 'UTC'), [], row, now);
    expect(unchanged.ok && 'session' in unchanged.body).toBe(false);
    const cleared = triggerBodyFromForm({ ...formFromTrigger(row, 'UTC'), session: null }, [], row, now);
    expect(cleared.ok && cleared.body.session).toBeNull();
    const changed = triggerBodyFromForm({ ...formFromTrigger(row, 'UTC'), session: { scope: 'user' } }, [], row, now);
    expect(changed.ok && changed.body.session).toEqual({ scope: 'user' });
  });

  it('a stored override fills the form untouched; none means the agent\'s setting', () => {
    expect(formFromTrigger(stored(), 'UTC').session).toBeNull();
    const row = { ...stored(), session: { scope: 'key' as const, keyFrom: 'metadata.release_id', whenBusy: 'steer' as const } };
    expect(formFromTrigger(row, 'UTC').session).toEqual(row.session);
  });
});

describe('parseMetadataLines', () => {
  it('reads key=value lines, values may contain "="', () => {
    expect(parseMetadataLines('a=1\n b = x=y \n')).toEqual({ a: '1', b: 'x=y' });
    expect(parseMetadataLines('=v')).toBeNull();
  });
});

describe('strings', () => {
  type Tree = { [key: string]: string | Tree };
  const at = (tree: unknown, path: string) => path.split('.').reduce<unknown>((node, key) => (node as Tree | undefined)?.[key], tree) as Tree;
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  it('the triggers editor has every string in English and Turkish, with the same placeholders', () => {
    const en = at(messages.en, 'agents.triggers');
    const tr = at(messages.tr, 'agents.triggers');
    expect(Object.keys(tr).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en)) expect(placeholders(String(tr[key])), key).toEqual(placeholders(String(en[key])));
  });

  it('keys built at run time (operators, outcomes, presets, auth modes, examples, event hints) exist in both languages', () => {
    const keys = [
      ...WEBHOOK_FILTER_OPS.map((op) => `op_${op}`),
      ...['accepted', 'duplicate', 'filtered', 'ignored', 'unauthorized', 'rejected', 'failed'].map((outcome) => `outcome_${outcome}`),
      'presetGeneric',
      ...['kindConnectorWebhook', 'kindConnectorPoll', 'summaryConnector', 'summaryConnectorAny'],
      ...['connectorUnavailable', 'connectorForbidden', 'connectorUnavailableBadge', 'connectorCatalogFailed', 'connectorRequired', 'connectorUnattendedHint', 'deliveriesHintConnector'],
      ...['connectorTestHint', 'connectorTestEvent', 'connectorTestEventPlaceholder', 'connectorTestEventInvalid', 'connectorTestPayloadHint'],
      ...WEBHOOK_PRESETS.flatMap((preset) => WEBHOOK_FILTER_EXAMPLES[preset].map((example) => example.key)),
    ];
    expect(Object.keys(WEBHOOK_EVENT_SUGGESTIONS).sort()).toEqual([...WEBHOOK_PRESETS].sort());
    for (const locale of ['en', 'tr'] as const) {
      const strings = at(messages[locale], 'agents.triggers');
      for (const key of keys) expect(typeof strings[key], `${locale}: ${key}`).toBe('string');
    }
  });

  it('the sentence for a person who may not read the connectors differs from the one for a module that is not there', () => {
    for (const locale of ['en', 'tr'] as const) {
      const strings = at(messages[locale], 'agents.triggers');
      expect(typeof strings.connectorForbidden, locale).toBe('string');
      expect(strings.connectorForbidden, locale).not.toBe(strings.connectorUnavailable);
    }
  });

  it('the editor’s strings no longer carry the vendor presets', () => {
    for (const locale of ['en', 'tr'] as const) {
      const vendor = Object.keys(at(messages[locale], 'agents.triggers')).filter((key) => /github|gitlab|azure|ado/i.test(key));
      expect(vendor, locale).toEqual([]);
    }
  });

  it('the trigger delete confirm has its noun and warning in both languages', () => {
    for (const locale of ['en', 'tr'] as const) {
      expect(typeof at(messages[locale], 'common.confirm.nouns').agentTrigger).toBe('string');
      expect(typeof at(messages[locale], 'common.confirm.extras').agentTriggerStops).toBe('string');
    }
  });
});

describe('the Test tab samples and the variables offered', () => {
  const view = (preset: keyof typeof WEBHOOK_SAMPLES) => boundedView({ payload: WEBHOOK_SAMPLES[preset].payload, headers: WEBHOOK_SAMPLES[preset].headers });

  it('do not offer received_at as an example (a template may still use it)', () => {
    expect([...WEBHOOK_TEMPLATE_VARIABLES]).not.toContain('received_at');
    expect(WEBHOOK_CONTEXT_ROOTS).toContain('received_at');
  });

  it('the generic sample carries what its prompts and filters name', () => {
    expect(renderWebhookTemplate('{{payload.ticket.id}} {{payload.id}} {{payload.ticket.url}}', view('generic'))).toContain('"T-1001" "evt_sample_1"');
  });

  it('the first filter example of every preset matches its own sample', () => {
    for (const preset of WEBHOOK_PRESETS) {
      const example = WEBHOOK_FILTER_EXAMPLES[preset][0];
      if (!example) continue;
      const built = triggerBodyFromForm({ ...base(), type: 'webhook', webhookPreset: preset, webhookAuth: WEBHOOK_PRESET_AUTH[preset][0], webhookFilter: example.rows, webhookSecret: 'whsec_x'.padEnd(20, 'x') }, [], null, now);
      const filter = built.ok ? (built.body.webhook as { filter?: Parameters<typeof firstFilterMiss>[1] }).filter : undefined;
      expect(firstFilterMiss(view(preset), filter), preset).toBeNull();
    }
  });
});

describe('withTriggerLocale', () => {
  it('names tr and en on the path; another locale leaves it as it is', () => {
    expect(withTriggerLocale('/api/agents/a1/triggers', 'tr')).toBe('/api/agents/a1/triggers?locale=tr');
    expect(withTriggerLocale('/api/agents/a1/triggers/t1', 'en')).toBe('/api/agents/a1/triggers/t1?locale=en');
    expect(withTriggerLocale('/api/agents/a1/triggers/t1', 'de')).toBe('/api/agents/a1/triggers/t1');
    expect(withTriggerLocale('/api/agents/a1/triggers/t1', '')).toBe('/api/agents/a1/triggers/t1');
  });

  it('adds to a query string that is already there', () => {
    expect(withTriggerLocale('/api/agents/a1/triggers?limit=5', 'tr')).toBe('/api/agents/a1/triggers?limit=5&locale=tr');
  });
});

describe('connectorTriggerLabel', () => {
  const stored = { connector_id: 'c1', trigger: 'pull_request', package_id: 'cognipeer.github', label: 'GitHub · Pull request' };
  const entry = (title: string, over: Record<string, unknown> = {}) => ({
    id: 'c1', packageName: 'GitHub', triggers: [{ name: 'issues', title: 'Issues' }, { name: 'pull_request', title }], ...over,
  }) as unknown as Parameters<typeof connectorTriggerLabel>[1][number];

  it('is the title the reader\'s catalog gives the connector\'s trigger, with the package name in front', () => {
    expect(connectorTriggerLabel(stored, [entry('Çekme isteği')])).toBe('GitHub · Çekme isteği');
    expect(connectorTriggerLabel(stored, [entry('Pull request')])).toBe('GitHub · Pull request');
  });

  it('is the stored label where the catalog does not know the connector or the trigger', () => {
    expect(connectorTriggerLabel(stored, [])).toBe('GitHub · Pull request');
    expect(connectorTriggerLabel(stored, [entry('Çekme isteği', { id: 'c9' })])).toBe('GitHub · Pull request');
    expect(connectorTriggerLabel({ ...stored, trigger: 'workflow_run' }, [entry('Çekme isteği')])).toBe('GitHub · Pull request');
    expect(connectorTriggerLabel(stored, [entry('')])).toBe('GitHub · Pull request');
  });

  it('is the package or the trigger name for a trigger stored without a label', () => {
    expect(connectorTriggerLabel({ ...stored, label: null }, [])).toBe('cognipeer.github');
    expect(connectorTriggerLabel({ ...stored, label: undefined, package_id: null }, [])).toBe('pull_request');
  });
});
