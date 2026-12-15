'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Group,
  PasswordInput,
  Select,
  Switch,
  Textarea,
  TextInput,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { notifications } from '@mantine/notifications';
import { IconCheck, IconInfoCircle, IconPlug } from '@tabler/icons-react';
import FormShell, {
  Checklist,
  ChipPicker,
  FormField,
  FormRow,
  FormSection,
  SummaryGroup,
  SummaryKV,
  ToggleList,
  ToggleRow,
} from '@/components/common/ui/FormShell';
import SpecImportField, { type SpecFormat } from '@/components/common/SpecImportField';
import ConsoleIdentityNote, { type ConsoleIdentityIssuerInfo } from '@/components/iam/ConsoleIdentityNote';
import WorkloadGrantFields, {
  emptyWorkloadGrantValues,
  workloadGrantPayload,
  workloadGrantValuesValid,
  type WorkloadGrantFormValues,
} from '@/components/iam/WorkloadGrantFields';
import type { McpServerView } from '@/lib/services/mcp';
import { MCP_HEADER_NAME_EXAMPLE, MCP_HEADER_NAME_MAX_LENGTH } from '@/lib/services/mcp/headerAuth';
import { modulePackageUpgradeMessage, notInInstallationMessage, packageUpgradeMessage, PERSISTENT_SANDBOX } from '@/lib/license/packageMessages';
import {
  DEFAULT_RESULT_CHECK_SOURCES,
  MCP_GUARDRAIL_MODE_HINTS,
  mcpGuardrailSelectData,
  readMcpGuardrailOptions,
  type McpGuardrailOption,
} from './mcpGuardrailOptions';
import McpGuardrailTemplateMenu from './McpGuardrailTemplateMenu';
import { headerNameErrorText } from './McpHeaderSecretModal';
import McpOAuthFields, {
  EMPTY_MCP_OAUTH_VALUES,
  mcpOAuthBodyOf,
  mcpOAuthErrors,
  type McpOAuthCapabilities,
  type McpOAuthFormValues,
} from './McpOAuthFields';
import { useTranslations } from '@/lib/i18n';
import { adminRequiredHintKey, readMcpAdminRefusal, useViewerIsMcpAdmin } from './useMcpAdmin';

interface CreateMcpModalProps {
  opened: boolean;
  onClose: () => void;
  onCreated: (server: McpServerView) => void;
  /**
   * Create the server inside this agent (`IAgentResourceOwner`): only that agent uses and manages it, so it is not
   * put in the MCP hub and has no endpoint of its own (the exposure section and the hub picker are left out).
   */
  ownerAgentId?: string;
}

type AuthType = 'none' | 'token' | 'header' | 'basic' | 'console_identity' | 'oauth2' | 'workload_grant';
type SourceType = 'openapi' | 'remote' | 'stdio' | 'internal' | 'composite';
type StdioRuntime = 'npx' | 'uvx';
type ExecutionMode = 'subprocess' | 'sandbox';
type AccessMode = 'token' | 'public';

interface InternalProviderConfigField {
  key: string;
  label: string;
  type: 'model' | 'text' | 'number';
  required?: boolean;
  modelCategory?: string;
  hint?: string;
}

interface InternalProviderInfo {
  id: string;
  label: string;
  description: string;
  configFields: InternalProviderConfigField[];
  /** A server on it (and a composite that includes one) takes an API token only. Absent on an older API. */
  tokenOnly?: boolean;
  /** False when the tenant cannot use it (an enterprise module or license missing). Absent on an older API. */
  available?: boolean;
}

/** What the provider picker offers before capabilities load. */
const FALLBACK_INTERNAL_PROVIDERS: InternalProviderInfo[] = [
  { id: 'knowledge-base', label: 'Knowledge Base', description: '', configFields: [] },
];

/** Token-only providers an older API does not flag yet. */
const TOKEN_ONLY_FALLBACK = new Set(['browser']);
/** The internal provider that drives a managed browser: served only by someone with MCP admin permission. */
const BROWSER_PROVIDER_ID = 'browser';

interface McpCapabilities {
  stdioSubprocess: { enabled: boolean; npx: boolean; uvx: boolean };
  // `available` folds both the enterprise build seam AND the tenant's
  // ENTERPRISE license. `seamAvailable`/`licenseEnterprise` explain WHY
  // it is off: no license (upgradeable) vs. community build (edition).
  stdioSandbox: { available: boolean; enterpriseBuild: boolean; seamAvailable?: boolean; licenseEnterprise?: boolean };
  /**
   * Guardrail enforcement on tool calls. Community — there is no license fold
   * here, only "is the hook wired at all". OPTIONAL because this UI can be
   * served by an API binary that predates the rename.
   */
  guardrail?: { available: boolean };
  mcpHub?: { available: boolean; enterpriseBuild: boolean; licenseEnterprise?: boolean };
  /** Issuer details shown under the Console identity auth option (absent on an older API). */
  consoleIdentity?: ConsoleIdentityIssuerInfo;
  /** OAuth 2.0 upstreams: the redirect URI to register with the client, and the connection modes on offer. */
  oauth?: McpOAuthCapabilities;
  internalProviders?: InternalProviderInfo[];
}

interface InternalInstanceOption {
  key: string;
  label: string;
  description?: string;
}

interface McpHubOption {
  id: string;
  key: string;
  name: string;
  serverKeys: string[];
}

/** Candidate member for a composite server — pulled from the existing server list. */
interface McpMemberOption {
  id: string;
  key: string;
  name: string;
  sourceType: SourceType;
  /** The internal provider of an internal-service server. */
  provider?: string;
  status: string;
  toolCount: number;
}

const NEW_HUB_VALUE = '__new__';
const NO_HUB_VALUE = '__none__';
// Providers without an entry in INSTANCE_PICKERS aren't scoped to a
// per-instance resource (one MCP server covers the whole project) — this must
// match the instance key each such provider's `listInstances()` returns.
const SINGLE_INSTANCE_KEY = 'project';

/** Providers whose MCP server publishes one chosen resource, and how to ask for it. */
const INSTANCE_PICKERS: Record<string, {
  label: string;
  hint: string;
  placeholder: string;
  empty: string;
  required: string;
}> = {
  'knowledge-base': {
    label: 'Knowledge Base',
    hint: 'The RAG module this tool searches.',
    placeholder: 'Choose a Knowledge Base',
    empty: 'No Knowledge Bases yet — create one under Dashboard → Knowledge Base first.',
    required: 'Choose which Knowledge Base to publish',
  },
  browser: {
    label: 'Browser',
    hint: 'The browser these tools drive. Each caller opens its own session with browser_open_session.',
    placeholder: 'Choose a browser',
    empty: 'No active browsers yet — create one under Dashboard → Browser first.',
    required: 'Choose which browser to publish',
  },
  sandbox: {
    label: 'Template',
    hint: 'What each sandbox starts from. Callers start their own sandboxes with sandbox_create and delete them with sandbox_delete; an idle one is deleted on its own.',
    placeholder: 'Choose a sandbox template',
    empty: 'No sandbox templates yet — create one (or run "Seed defaults") under Dashboard → Sandbox → Templates first.',
    required: 'Choose which template the sandboxes start from',
  },
  'sandbox-instance': {
    label: 'Persistent sandbox',
    hint: 'The machine these tools work in. Every caller shares it: files and installed packages stay between calls.',
    placeholder: 'Choose a persistent sandbox',
    empty: 'No persistent sandboxes in this project yet — create one with "Persistent" on under Dashboard → Sandbox first.',
    required: 'Choose which sandbox to publish',
  },
};

interface FormValues {
  name: string;
  key: string;
  description: string;
  sourceType: SourceType;
  // openapi
  upstreamBaseUrl: string;
  openApiSpec: string;
  specFormat: SpecFormat;
  // remote
  remoteUrl: string;
  remoteTransport: 'streamable-http' | 'sse';
  // stdio
  stdioRuntime: StdioRuntime;
  stdioPackage: string;
  stdioArgs: string;
  stdioEnv: string;
  executionMode: ExecutionMode;
  sandboxCpu: string;
  sandboxMemory: string;
  // internal
  internalProvider: string;
  internalInstanceKey: string;
  hubChoice: string;
  newHubName: string;
  // composite
  compositeMembers: string[];
  // auth
  authType: AuthType;
  authToken: string;
  authHeaderName: string;
  authHeaderValue: string;
  authUsername: string;
  authPassword: string;
  /** `oauth2` (remote only): the client side; the connection is made on the server page after saving. */
  oauth: McpOAuthFormValues;
  /** `workload_grant`: where the grant is exchanged (all optional). */
  workloadGrant: WorkloadGrantFormValues;
  // exposure
  protocolHttp: boolean;
  protocolSse: boolean;
  accessMode: AccessMode;
  /** Optional header authentication (API token access only): off by default. */
  headerAuthEnabled: boolean;
  headerAuthName: string;
  endpointSlug: string;
  // guardrail
  /** The guardrail on this server's tool calls ('' = none); its own mode applies. */
  guardrailKey: string;
}

/** Parse "KEY=value" lines into an env map (ignores blanks and comments). */
function parseEnvLines(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function parseArgs(text: string): string[] {
  return text
    .split(/\s+/)
    .map((a) => a.trim())
    .filter(Boolean);
}

export default function CreateMcpModal({
  opened,
  onClose,
  onCreated,
  ownerAgentId,
}: CreateMcpModalProps) {
  const ownedByAgent = Boolean(ownerAgentId);
  const [loading, setLoading] = useState(false);
  const [capabilities, setCapabilities] = useState<McpCapabilities | null>(null);
  const [guardrails, setGuardrails] = useState<McpGuardrailOption[]>([]);
  const [instanceOptions, setInstanceOptions] = useState<Record<string, InternalInstanceOption[]>>({});
  const [hubs, setHubs] = useState<McpHubOption[]>([]);
  const [memberOptions, setMemberOptions] = useState<McpMemberOption[]>([]);
  const tOAuth = useTranslations('mcpOAuth');
  const tWorkload = useTranslations('workloadGrant');
  const tHeader = useTranslations('mcpHeaderAuth');
  const tSecurity = useTranslations('mcpSecurity');
  // A few choices need MCP admin permission (a public URL, the browser provider, a package run as a process of this
  // host). A viewer without it is not offered what the server would refuse; the server still checks every request.
  const viewerIsMcpAdmin = useViewerIsMcpAdmin();

  const form = useForm<FormValues>({
    initialValues: {
      name: '',
      key: '',
      description: '',
      sourceType: 'openapi',
      upstreamBaseUrl: '',
      openApiSpec: '',
      specFormat: 'auto',
      remoteUrl: '',
      remoteTransport: 'streamable-http',
      stdioRuntime: 'npx',
      stdioPackage: '',
      stdioArgs: '',
      stdioEnv: '',
      executionMode: 'subprocess',
      sandboxCpu: '1',
      sandboxMemory: '512',
      internalProvider: 'knowledge-base',
      internalInstanceKey: '',
      hubChoice: NO_HUB_VALUE,
      newHubName: '',
      compositeMembers: [],
      authType: 'none',
      authToken: '',
      authHeaderName: '',
      authHeaderValue: '',
      authUsername: '',
      authPassword: '',
      oauth: { ...EMPTY_MCP_OAUTH_VALUES },
      workloadGrant: emptyWorkloadGrantValues(),
      protocolHttp: true,
      protocolSse: true,
      accessMode: 'token',
      headerAuthEnabled: false,
      headerAuthName: '',
      endpointSlug: '',
      guardrailKey: '',
    },
    validate: (values) => {
      const errors: Partial<Record<keyof FormValues, string>> = {};
      if (!values.name.trim()) errors.name = 'Name is required';
      if (values.sourceType === 'openapi' && !values.openApiSpec.trim()) {
        errors.openApiSpec = 'A specification is required';
      }
      if (values.sourceType === 'remote' && !values.remoteUrl.trim()) {
        errors.remoteUrl = 'MCP server URL is required';
      }
      if (values.sourceType === 'stdio' && !values.stdioPackage.trim()) {
        errors.stdioPackage = 'Package name is required';
      }
      if (values.sourceType === 'internal') {
        const picker = INSTANCE_PICKERS[values.internalProvider];
        if (picker && !values.internalInstanceKey.trim()) {
          errors.internalInstanceKey = picker.required;
        }
        if (values.hubChoice === NEW_HUB_VALUE && !values.newHubName.trim()) {
          errors.newHubName = 'Name the new hub';
        }
      }
      if (values.sourceType === 'composite' && values.compositeMembers.length === 0) {
        errors.compositeMembers = 'Select at least one member server';
      }
      // The header name, checked by the same rules as the server (shared validator).
      if (!ownedByAgent && values.accessMode === 'token' && values.headerAuthEnabled) {
        const problem = headerNameErrorText(values.headerAuthName, tHeader);
        if (problem) errors.headerAuthName = problem;
      }
      if (values.sourceType !== 'stdio' && values.sourceType !== 'internal' && values.sourceType !== 'composite') {
        if (values.authType === 'token' && !values.authToken.trim()) {
          errors.authToken = 'Token is required';
        }
        if (values.authType === 'header') {
          if (!values.authHeaderName.trim()) errors.authHeaderName = 'Header name is required';
          if (!values.authHeaderValue.trim()) errors.authHeaderValue = 'Header value is required';
        }
        if (values.authType === 'basic') {
          if (!values.authUsername.trim()) errors.authUsername = 'Username is required';
          if (!values.authPassword.trim()) errors.authPassword = 'Password is required';
        }
        // The fields show their own messages (below); this only blocks the submit.
        if (values.authType === 'oauth2' && values.sourceType === 'remote'
          && Object.keys(mcpOAuthErrors(values.oauth, tOAuth)).length) {
          (errors as Record<string, string>).oauth = 'invalid';
        }
        if (values.authType === 'workload_grant' && !workloadGrantValuesValid(values.workloadGrant)) {
          (errors as Record<string, string>).workloadGrant = 'invalid';
        }
      }
      return errors;
    },
  });

  useEffect(() => {
    if (!opened) {
      form.reset();
      return;
    }
    // Runtime capabilities decide which source/execution options are offered.
    fetch('/api/mcp/capabilities')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => setCapabilities(data))
      .catch(() => setCapabilities(null));
    // Guardrails the server can select. Every guardrail is listed, not just the
    // tool-bound ones — one with no tool hook yet is a legitimate half-finished
    // setup, so it is flagged below rather than hidden.
    fetch('/api/guardrails')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => setGuardrails(readMcpGuardrailOptions(data)))
      .catch(() => setGuardrails([]));
    // Instances for the "internal" providers that publish one chosen resource.
    type InstanceRow = { key?: string; id?: string; name: string; description?: string; persist?: boolean; actualState?: string };
    const loadInstances = (
      provider: string,
      url: string,
      field: string,
      toOption: (m: InstanceRow) => InternalInstanceOption | null = (m) => ({ key: m.key ?? '', label: m.name, description: m.description }),
    ) => fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const list: InstanceRow[] = Array.isArray(data?.[field]) ? data[field] : [];
        setInstanceOptions((prev) => ({
          ...prev,
          [provider]: list.map(toOption).filter((option): option is InternalInstanceOption => Boolean(option?.key)),
        }));
      })
      .catch(() => setInstanceOptions((prev) => ({ ...prev, [provider]: [] })));
    loadInstances('knowledge-base', '/api/rag/modules?status=active', 'modules');
    loadInstances('browser', '/api/browser/browsers?status=active', 'browsers');
    // Sandbox (enterprise): no route in community, and only listed to Sandbox users — both read as "none yet".
    loadInstances('sandbox', '/api/sandbox/templates', 'templates');
    loadInstances('sandbox-instance', '/api/sandbox/instances', 'instances', (m) => (m.persist && m.id
      ? { key: m.id, label: `${m.name}${m.actualState ? ` (${m.actualState})` : ''}` }
      : null));
    // MCP hubs — enterprise only; degrade silently when unavailable.
    fetch('/api/mcp/hubs')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const list = Array.isArray(data?.hubs) ? data.hubs : [];
        setHubs(list.map((h: { id: string; key: string; name: string; serverKeys?: string[] }) => ({
          id: h.id,
          key: h.key,
          name: h.name,
          serverKeys: h.serverKeys ?? [],
        })));
      })
      .catch(() => setHubs([]));
    // Candidate members for a composite server — any other active MCP server
    // on this project. Composite-sourced servers are excluded (no nesting).
    fetch(`/api/mcp?status=active${ownerAgentId ? `&agentId=${encodeURIComponent(ownerAgentId)}` : ''}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const list = Array.isArray(data?.servers) ? data.servers : [];
        setMemberOptions(
          list
            .filter((s: { sourceType?: string }) => s.sourceType !== 'composite')
            .map((s: {
              id: string; key: string; name: string; sourceType?: string; status: string; tools?: unknown[];
              metadata?: { internal?: { provider?: string } };
            }) => ({
              id: s.id,
              key: s.key,
              name: s.name,
              sourceType: (s.sourceType ?? 'openapi') as SourceType,
              provider: s.metadata?.internal?.provider,
              status: s.status,
              toolCount: s.tools?.length ?? 0,
            })),
        );
      })
      .catch(() => setMemberOptions([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  // Default the hub picker once hubs are known: one hub → preselect it,
  // none → offer creating one, several → leave unattached by default.
  useEffect(() => {
    if (!opened || ownedByAgent || form.values.sourceType !== 'internal') return;
    if (form.values.hubChoice !== NO_HUB_VALUE) return;
    if (hubs.length === 1) {
      form.setFieldValue('hubChoice', hubs[0].id);
    } else if (hubs.length === 0 && capabilities?.mcpHub?.available) {
      form.setFieldValue('hubChoice', NEW_HUB_VALUE);
      form.setFieldValue('newHubName', 'Internal Services');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, hubs, capabilities, form.values.sourceType]);

  // Providers without a per-instance picker always target the same single
  // project-scoped instance.
  useEffect(() => {
    if (form.values.sourceType !== 'internal') return;
    if (INSTANCE_PICKERS[form.values.internalProvider]) return;
    if (form.values.internalInstanceKey !== SINGLE_INSTANCE_KEY) {
      form.setFieldValue('internalInstanceKey', SINGLE_INSTANCE_KEY);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.values.sourceType, form.values.internalProvider]);

  // A browser reaches whatever address the console can, a sandbox runs code:
  // a server on such a provider, and a composite that includes one, take an
  // API token only (the server refuses a public one).
  const isTokenOnlyProvider = (id: string | undefined) => Boolean(id) && (
    capabilities?.internalProviders?.find((p) => p.id === id)?.tokenOnly ?? TOKEN_ONLY_FALLBACK.has(id!)
  );
  const tokenOnly = (form.values.sourceType === 'internal' && isTokenOnlyProvider(form.values.internalProvider))
    || (form.values.sourceType === 'composite'
      && form.values.compositeMembers.some((id) => isTokenOnlyProvider(memberOptions.find((m) => m.id === id)?.provider)));
  useEffect(() => {
    if (tokenOnly && form.values.accessMode === 'public') form.setFieldValue('accessMode', 'token');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenOnly, form.values.accessMode]);

  // Without MCP admin permission a package cannot run as a process of this host: when a persistent sandbox is
  // available the form starts there instead of on the choice the server would refuse. (The access mode needs no
  // such step: the form opens on a token and the public choice is not offered.)
  const sandboxOffered = capabilities?.stdioSandbox.available ?? false;
  useEffect(() => {
    if (!viewerIsMcpAdmin && sandboxOffered && form.values.executionMode === 'subprocess') {
      form.setFieldValue('executionMode', 'sandbox');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewerIsMcpAdmin, sandboxOffered, form.values.executionMode]);

  // OAuth 2.0 is offered for remote servers only: another source falls back to no authentication.
  useEffect(() => {
    if (form.values.sourceType !== 'remote' && form.values.authType === 'oauth2') form.setFieldValue('authType', 'none');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.values.sourceType, form.values.authType]);

  const v = form.values;
  // Header authentication belongs to a server with an endpoint of its own that is reached with an API token.
  const headerAuthOn = !ownedByAgent && v.accessMode === 'token' && v.headerAuthEnabled;
  const headerNameError = headerAuthOn ? headerNameErrorText(v.headerAuthName, tHeader) : undefined;

  const handleSubmit = async () => {
    const validation = form.validate();
    if (validation.hasErrors) return;

    setLoading(true);
    try {
      const upstreamAuth: Record<string, unknown> = {
        type: v.sourceType === 'stdio' || v.sourceType === 'internal' || v.sourceType === 'composite'
          || (v.authType === 'oauth2' && v.sourceType !== 'remote')
          ? 'none'
          : v.authType,
      };
      if (v.sourceType !== 'stdio' && v.sourceType !== 'internal' && v.sourceType !== 'composite') {
        if (v.authType === 'oauth2' && v.sourceType === 'remote') {
          upstreamAuth.oauth = mcpOAuthBodyOf(v.oauth);
        } else if (v.authType === 'workload_grant') {
          const workloadGrant = workloadGrantPayload(v.workloadGrant);
          if (Object.keys(workloadGrant).length > 0) upstreamAuth.workloadGrant = workloadGrant;
        } else if (v.authType === 'token') {
          upstreamAuth.token = v.authToken;
        } else if (v.authType === 'header') {
          upstreamAuth.headerName = v.authHeaderName;
          upstreamAuth.headerValue = v.authHeaderValue;
        } else if (v.authType === 'basic') {
          upstreamAuth.username = v.authUsername;
          upstreamAuth.password = v.authPassword;
        }
      }

      const protocols = [
        ...(v.protocolHttp ? ['streamable-http'] : []),
        ...(v.protocolSse ? ['sse'] : []),
      ];

      const payload: Record<string, unknown> = {
        name: v.name,
        key: v.key.trim() || undefined,
        description: v.description || undefined,
        sourceType: v.sourceType,
        upstreamAuth,
        exposure: {
          protocols: protocols.length ? protocols : ['streamable-http', 'sse'],
          accessMode: v.accessMode,
          // Only sent when switched on: a server created without it has header authentication off.
          ...(headerAuthOn ? { headerAuth: { enabled: true, headerName: v.headerAuthName.trim() } } : {}),
        },
        endpointSlug: v.accessMode === 'public' && v.endpointSlug.trim()
          ? v.endpointSlug.trim()
          : undefined,
        // Omitted when no guardrail is selected: the server is then unguarded.
        // The selected guardrail's own mode applies.
        guardrail: v.guardrailKey ? { guardrailKey: v.guardrailKey } : undefined,
        ...(ownerAgentId ? { ownerAgentId } : {}),
      };

      if (v.sourceType === 'openapi') {
        payload.openApiSpec = v.openApiSpec;
        payload.specFormat = v.specFormat;
        payload.upstreamBaseUrl = v.upstreamBaseUrl || undefined;
      } else if (v.sourceType === 'remote') {
        payload.remoteConfig = {
          url: v.remoteUrl.trim(),
          transport: v.remoteTransport,
        };
      } else if (v.sourceType === 'internal') {
        payload.internalConfig = {
          provider: v.internalProvider,
          instanceKey: v.internalInstanceKey,
          config: {},
        };
      } else if (v.sourceType === 'composite') {
        payload.compositeConfig = {
          members: v.compositeMembers.map((serverId) => ({ serverId })),
        };
      } else {
        const env = parseEnvLines(v.stdioEnv);
        payload.stdioConfig = {
          runtime: v.stdioRuntime,
          packageName: v.stdioPackage.trim(),
          args: parseArgs(v.stdioArgs),
          env: Object.keys(env).length ? env : undefined,
          executionMode: v.executionMode,
          sandbox: v.executionMode === 'sandbox'
            ? {
                resources: {
                  cpuCores: Number(v.sandboxCpu) || 1,
                  memoryMb: Number(v.sandboxMemory) || 512,
                },
              }
            : undefined,
        };
      }

      const res = await fetch('/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        // A refusal for want of MCP admin permission is said in the screen's own words, per refused field.
        const refusal = readMcpAdminRefusal(res.status, body);
        const hintKey = refusal ? adminRequiredHintKey(refusal.field) : null;
        throw new Error(hintKey ? tSecurity(`adminRequired.${hintKey}`) : body.error || 'Failed to create MCP server');
      }

      const data = await res.json();

      // Optional hub attach — only reachable when sourceType is 'internal'
      // and mcpHub is licensed (see the "Add to Hub" section below).
      if (!ownedByAgent && v.sourceType === 'internal' && v.hubChoice !== NO_HUB_VALUE) {
        try {
          if (v.hubChoice === NEW_HUB_VALUE) {
            await fetch('/api/mcp/hubs', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: v.newHubName.trim(),
                serverKeys: [data.server.key],
              }),
            });
          } else {
            const hub = hubs.find((h) => h.id === v.hubChoice);
            if (hub) {
              await fetch(`/api/mcp/hubs/${hub.id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  serverKeys: [...hub.serverKeys, data.server.key],
                }),
              });
            }
          }
        } catch {
          notifications.show({
            title: 'Hub attach failed',
            message: `"${v.name}" was created, but attaching it to the hub failed. You can attach it from the MCP Hubs page.`,
            color: 'yellow',
          });
        }
      }

      notifications.show({
        title: 'MCP Server Created',
        message: `"${v.name}" is ready to serve requests`,
        color: 'teal',
      });
      onCreated(data.server);
    } catch (err) {
      notifications.show({
        title: 'Error',
        message: err instanceof Error ? err.message : 'Failed to create MCP server',
        color: 'red',
      });
    } finally {
      setLoading(false);
    }
  };

  const validIdentity = Boolean(v.name.trim());
  const validAuth = (() => {
    if (v.sourceType === 'stdio' || v.sourceType === 'internal' || v.sourceType === 'composite') return true;
    if (v.authType === 'token') return Boolean(v.authToken.trim());
    if (v.authType === 'header') return Boolean(v.authHeaderName.trim() && v.authHeaderValue.trim());
    if (v.authType === 'basic') return Boolean(v.authUsername.trim() && v.authPassword.trim());
    if (v.authType === 'oauth2') return v.sourceType === 'remote' && Object.keys(mcpOAuthErrors(v.oauth, tOAuth)).length === 0;
    if (v.authType === 'workload_grant') return workloadGrantValuesValid(v.workloadGrant);
    return true;
  })();
  const validSource = useMemo(() => {
    if (v.sourceType === 'openapi') return Boolean(v.openApiSpec.trim());
    if (v.sourceType === 'remote') return Boolean(v.remoteUrl.trim());
    if (v.sourceType === 'internal') return Boolean(v.internalInstanceKey.trim());
    if (v.sourceType === 'composite') return v.compositeMembers.length > 0;
    return Boolean(v.stdioPackage.trim());
  }, [
    v.sourceType, v.openApiSpec, v.remoteUrl, v.stdioPackage,
    v.internalInstanceKey, v.compositeMembers,
  ]);
  const validExposure = (v.protocolHttp || v.protocolSse) && !headerNameError;
  // An internal-service member reads tenant-private data with no credential
  // of its own — exposing it publicly is allowed (that's the point of a
  // public URL), but it's worth a loud warning before the operator commits.
  const compositeHasInternalMember = v.sourceType === 'composite'
    && v.compositeMembers.some((id) => memberOptions.find((m) => m.id === id)?.sourceType === 'internal');
  const readsInternalData = v.sourceType === 'internal' || compositeHasInternalMember;

  const checklist = [
    { id: 1, label: 'Name provided', done: validIdentity },
    { id: 2, label: 'Source configured', done: validSource },
    { id: 3, label: 'Authentication configured', done: validAuth },
    // An agent's own server has no endpoint to configure.
    ...(ownedByAgent ? [] : [{ id: 4, label: 'Exposure configured', done: validExposure }]),
  ];

  const authLabel: Record<AuthType, string> = {
    none: 'No authentication',
    token: 'Bearer token',
    header: 'Custom header',
    basic: 'Basic auth',
    console_identity: 'Cognipeer identity',
    oauth2: tOAuth('authLabel'),
    workload_grant: tWorkload('optionLabel'),
  };

  const sourceLabel: Record<SourceType, string> = {
    openapi: 'OpenAPI spec',
    remote: 'Remote MCP',
    stdio: 'Package (stdio)',
    internal: 'Internal service',
    composite: 'Composite (other servers)',
  };

  const instancePicker = INSTANCE_PICKERS[v.internalProvider];
  const providerInstances = instanceOptions[v.internalProvider] ?? [];
  const selectedInstance = providerInstances.find((m) => m.key === v.internalInstanceKey);
  const selectedGuardrail = guardrails.find((g) => g.key === v.guardrailKey);
  // A new server created with no guardrail of its own starts with the default result check, which only observes.
  const startsWithDefaultCheck = !v.guardrailKey && DEFAULT_RESULT_CHECK_SOURCES.includes(v.sourceType);

  const sandboxAvailable = capabilities?.stdioSandbox.available ?? false;
  const subprocessEnabled = capabilities?.stdioSubprocess.enabled ?? true;
  const uvxAvailable = capabilities?.stdioSubprocess.uvx ?? true;
  const guardrailAvailable = capabilities?.guardrail?.available ?? false;
  // Distinguish "off because no ENTERPRISE license" (upgradeable on this SaaS
  // deployment) from "off because community build" (edition has no seam).
  const sandboxNeedsPlan = (capabilities?.stdioSandbox.seamAvailable ?? capabilities?.stdioSandbox.enterpriseBuild ?? false)
    && !(capabilities?.stdioSandbox.licenseEnterprise ?? false);
  const sandboxUnavailableReason = sandboxNeedsPlan
    ? packageUpgradeMessage(PERSISTENT_SANDBOX)
    : notInInstallationMessage(PERSISTENT_SANDBOX);

  const summary = (
    <>
      <SummaryGroup title="Server">
        <SummaryKV
          label="Name"
          value={v.name || <span className="ds-faint">—</span>}
        />
        <SummaryKV label="Source" value={sourceLabel[v.sourceType]} />
        {v.sourceType === 'openapi' ? (
          <SummaryKV
            label="Base URL"
            value={v.upstreamBaseUrl || <span className="ds-faint">from spec</span>}
            mono
          />
        ) : null}
        {v.sourceType === 'remote' ? (
          <SummaryKV
            label="URL"
            value={v.remoteUrl || <span className="ds-faint">—</span>}
            mono
          />
        ) : null}
        {v.sourceType === 'stdio' ? (
          <>
            <SummaryKV
              label="Command"
              value={`${v.stdioRuntime} ${v.stdioPackage || '…'}`}
              mono
            />
            <SummaryKV
              label="Runtime"
              value={v.executionMode === 'sandbox'
                ? `Sandbox · ${v.sandboxCpu} CPU / ${v.sandboxMemory} MB`
                : 'Subprocess (stateless)'}
            />
          </>
        ) : null}
        {v.sourceType === 'internal' ? (
          <>
            <SummaryKV
              label="Service"
              value={capabilities?.internalProviders?.find((p) => p.id === v.internalProvider)?.label
                ?? v.internalProvider}
            />
            {instancePicker ? (
              <SummaryKV
                label={instancePicker.label}
                value={selectedInstance?.label || <span className="ds-faint">—</span>}
              />
            ) : null}
            {ownedByAgent ? null : <SummaryKV
              label="Hub"
              value={
                v.hubChoice === NO_HUB_VALUE
                  ? 'Not attached'
                  : v.hubChoice === NEW_HUB_VALUE
                    ? `New: ${v.newHubName || '…'}`
                    : hubs.find((h) => h.id === v.hubChoice)?.name || '—'
              }
            />}
          </>
        ) : null}
        {v.sourceType === 'composite' ? (
          <SummaryKV
            label="Members"
            value={v.compositeMembers.length
              ? v.compositeMembers
                .map((id) => memberOptions.find((m) => m.id === id)?.name ?? id)
                .join(', ')
              : <span className="ds-faint">—</span>}
          />
        ) : null}
      </SummaryGroup>

      <SummaryGroup title={ownedByAgent ? 'Use' : 'Exposure'}>
        {ownedByAgent ? (
          <SummaryKV label="Used by" value="This agent only" />
        ) : (
          <>
            <SummaryKV
              label="Protocols"
              value={[v.protocolHttp ? 'HTTP' : null, v.protocolSse ? 'SSE' : null]
                .filter(Boolean)
                .join(' + ') || '—'}
            />
            <SummaryKV
              label="Access"
              value={v.accessMode === 'public' ? 'Public URL (no auth)' : 'API token required'}
            />
            {headerAuthOn ? (
              <SummaryKV label={tHeader('create.label')} value={v.headerAuthName.trim() || <span className="ds-faint">—</span>} />
            ) : null}
            {v.accessMode === 'public' ? (
              <SummaryKV label="Custom path" value={v.endpointSlug.trim() || 'Auto-generated'} />
            ) : null}
          </>
        )}
        {v.guardrailKey ? (
          <SummaryKV
            label="Guardrail"
            value={selectedGuardrail ? `${selectedGuardrail.name} · ${selectedGuardrail.mode}` : v.guardrailKey}
          />
        ) : startsWithDefaultCheck ? (
          <SummaryKV label="Guardrail" value={tSecurity('guardrail.defaultCheck')} />
        ) : null}
      </SummaryGroup>

      {v.sourceType !== 'stdio' && v.sourceType !== 'internal' && v.sourceType !== 'composite' ? (
        <SummaryGroup title="Authentication">
          <SummaryKV label="Type" value={authLabel[v.authType]} />
        </SummaryGroup>
      ) : null}

      <SummaryGroup title="Pre-flight">
        <Checklist items={checklist} />
      </SummaryGroup>
    </>
  );

  const canSubmit = validIdentity && validAuth && validSource && validExposure;

  return (
    <FormShell
      open={opened}
      onClose={onClose}
      icon={<IconPlug size={16} />}
      title={ownedByAgent ? 'New MCP server for this agent' : 'New MCP server'}
      subtitle={ownedByAgent
        ? 'Only this agent uses it and it is managed from the agent. It is not added to the MCP hub.'
        : 'Expose an API, a remote MCP server, or an npx/uvx package as MCP tools.'}
      summary={summary}
      footerStatus={`${checklist.filter((c) => c.done).length} of ${checklist.length} ready`}
      primaryAction={{
        label: 'Create server',
        icon: <IconCheck size={13} />,
        loading,
        disabled: !canSubmit,
        onClick: handleSubmit,
      }}
    >
      <FormSection
        number={1}
        title="Identity"
        description="How this MCP server is identified across Cognipeer."
        done={validIdentity}
      >
        <FormRow cols={1}>
          <FormField label="Name" required>
            <TextInput
              placeholder="My API Service"
              {...form.getInputProps('name')}
            />
          </FormField>
        </FormRow>
        <FormRow cols={1}>
          <FormField label="Description" optional>
            <Textarea
              placeholder="Brief description of what this MCP server does"
              minRows={2}
              autosize
              {...form.getInputProps('description')}
            />
          </FormField>
        </FormRow>
        <FormRow cols={1}>
          <FormField
            label="Server key"
            optional
            hint="Used in the API path (e.g. /api/client/v1/mcp/<key>/...). Leave blank to derive it from the name — you can change it later."
          >
            <TextInput
              placeholder="my-api-service"
              {...form.getInputProps('key')}
            />
          </FormField>
        </FormRow>
      </FormSection>

      <FormSection
        number={2}
        title="Tool source"
        description="Where the MCP tools come from."
        done={validSource}
      >
        <FormField label="Source type">
          <ChipPicker<SourceType>
            options={[
              { value: 'openapi', label: 'OpenAPI spec' },
              { value: 'remote', label: 'Remote MCP URL' },
              { value: 'stdio', label: 'npx / uvx package' },
              { value: 'internal', label: 'Internal service' },
              { value: 'composite', label: 'Composite (other servers)' },
            ]}
            value={v.sourceType}
            onChange={(val) => form.setFieldValue('sourceType', val as SourceType)}
          />
        </FormField>

        {v.sourceType === 'composite' ? (
          <FormRow cols={1}>
            <FormField
              label="Member servers"
              required
              hint="Each member keeps its own auth, its own enabled tools and its own request logs — this only decides which of their tools are republished here. Tool names are kept as-is unless two members collide, in which case the colliding ones get prefixed."
            >
              {memberOptions.length === 0 ? (
                <Alert color="yellow" icon={<IconInfoCircle size={16} />}>
                  No other MCP servers yet — create one first, then come back to build a composite.
                </Alert>
              ) : (
                <ToggleList>
                  {memberOptions.map((m) => (
                    <ToggleRow
                      key={m.id}
                      label={m.name}
                      description={`${m.key} · ${m.sourceType} · ${m.toolCount} tool${m.toolCount === 1 ? '' : 's'}${m.status !== 'active' ? ' · disabled' : ''}`}
                      checked={v.compositeMembers.includes(m.id)}
                      onChange={(checked) => form.setFieldValue(
                        'compositeMembers',
                        checked
                          ? [...v.compositeMembers, m.id]
                          : v.compositeMembers.filter((id) => id !== m.id),
                      )}
                    />
                  ))}
                </ToggleList>
              )}
            </FormField>
          </FormRow>
        ) : null}

        {v.sourceType === 'internal' ? (
          <>
            <FormField
              label="Internal service"
              hint={viewerIsMcpAdmin
                ? 'More internal services will show up here over time.'
                : `More internal services will show up here over time. ${tSecurity('adminRequired.browser')}`}
            >
              <ChipPicker<string>
                options={(capabilities?.internalProviders ?? FALLBACK_INTERNAL_PROVIDERS)
                  .filter((p) => p.available !== false || p.id === v.internalProvider)
                  .filter((p) => p.id !== BROWSER_PROVIDER_ID || viewerIsMcpAdmin || p.id === v.internalProvider)
                  .map((p) => ({ value: p.id, label: p.label }))}
                value={v.internalProvider}
                onChange={(val) => {
                  // ChipPicker<T> types onChange as T | Set<T> for multi-select;
                  // this usage is single-select, so val is always a plain string.
                  form.setFieldValue('internalProvider', val as string);
                  // Instance keys belong to one provider — reset on switch so a
                  // stale key can't leak through.
                  form.setFieldValue('internalInstanceKey', '');
                }}
              />
            </FormField>

            {instancePicker ? (
              <FormRow cols={1}>
                <FormField label={instancePicker.label} required hint={instancePicker.hint}>
                  {providerInstances.length === 0 ? (
                    <Alert color="yellow" icon={<IconInfoCircle size={16} />}>
                      {instancePicker.empty}
                    </Alert>
                  ) : (
                    <Select
                      placeholder={instancePicker.placeholder}
                      data={providerInstances.map((m) => ({ value: m.key, label: m.label }))}
                      value={v.internalInstanceKey || null}
                      onChange={(val) => form.setFieldValue('internalInstanceKey', val ?? '')}
                    />
                  )}
                </FormField>
              </FormRow>
            ) : (
              <Alert color="gray" icon={<IconInfoCircle size={16} />}>
                {capabilities?.internalProviders?.find((p) => p.id === v.internalProvider)?.description
                  ?? 'No extra configuration needed — this publishes reporting tools for this project.'}
              </Alert>
            )}

            {ownedByAgent ? null : <FormField
              label="Add to hub"
              optional
              hint={capabilities?.mcpHub?.available
                ? 'Publish this tool under an MCP hub so it shows up alongside your other catalogued servers.'
                : `${capabilities?.mcpHub?.enterpriseBuild === false ? notInInstallationMessage('MCP Hubs') : modulePackageUpgradeMessage('mcp-hub')} This tool is still created and callable on its own endpoint.`}
            >
              <Select
                disabled={!capabilities?.mcpHub?.available}
                data={[
                  { value: NO_HUB_VALUE, label: "Don't attach" },
                  ...hubs.map((h) => ({ value: h.id, label: h.name })),
                  { value: NEW_HUB_VALUE, label: '+ Create new hub' },
                ]}
                value={v.hubChoice}
                onChange={(val) => form.setFieldValue('hubChoice', val ?? NO_HUB_VALUE)}
              />
            </FormField>}
            {!ownedByAgent && v.hubChoice === NEW_HUB_VALUE ? (
              <FormRow cols={1}>
                <FormField label="New hub name" required>
                  <TextInput
                    placeholder="Knowledge Base Tools"
                    {...form.getInputProps('newHubName')}
                  />
                </FormField>
              </FormRow>
            ) : null}
          </>
        ) : null}

        {v.sourceType === 'openapi' ? (
          <>
            <FormRow cols={1}>
              <FormField
                label="Upstream base URL"
                optional
                hint="Override the server URL from the OpenAPI spec."
              >
                <TextInput
                  placeholder="https://api.example.com"
                  {...form.getInputProps('upstreamBaseUrl')}
                />
              </FormField>
            </FormRow>
            <FormField label="Specification" required>
              <SpecImportField
                value={v.openApiSpec}
                onChange={(val) => form.setFieldValue('openApiSpec', val)}
                format={v.specFormat}
                onFormatChange={(val) => form.setFieldValue('specFormat', val)}
              />
            </FormField>
          </>
        ) : null}

        {v.sourceType === 'remote' ? (
          <>
            <FormRow cols={1}>
              <FormField label="MCP server URL" required hint="Tools are discovered from this server and proxied through the gateway.">
                <TextInput
                  placeholder="https://mcp.example.com/mcp"
                  {...form.getInputProps('remoteUrl')}
                />
              </FormField>
            </FormRow>
            <FormField label="Upstream transport">
              <ChipPicker<'streamable-http' | 'sse'>
                options={[
                  { value: 'streamable-http', label: 'Streamable HTTP' },
                  { value: 'sse', label: 'SSE (legacy)' },
                ]}
                value={v.remoteTransport}
                onChange={(val) => form.setFieldValue('remoteTransport', val as 'streamable-http' | 'sse')}
              />
            </FormField>
          </>
        ) : null}

        {v.sourceType === 'stdio' ? (
          <>
            {!subprocessEnabled && !sandboxAvailable ? (
              <Alert color="yellow" icon={<IconInfoCircle size={16} />}>
                Stdio execution is disabled on this deployment.
              </Alert>
            ) : null}
            <FormRow cols={2}>
              <FormField label="Runtime" hint={!uvxAvailable && v.stdioRuntime === 'uvx' ? 'uvx not found on the server' : undefined}>
                <ChipPicker<StdioRuntime>
                  options={[
                    { value: 'npx', label: 'npx (Node)' },
                    { value: 'uvx', label: 'uvx (Python)' },
                  ]}
                  value={v.stdioRuntime}
                  onChange={(val) => form.setFieldValue('stdioRuntime', val as StdioRuntime)}
                />
              </FormField>
              <FormField label="Package" required>
                <TextInput
                  placeholder={v.stdioRuntime === 'npx'
                    ? '@modelcontextprotocol/server-everything'
                    : 'mcp-server-fetch'}
                  {...form.getInputProps('stdioPackage')}
                />
              </FormField>
            </FormRow>
            <FormRow cols={1}>
              <FormField label="Arguments" optional hint="Space-separated arguments passed to the package.">
                <TextInput
                  placeholder="--flag value"
                  {...form.getInputProps('stdioArgs')}
                />
              </FormField>
            </FormRow>
            <FormRow cols={1}>
              <FormField label="Environment variables" optional hint="One KEY=value per line. Values are encrypted at rest.">
                <Textarea
                  placeholder={'API_KEY=sk-...\nBASE_URL=https://api.example.com'}
                  minRows={2}
                  autosize
                  styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
                  {...form.getInputProps('stdioEnv')}
                />
              </FormField>
            </FormRow>
            <FormField
              label="Execution mode"
              hint={sandboxAvailable
                ? 'Subprocess spawns per call (npm/uv cache keeps it fast). Sandbox runs the server persistently.'
                : sandboxUnavailableReason}
            >
              <ChipPicker<ExecutionMode>
                options={[
                  ...(viewerIsMcpAdmin ? [{ value: 'subprocess' as const, label: 'Stateless subprocess' }] : []),
                  { value: 'sandbox', label: sandboxAvailable ? 'Persistent sandbox' : 'Persistent sandbox (unavailable)' },
                ]}
                value={v.executionMode}
                onChange={(val) => {
                  if (val === 'sandbox' && !sandboxAvailable) return;
                  form.setFieldValue('executionMode', val as ExecutionMode);
                }}
              />
            </FormField>
            {!viewerIsMcpAdmin ? (
              <Alert color="gray" icon={<IconInfoCircle size={16} />} data-testid="stdio-admin-required">
                {tSecurity('adminRequired.subprocess')} {tSecurity('adminRequired.stdioSource')}
              </Alert>
            ) : null}
            {v.executionMode === 'sandbox' ? (
              <Alert color="blue" icon={<IconInfoCircle size={16} />} title={tSecurity('sandboxShared.title')} data-testid="sandbox-shared-note">
                {tSecurity('sandboxShared.text')}
              </Alert>
            ) : null}
            {v.executionMode === 'sandbox' ? (
              <FormRow cols={2}>
                <FormField label="CPU cores">
                  <Select
                    data={['0.5', '1', '2', '4']}
                    value={v.sandboxCpu}
                    onChange={(val) => form.setFieldValue('sandboxCpu', val ?? '1')}
                  />
                </FormField>
                <FormField label="Memory (MB)">
                  <Select
                    data={['256', '512', '1024', '2048', '4096']}
                    value={v.sandboxMemory}
                    onChange={(val) => form.setFieldValue('sandboxMemory', val ?? '512')}
                  />
                </FormField>
              </FormRow>
            ) : null}
          </>
        ) : null}
      </FormSection>

      {v.sourceType !== 'stdio' && v.sourceType !== 'internal' && v.sourceType !== 'composite' ? (
        <FormSection
          number={3}
          title="Upstream authentication"
          description="How the gateway authenticates against the upstream API or MCP server. Secrets are encrypted at rest."
          done={validAuth}
        >
          <FormField label="Authentication type">
            <ChipPicker<AuthType>
              options={[
                { value: 'none', label: 'None' },
                { value: 'token', label: 'Bearer token' },
                { value: 'header', label: 'Custom header' },
                { value: 'basic', label: 'Basic auth' },
                { value: 'console_identity', label: 'Cognipeer identity' },
                // OAuth connections are for remote MCP servers.
                ...(v.sourceType === 'remote' ? [{ value: 'oauth2' as const, label: tOAuth('authLabel') }] : []),
                { value: 'workload_grant', label: tWorkload('optionLabel') },
              ]}
              value={v.authType}
              onChange={(val) => form.setFieldValue('authType', val as AuthType)}
            />
          </FormField>

          {v.authType === 'oauth2' && v.sourceType === 'remote' ? (
            <McpOAuthFields
              values={v.oauth}
              onChange={(next) => form.setFieldValue('oauth', next)}
              errors={form.errors.oauth ? mcpOAuthErrors(v.oauth, tOAuth) : undefined}
              remoteUrl={v.remoteUrl}
              capabilities={capabilities?.oauth}
            />
          ) : null}

          {v.authType === 'token' ? (
            <FormRow cols={1}>
              <FormField label="Bearer token" required>
                <PasswordInput
                  autoComplete="off"
                  placeholder="sk-..."
                  {...form.getInputProps('authToken')}
                />
              </FormField>
            </FormRow>
          ) : null}

          {v.authType === 'header' ? (
            <FormRow cols={2}>
              <FormField label="Header name" required>
                <TextInput
                  autoComplete="off"
                  placeholder="X-API-Key"
                  {...form.getInputProps('authHeaderName')}
                />
              </FormField>
              <FormField label="Header value" required>
                <PasswordInput
                  autoComplete="off"
                  placeholder="your-api-key"
                  {...form.getInputProps('authHeaderValue')}
                />
              </FormField>
            </FormRow>
          ) : null}

          {v.authType === 'basic' ? (
            <FormRow cols={2}>
              <FormField label="Username" required>
                <TextInput
                  autoComplete="off"
                  placeholder="admin"
                  {...form.getInputProps('authUsername')}
                />
              </FormField>
              <FormField label="Password" required>
                <PasswordInput
                  autoComplete="off"
                  placeholder="••••••••"
                  {...form.getInputProps('authPassword')}
                />
              </FormField>
            </FormRow>
          ) : null}

          {v.authType === 'console_identity' ? (
            <ConsoleIdentityNote info={capabilities?.consoleIdentity} />
          ) : null}

          {v.authType === 'workload_grant' ? (
            <WorkloadGrantFields
              values={v.workloadGrant}
              onChange={(next) => form.setFieldValue('workloadGrant', next)}
              info={capabilities?.consoleIdentity}
            />
          ) : null}
        </FormSection>
      ) : null}

      {ownedByAgent ? null : (
      <FormSection
        number={v.sourceType === 'stdio' || v.sourceType === 'internal' || v.sourceType === 'composite' ? 3 : 4}
        title="Endpoint exposure"
        description="Which protocols this server is reachable on, and how callers authenticate."
        done={validExposure}
      >
        <FormField label="Protocols" hint="At least one protocol must stay enabled.">
          <ChipPicker<string>
            multiple
            options={[
              { value: 'streamable-http', label: 'Streamable HTTP (JSON-RPC)' },
              { value: 'sse', label: 'SSE (legacy)' },
            ]}
            value={new Set([
              ...(v.protocolHttp ? ['streamable-http'] : []),
              ...(v.protocolSse ? ['sse'] : []),
            ])}
            onChange={(next) => {
              const set = next instanceof Set ? next : new Set([next]);
              form.setFieldValue('protocolHttp', set.has('streamable-http'));
              form.setFieldValue('protocolSse', set.has('sse'));
            }}
          />
        </FormField>
        {readsInternalData && v.accessMode === 'public' ? (
          <Alert color="orange" icon={<IconInfoCircle size={16} />}>
            {compositeHasInternalMember
              ? 'This composite includes an internal-service member, which reads tenant-private data.'
              : 'This is an internal-service server, which reads tenant-private data.'}
            {' '}A public URL means anyone who has it can read that data with no authentication —
            make sure that is really what you want before saving.
          </Alert>
        ) : null}
        <FormField
          label="Access mode"
          hint={tokenOnly
            ? 'This server\'s tools reach past Cognipeer (a browser goes to any address Cognipeer can, a sandbox runs code), so it takes an API token only. Callers send a Cognipeer API token (PAT) in the Authorization header.'
            : v.accessMode === 'public'
              ? 'Anyone with the URL can call this server — treat it like a webhook URL.'
              : viewerIsMcpAdmin
                ? 'Callers must send a Cognipeer API token (PAT) in the Authorization header.'
                : `Callers must send a Cognipeer API token (PAT) in the Authorization header. ${tSecurity('adminRequired.publicExposure')}`}
        >
          <ChipPicker<AccessMode>
            options={tokenOnly || !viewerIsMcpAdmin
              ? [{ value: 'token', label: 'API token required' }]
              : [
                { value: 'token', label: 'API token required' },
                { value: 'public', label: 'Public URL (no auth)' },
              ]}
            value={v.accessMode}
            onChange={(val) => form.setFieldValue('accessMode', val as AccessMode)}
          />
        </FormField>
        {v.accessMode === 'token' ? (
          <FormField label={tHeader('create.label')} hint={tHeader('create.hint')}>
            <Switch
              label={tHeader('switch.label')}
              checked={v.headerAuthEnabled}
              onChange={(event) => {
                const on = event.currentTarget.checked;
                form.setFieldValue('headerAuthEnabled', on);
                // Offered the first time it is switched on; an edited name is kept.
                if (on && !v.headerAuthName.trim()) form.setFieldValue('headerAuthName', MCP_HEADER_NAME_EXAMPLE);
              }}
            />
          </FormField>
        ) : null}
        {headerAuthOn ? (
          <FormField
            label={tHeader('name.label')}
            hint={tokenOnly ? tHeader('name.hint') : `${tHeader('name.hint')} ${tHeader('create.secretHint')}`}
          >
            <TextInput
              aria-label={tHeader('name.label')}
              placeholder={tHeader('name.placeholder')}
              value={v.headerAuthName}
              maxLength={MCP_HEADER_NAME_MAX_LENGTH}
              autoComplete="off"
              spellCheck={false}
              styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
              error={headerNameError}
              onChange={(e) => form.setFieldValue('headerAuthName', e.currentTarget.value)}
            />
          </FormField>
        ) : null}
        {v.accessMode === 'public' ? (
          <FormField
            label="Custom path"
            optional
            hint={tSecurity('publicPath.hint')}
          >
            <TextInput
              placeholder="e.g. acme-support-tools"
              value={v.endpointSlug}
              onChange={(e) => form.setFieldValue('endpointSlug', e.currentTarget.value)}
            />
          </FormField>
        ) : null}
      </FormSection>

      )}

      <FormSection
        number={(v.sourceType === 'stdio' || v.sourceType === 'internal' || v.sourceType === 'composite' ? 4 : 5) - (ownedByAgent ? 1 : 0)}
        title="Guardrail"
        description="The guardrail that checks this server's tool calls (tool.pre and tool.post). Its own mode applies."
        done
      >
        {capabilities && !guardrailAvailable ? (
          <Alert color="gray" icon={<IconInfoCircle size={16} />}>
            Tool-call checks are not wired on this deployment. The selection is saved and applies as
            soon as they are.
          </Alert>
        ) : null}
        <FormField
          label="Guardrail"
          hint={selectedGuardrail
            ? MCP_GUARDRAIL_MODE_HINTS[selectedGuardrail.mode]
            : 'Optional. Choose one of your guardrails, or create one from a template; edit them under Guardrails.'}
        >
          <Group gap="xs" wrap="nowrap" align="center">
            <Select
              style={{ flex: 1 }}
              clearable
              searchable
              placeholder="No guardrail"
              nothingFoundMessage="No guardrail found"
              data={mcpGuardrailSelectData(guardrails, v.guardrailKey || null)}
              value={v.guardrailKey || null}
              onChange={(val) => form.setFieldValue('guardrailKey', val ?? '')}
            />
            <McpGuardrailTemplateMenu
              onCreated={(created) => {
                setGuardrails((prev) => [...prev.filter((g) => g.key !== created.key), created]);
                form.setFieldValue('guardrailKey', created.key);
              }}
            />
          </Group>
        </FormField>
        {startsWithDefaultCheck ? (
          <Alert color="blue" variant="light" icon={<IconInfoCircle size={16} />} data-testid="create-default-result-check-note">
            {tSecurity('guardrail.defaultCheckNote')}
          </Alert>
        ) : null}
        {selectedGuardrail && !selectedGuardrail.toolBound ? (
          <Alert color="yellow" icon={<IconInfoCircle size={16} />}>
            “{selectedGuardrail.name}” has no tool.pre or tool.post hook enabled, so it checks nothing on
            this server’s calls yet. Add a tool hook to it under Guardrails.
          </Alert>
        ) : null}
      </FormSection>
    </FormShell>
  );
}
