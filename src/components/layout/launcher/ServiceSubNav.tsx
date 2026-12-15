'use client';

import { Fragment } from 'react';
import { useTranslations } from '@/lib/i18n';
import type { DashboardServiceDefinition } from '@/lib/utils/dashboardServices';
import { ActionIcon, Text, Tooltip } from '@mantine/core';
import {
  IconActivity,
  IconAlertTriangle,
  IconDatabaseImport,
  IconArrowLeftRight,
  IconArrowsSort,
  IconArrowsSplit,
  IconBell,
  IconBook,
  IconBox,
  IconBrain,
  IconBug,
  IconBulb,
  IconCalculator,
  IconChecklist,
  IconClipboardText,
  IconCode,
  IconCoins,
  IconDatabase,
  IconDeviceLaptop,
  IconDevices,
  IconExternalLink,
  IconFolder,
  IconHeartbeat,
  IconHistory,
  IconLayoutDashboard,
  IconLayoutGrid,
  IconListCheck,
  IconMessage,
  IconMessages,
  IconMicrophone,
  IconPhone,
  IconPigMoney,
  IconPin,
  IconPinFilled,
  IconPlayerPlay,
  IconPlug,
  IconPlugConnected,
  IconReportAnalytics,
  IconChartHistogram,
  IconStethoscope,
  IconRobot,
  IconRoute,
  IconPhoto,
  IconScan,
  IconShieldCheck,
  IconScale,
  IconServer,
  IconSettings,
  IconShield,
  IconShieldLock,
  IconSparkles,
  IconStack2,
  IconTimeline,
  IconTool,
  IconTrendingUp,
  IconUsersGroup,
  IconVector,
  IconVolume,
  IconWebhook,
  IconWorld,
  type Icon,
} from '@tabler/icons-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  useIntentPrefetch,
  usePendingNavigationKey,
} from '@/components/common/navigation/useNavigationFeedback';
import { isNavigationPendingFor } from '@/lib/navigation/navigationProgress';
import type { PermissionService } from '@/lib/security/rbac';
import classes from './LauncherShell.module.css';

export interface SubNavItem {
  id: string;
  label: string;
  /** A key of the `navigation` messages; when set it is shown instead of `label`, in the viewer's language. */
  labelKey?: string;
  /**
   * Starts a titled group: a `navigation` message key drawn as a heading above
   * this item; the items after it belong to the group until the next item that
   * starts one.
   */
  sectionKey?: string;
  href: string;
  icon: Icon;
  badge?: number | string;
  matcher?: (pathname: string, search: URLSearchParams) => boolean;
  /**
   * An item that belongs to another permission service than the section it sits
   * in (Webhooks, in Agents): shown only to someone who can use that service.
   */
  requiresService?: PermissionService;
  /** Shown to tenant owners and admins only (OAuth apps, in Connectors). */
  tenantAdminOnly?: boolean;
  /**
   * The service's own page under the service's own name (Agents › Agents). The single left menu does not repeat it
   * under the service (the service's row is that page); its step-by-step style calls it "All {service}".
   */
  sameAsService?: boolean;
}

/**
 * Drops the items the viewer has no access to; an item without `requiresService`
 * or `tenantAdminOnly` always stays. `isTenantAdmin` defaults to true so callers
 * that only judge by permission service keep their behaviour.
 */
export function visibleSubNavItems(
  items: SubNavItem[] | undefined,
  canUse: (service: PermissionService) => boolean,
  isTenantAdmin = true,
): SubNavItem[] | undefined {
  return items?.filter(
    (item) => (!item.requiresService || canUse(item.requiresService)) && (!item.tenantAdminOnly || isTenantAdmin),
  );
}

/** Model categories surfaced as their own sub-nav entries under the Models service. */
const MODEL_TYPE_KEYS = ['llm', 'embedding', 'rerank', 'stt', 'tts', 'ocr', 'image', 'moderation', 'decision'];

export const SUBNAV_CONFIG: Record<string, SubNavItem[]> = {
  browser: [
    {
      id: 'browsers',
      label: 'Browsers',
      sameAsService: true,
      href: '/dashboard/browser',
      icon: IconWorld,
      // A browser's own detail page belongs to this entry, but the sibling
      // sections below live under the same path prefix — so match the list
      // route exactly, then anything that is not one of them.
      matcher: (p) =>
        p === '/dashboard/browser' ||
        (p.startsWith('/dashboard/browser/') &&
          !p.startsWith('/dashboard/browser/sessions') &&
          !p.startsWith('/dashboard/browser/flows') &&
          !p.startsWith('/dashboard/browser/playground')),
    },
    {
      id: 'sessions',
      label: 'Sessions',
      href: '/dashboard/browser/sessions',
      icon: IconHistory,
      matcher: (p) => p.startsWith('/dashboard/browser/sessions'),
    },
    {
      id: 'flows',
      label: 'Flows',
      href: '/dashboard/browser/flows',
      icon: IconArrowsSplit,
      matcher: (p) => p.startsWith('/dashboard/browser/flows'),
    },
    {
      id: 'playground',
      label: 'Playground',
      href: '/dashboard/browser/playground',
      icon: IconPlayerPlay,
      matcher: (p) => p.startsWith('/dashboard/browser/playground'),
    },
  ],
  sandbox: [
    {
      id: 'overview',
      label: 'Overview',
      href: '/dashboard/sandbox',
      icon: IconLayoutDashboard,
      matcher: (p) => p === '/dashboard/sandbox',
    },
    {
      id: 'instances',
      label: 'Sandboxes',
      href: '/dashboard/sandbox/instances',
      icon: IconBox,
      matcher: (p) => p.startsWith('/dashboard/sandbox/instances'),
    },
    {
      id: 'templates',
      label: 'Templates',
      href: '/dashboard/sandbox/templates',
      icon: IconCode,
      matcher: (p) => p.startsWith('/dashboard/sandbox/templates'),
    },
    {
      id: 'volumes',
      label: 'Volumes',
      href: '/dashboard/sandbox/volumes',
      icon: IconDatabase,
      matcher: (p) => p.startsWith('/dashboard/sandbox/volumes'),
    },
    {
      id: 'playground',
      label: 'Playground',
      href: '/dashboard/sandbox/playground',
      icon: IconPlayerPlay,
      matcher: (p) => p.startsWith('/dashboard/sandbox/playground'),
    },
    {
      id: 'settings',
      label: 'Settings',
      href: '/dashboard/sandbox/settings',
      icon: IconSettings,
      matcher: (p) => p.startsWith('/dashboard/sandbox/settings'),
    },
  ],
  evaluations: [
    {
      id: 'targets',
      label: 'Targets',
      href: '/dashboard/evaluations',
      icon: IconRobot,
      matcher: (p) =>
        p === '/dashboard/evaluations' ||
        (p.startsWith('/dashboard/evaluations') &&
          !p.startsWith('/dashboard/evaluations/datasets') &&
          !p.startsWith('/dashboard/evaluations/suites') &&
          !p.startsWith('/dashboard/evaluations/runs') &&
          !p.startsWith('/dashboard/evaluations/api')),
    },
    {
      id: 'datasets',
      label: 'Datasets',
      href: '/dashboard/evaluations/datasets',
      icon: IconDatabase,
      matcher: (p) => p.startsWith('/dashboard/evaluations/datasets'),
    },
    {
      id: 'suites',
      label: 'Suites',
      href: '/dashboard/evaluations/suites',
      icon: IconChecklist,
      matcher: (p) => p.startsWith('/dashboard/evaluations/suites'),
    },
    {
      id: 'runs',
      label: 'Runs',
      href: '/dashboard/evaluations/runs',
      icon: IconPlayerPlay,
      matcher: (p) => p.startsWith('/dashboard/evaluations/runs'),
    },
    {
      id: 'api',
      label: 'API',
      href: '/dashboard/evaluations/api',
      icon: IconCode,
      matcher: (p) => p.startsWith('/dashboard/evaluations/api'),
    },
  ],
  redteam: [
    {
      id: 'overview',
      label: 'Overview',
      href: '/dashboard/redteam/overview',
      icon: IconReportAnalytics,
      matcher: (p) => p.startsWith('/dashboard/redteam/overview'),
    },
    {
      id: 'campaigns',
      label: 'Campaigns',
      href: '/dashboard/redteam',
      icon: IconShield,
      matcher: (p) =>
        p === '/dashboard/redteam' ||
        (p.startsWith('/dashboard/redteam') &&
          !p.startsWith('/dashboard/redteam/runs') &&
          !p.startsWith('/dashboard/redteam/probes') &&
          !p.startsWith('/dashboard/redteam/overview') &&
          !p.startsWith('/dashboard/redteam/policy') &&
          !p.startsWith('/dashboard/redteam/compliance') &&
          !p.startsWith('/dashboard/redteam/api')),
    },
    {
      id: 'policy',
      label: 'Policy Probes',
      href: '/dashboard/redteam/policy',
      icon: IconShieldLock,
      matcher: (p) => p.startsWith('/dashboard/redteam/policy'),
    },
    {
      id: 'runs',
      label: 'Scans',
      href: '/dashboard/redteam/runs',
      icon: IconPlayerPlay,
      matcher: (p) => p.startsWith('/dashboard/redteam/runs'),
    },
    {
      id: 'probes',
      label: 'Probes',
      href: '/dashboard/redteam/probes',
      icon: IconBug,
      matcher: (p) => p.startsWith('/dashboard/redteam/probes'),
    },
    {
      id: 'compliance',
      label: 'Compliance',
      labelKey: 'redteamCompliance',
      href: '/dashboard/redteam/compliance',
      icon: IconScale,
      matcher: (p) => p.startsWith('/dashboard/redteam/compliance'),
    },
    {
      id: 'api',
      label: 'API',
      href: '/dashboard/redteam/api',
      icon: IconCode,
      matcher: (p) => p.startsWith('/dashboard/redteam/api'),
    },
  ],
  analysis: [
    {
      id: 'definitions',
      label: 'Definitions',
      href: '/dashboard/analysis',
      icon: IconClipboardText,
      matcher: (p) =>
        p === '/dashboard/analysis' ||
        (p.startsWith('/dashboard/analysis') &&
          !p.startsWith('/dashboard/analysis/conversations') &&
          !p.startsWith('/dashboard/analysis/runs') &&
          !p.startsWith('/dashboard/analysis/review') &&
          !p.startsWith('/dashboard/analysis/results')),
    },
    {
      id: 'conversations',
      label: 'Conversations',
      href: '/dashboard/analysis/conversations',
      icon: IconMessages,
      matcher: (p) => p.startsWith('/dashboard/analysis/conversations'),
    },
    {
      id: 'runs',
      label: 'Runs',
      href: '/dashboard/analysis/runs',
      icon: IconReportAnalytics,
      matcher: (p) => p.startsWith('/dashboard/analysis/runs'),
    },
    {
      id: 'review',
      label: 'Review',
      href: '/dashboard/analysis/review',
      icon: IconListCheck,
      matcher: (p) => p.startsWith('/dashboard/analysis/review') || p.startsWith('/dashboard/analysis/results'),
    },
  ],
  tracing: [
    {
      id: 'overview',
      label: 'Overview',
      href: '/dashboard/tracing',
      icon: IconLayoutDashboard,
      matcher: (p) =>
        p === '/dashboard/tracing' ||
        (p.startsWith('/dashboard/tracing') &&
          !p.startsWith('/dashboard/tracing/health') &&
          !p.startsWith('/dashboard/tracing/sessions') &&
          !p.startsWith('/dashboard/tracing/threads') &&
          !p.startsWith('/dashboard/tracing/flows') &&
          !p.startsWith('/dashboard/tracing/agents')),
    },
    {
      // Enterprise: the health scoreboard of every entity type (a placeholder page in the community build).
      id: 'health',
      label: 'Health',
      labelKey: 'entityHealth',
      href: '/dashboard/tracing/health',
      icon: IconHeartbeat,
      matcher: (p) => p.startsWith('/dashboard/tracing/health'),
    },
    {
      id: 'sessions',
      label: 'Sessions',
      href: '/dashboard/tracing/sessions',
      icon: IconTimeline,
      matcher: (p) => p.startsWith('/dashboard/tracing/sessions'),
    },
    {
      id: 'threads',
      label: 'Threads',
      href: '/dashboard/tracing/threads',
      icon: IconMessage,
      matcher: (p) => p.startsWith('/dashboard/tracing/threads'),
    },
    {
      id: 'agents',
      label: 'Agents',
      href: '/dashboard/tracing/agents',
      icon: IconRobot,
      matcher: (p) => p.startsWith('/dashboard/tracing/agents'),
    },
    {
      // Runs of every flow (test runs, agent calls, API, schedules). Hidden without `flows` access.
      id: 'flow-runs',
      label: 'Flow runs',
      labelKey: 'flowRuns',
      href: '/dashboard/tracing/flows',
      icon: IconRoute,
      matcher: (p) => p.startsWith('/dashboard/tracing/flows'),
      requiresService: 'flows',
    },
  ],
  cost: [
    {
      id: 'models',
      label: 'Model costs',
      href: '/dashboard/cost',
      icon: IconCoins,
      matcher: (p) =>
        p === '/dashboard/cost' ||
        (p.startsWith('/dashboard/cost') &&
          !p.startsWith('/dashboard/cost/agents') &&
          !p.startsWith('/dashboard/cost/cost-centres') &&
          !p.startsWith('/dashboard/cost/budgets') &&
          !p.startsWith('/dashboard/cost/pricing') &&
          !p.startsWith('/dashboard/cost/reports') &&
          !p.startsWith('/dashboard/cost/forecast') &&
          !p.startsWith('/dashboard/cost/recommendations') &&
          !p.startsWith('/dashboard/cost/analysis') &&
          !p.startsWith('/dashboard/cost/prescriptions') &&
          !p.startsWith('/dashboard/cost/parity')),
    },
    {
      id: 'agents',
      label: 'Agent costs',
      href: '/dashboard/cost/agents',
      icon: IconRobot,
      matcher: (p) => p.startsWith('/dashboard/cost/agents'),
    },
    {
      id: 'cost-centres',
      label: 'Cost centres',
      labelKey: 'costCentres',
      href: '/dashboard/cost/cost-centres',
      icon: IconUsersGroup,
      matcher: (p) => p.startsWith('/dashboard/cost/cost-centres'),
    },
    {
      id: 'budgets',
      label: 'Budgets',
      labelKey: 'costBudgets',
      href: '/dashboard/cost/budgets',
      icon: IconPigMoney,
      matcher: (p) => p.startsWith('/dashboard/cost/budgets'),
    },
    {
      id: 'analysis',
      label: 'Analysis',
      href: '/dashboard/cost/analysis',
      icon: IconChartHistogram,
      matcher: (p) => p.startsWith('/dashboard/cost/analysis'),
    },
    {
      id: 'prescriptions',
      label: 'Prescriptions',
      href: '/dashboard/cost/prescriptions',
      icon: IconStethoscope,
      matcher: (p) => p.startsWith('/dashboard/cost/prescriptions'),
    },
    {
      // EE overlay routes (abacus module) — community builds without the
      // overlay 404 here; the API behind them is enterprise-402 gated anyway.
      id: 'recommendations',
      label: 'Recommendations',
      href: '/dashboard/cost/recommendations',
      icon: IconBulb,
      matcher: (p) =>
        p.startsWith('/dashboard/cost/recommendations') ||
        (p.startsWith('/dashboard/abacus') && !p.startsWith('/dashboard/abacus/parity')),
    },
    {
      id: 'parity',
      label: 'Parity tests',
      href: '/dashboard/cost/parity',
      icon: IconChecklist,
      matcher: (p) =>
        p.startsWith('/dashboard/cost/parity') || p.startsWith('/dashboard/abacus/parity'),
    },
    {
      id: 'pricing',
      label: 'Pricing',
      href: '/dashboard/cost/pricing',
      icon: IconCalculator,
      matcher: (p) => p.startsWith('/dashboard/cost/pricing'),
    },
    {
      id: 'reports',
      label: 'Reports',
      href: '/dashboard/cost/reports',
      icon: IconReportAnalytics,
      matcher: (p) => p.startsWith('/dashboard/cost/reports'),
    },
    {
      id: 'forecast',
      label: 'Forecast',
      href: '/dashboard/cost/forecast',
      icon: IconTrendingUp,
      matcher: (p) => p.startsWith('/dashboard/cost/forecast'),
    },
  ],

  // Enterprise `governance` module: tracking only (a placeholder page in the community build). Grouped by three
  // questions: what is in use, who uses it, what to do; Sources is the setup. Screens that belong to an item are its tabs.
  governance: [
    {
      id: 'overview',
      label: 'Overview',
      href: '/dashboard/governance',
      icon: IconLayoutDashboard,
      matcher: (p) => p === '/dashboard/governance',
    },
    {
      id: 'agents',
      label: 'Agents',
      sectionKey: 'govInUse',
      href: '/dashboard/governance/agents',
      icon: IconRobot,
      matcher: (p) => p.startsWith('/dashboard/governance/agents'),
    },
    {
      id: 'mcp',
      label: 'MCP',
      href: '/dashboard/governance/mcp',
      icon: IconPlugConnected,
      matcher: (p) => p.startsWith('/dashboard/governance/mcp'),
    },
    {
      id: 'activity',
      label: 'Activity',
      sectionKey: 'govWhoUses',
      href: '/dashboard/governance/activity',
      icon: IconActivity,
      matcher: (p) => p.startsWith('/dashboard/governance/activity'),
    },
    {
      id: 'people',
      label: 'People',
      href: '/dashboard/governance/people',
      icon: IconUsersGroup,
      matcher: (p) => p.startsWith('/dashboard/governance/people'),
    },
    {
      id: 'queue',
      label: 'Work queue',
      sectionKey: 'govToDo',
      href: '/dashboard/governance/queue',
      icon: IconAlertTriangle,
      matcher: (p) =>
        p.startsWith('/dashboard/governance/queue') ||
        p.startsWith('/dashboard/governance/findings') ||
        p.startsWith('/dashboard/governance/inbox'),
    },
    {
      id: 'policies',
      label: 'Policies',
      href: '/dashboard/governance/policies',
      icon: IconShieldCheck,
      matcher: (p) => p.startsWith('/dashboard/governance/policies') || p.startsWith('/dashboard/governance/rules'),
    },
    {
      id: 'sources',
      label: 'Sources',
      sectionKey: 'govSetup',
      href: '/dashboard/governance/sources',
      icon: IconDatabaseImport,
      matcher: (p) =>
        p.startsWith('/dashboard/governance/sources') ||
        p.startsWith('/dashboard/governance/settings') ||
        p.startsWith('/dashboard/governance/apps'),
    },
  ],

  'ai-app-gateway': [
    {
      id: 'gateways',
      label: 'Gateways',
      href: '/dashboard/ai-app-gateway',
      icon: IconPlug,
      matcher: (p) =>
        p === '/dashboard/ai-app-gateway' ||
        (p.startsWith('/dashboard/ai-app-gateway/') && !p.startsWith('/dashboard/ai-app-gateway/reports')),
    },
    {
      id: 'reports',
      label: 'Reports',
      href: '/dashboard/ai-app-gateway/reports',
      icon: IconReportAnalytics,
      matcher: (p) => p.startsWith('/dashboard/ai-app-gateway/reports'),
    },
  ],
  vector: [
    {
      id: 'indexes',
      label: 'Indexes',
      href: '/dashboard/vector',
      icon: IconDatabase,
      matcher: (p) =>
        p === '/dashboard/vector' ||
        (p.startsWith('/dashboard/vector/') &&
          !p.startsWith('/dashboard/vector/migrations')),
    },
    {
      id: 'migrations',
      label: 'Migrations',
      href: '/dashboard/vector/migrations',
      icon: IconArrowLeftRight,
      matcher: (p) => p.startsWith('/dashboard/vector/migrations'),
    },
  ],
  models: [
    {
      id: 'all',
      label: 'All models',
      href: '/dashboard/models',
      icon: IconStack2,
      // Active on the list with no type filter and on every model detail/edit page.
      matcher: (p, s) =>
        p.startsWith('/dashboard/models') &&
        !MODEL_TYPE_KEYS.includes(s.get('type') ?? '') &&
        s.get('type') !== 'dynamic',
    },
    {
      id: 'llm',
      label: 'LLM',
      href: '/dashboard/models?type=llm',
      icon: IconBrain,
      matcher: (p, s) => p === '/dashboard/models' && s.get('type') === 'llm',
    },
    {
      id: 'dynamic-llm',
      label: 'Dynamic LLM',
      href: '/dashboard/models?type=dynamic',
      icon: IconArrowsSplit,
      matcher: (p, s) =>
        p === '/dashboard/models' && s.get('type') === 'dynamic',
    },
    {
      id: 'embedding',
      label: 'Embedding',
      href: '/dashboard/models?type=embedding',
      icon: IconVector,
      matcher: (p, s) =>
        p === '/dashboard/models' && s.get('type') === 'embedding',
    },
    {
      id: 'rerank',
      label: 'Rerank',
      href: '/dashboard/models?type=rerank',
      icon: IconArrowsSort,
      matcher: (p, s) =>
        p === '/dashboard/models' && s.get('type') === 'rerank',
    },
    {
      id: 'stt',
      label: 'Speech-to-Text',
      href: '/dashboard/models?type=stt',
      icon: IconMicrophone,
      matcher: (p, s) => p === '/dashboard/models' && s.get('type') === 'stt',
    },
    {
      id: 'tts',
      label: 'Text-to-Speech',
      href: '/dashboard/models?type=tts',
      icon: IconVolume,
      matcher: (p, s) => p === '/dashboard/models' && s.get('type') === 'tts',
    },
    {
      id: 'ocr',
      label: 'OCR',
      href: '/dashboard/models?type=ocr',
      icon: IconScan,
      matcher: (p, s) => p === '/dashboard/models' && s.get('type') === 'ocr',
    },
    {
      id: 'image',
      label: 'Image Generation',
      href: '/dashboard/models?type=image',
      icon: IconPhoto,
      matcher: (p, s) => p === '/dashboard/models' && s.get('type') === 'image',
    },
    {
      id: 'moderation',
      label: 'Moderation',
      href: '/dashboard/models?type=moderation',
      icon: IconShieldCheck,
      matcher: (p, s) => p === '/dashboard/models' && s.get('type') === 'moderation',
    },
    {
      id: 'decision',
      label: 'Decision',
      href: '/dashboard/models?type=decision',
      icon: IconScale,
      matcher: (p, s) => p === '/dashboard/models' && s.get('type') === 'decision',
    },
  ],
  files: [
    {
      id: 'buckets',
      label: 'Buckets',
      href: '/dashboard/files',
      icon: IconFolder,
      matcher: (p) => p.startsWith('/dashboard/files'),
    },
  ],
  rag: [
    {
      id: 'overview',
      label: 'Knowledge Engine',
      href: '/dashboard/rag',
      icon: IconBook,
      matcher: (p) => p.startsWith('/dashboard/rag'),
    },
  ],
  reranker: [
    {
      id: 'overview',
      label: 'Rerankers',
      href: '/dashboard/reranker',
      icon: IconBook,
      matcher: (p) => p.startsWith('/dashboard/reranker'),
    },
  ],
  websearch: [
    {
      id: 'instances',
      label: 'Instances',
      href: '/dashboard/websearch',
      icon: IconWorld,
      matcher: (p) => p.startsWith('/dashboard/websearch'),
    },
  ],
  realtime: [
    {
      id: 'models',
      label: 'Realtime models',
      href: '/dashboard/realtime',
      icon: IconLayoutDashboard,
      matcher: (p) =>
        p === '/dashboard/realtime' ||
        p.startsWith('/dashboard/realtime/models'),
    },
    {
      id: 'playground',
      label: 'Playground',
      href: '/dashboard/realtime/playground',
      icon: IconSparkles,
      matcher: (p) => p.startsWith('/dashboard/realtime/playground'),
    },
    {
      id: 'sessions',
      label: 'Sessions',
      href: '/dashboard/realtime/sessions',
      icon: IconTimeline,
      matcher: (p) => p.startsWith('/dashboard/realtime/sessions'),
    },
    {
      id: 'telephony',
      label: 'Telephony',
      href: '/dashboard/realtime/telephony',
      icon: IconPhone,
      matcher: (p) => p.startsWith('/dashboard/realtime/telephony'),
    },
  ],
  agents: [
    {
      id: 'list',
      label: 'Agents',
      sameAsService: true,
      href: '/dashboard/agents',
      icon: IconLayoutDashboard,
      matcher: (p) =>
        p.startsWith('/dashboard/agents') &&
        !p.startsWith('/dashboard/agents/tools') &&
        !p.startsWith('/dashboard/agents/skills') &&
        !p.startsWith('/dashboard/agents/webhooks') &&
        // The project-wide lists; an agent's own `/dashboard/agents/<id>/sessions/<sid>` stays here.
        p !== '/dashboard/agents/sessions' &&
        !p.startsWith('/dashboard/agents/sessions/'),
    },
    {
      id: 'tools',
      label: 'Tools',
      href: '/dashboard/agents/tools',
      icon: IconTool,
      matcher: (p) => p.startsWith('/dashboard/agents/tools'),
    },
    {
      id: 'skills',
      label: 'Skills',
      href: '/dashboard/agents/skills',
      icon: IconBulb,
      matcher: (p) => p.startsWith('/dashboard/agents/skills'),
    },
    {
      // Project / tenant level (not per agent), about what agents do — sessions,
      // approvals, budgets, runs, triggers. Used to sit under Settings.
      id: 'webhooks',
      label: 'Webhooks',
      labelKey: 'webhooks',
      href: '/dashboard/agents/webhooks',
      icon: IconWebhook,
      matcher: (p) => p.startsWith('/dashboard/agents/webhooks'),
      requiresService: 'webhooks',
    },
    {
      // Every agent's sessions in one place: the ones in progress, and all of them.
      id: 'sessions-active',
      label: 'Active',
      labelKey: 'agentSessionsActive',
      sectionKey: 'agentSessions',
      href: '/dashboard/agents/sessions?view=active',
      icon: IconActivity,
      matcher: (p, s) => p === '/dashboard/agents/sessions' && s.get('view') === 'active',
    },
    {
      id: 'sessions-all',
      label: 'All',
      labelKey: 'agentSessionsAll',
      href: '/dashboard/agents/sessions',
      icon: IconMessages,
      matcher: (p, s) => p === '/dashboard/agents/sessions' && s.get('view') !== 'active',
    },
  ],
  mcp: [
    {
      id: 'servers',
      label: 'Servers',
      href: '/dashboard/mcp',
      icon: IconServer,
      matcher: (p) =>
        p.startsWith('/dashboard/mcp') &&
        !p.startsWith('/dashboard/mcp/monitor') &&
        !p.startsWith('/dashboard/mcp/hubs'),
    },
    {
      id: 'hubs',
      label: 'MCP Hubs',
      href: '/dashboard/mcp/hubs',
      icon: IconStack2,
      matcher: (p) => p.startsWith('/dashboard/mcp/hubs'),
    },
    {
      id: 'monitor',
      label: 'Monitor',
      href: '/dashboard/mcp/monitor',
      icon: IconTimeline,
      matcher: (p) => p.startsWith('/dashboard/mcp/monitor'),
    },
  ],
  connectors: [
    {
      id: 'catalog',
      label: 'Catalog',
      labelKey: 'connectorsCatalog',
      href: '/dashboard/connectors/catalog',
      icon: IconLayoutGrid,
      matcher: (p) => p.startsWith('/dashboard/connectors/catalog'),
    },
    {
      id: 'installed',
      label: 'Installed',
      labelKey: 'connectorsInstalled',
      href: '/dashboard/connectors',
      icon: IconPlugConnected,
      // A connector's own page (/dashboard/connectors/<id>) stays here; its static siblings do not.
      matcher: (p) =>
        p === '/dashboard/connectors' ||
        (p.startsWith('/dashboard/connectors/') &&
          !p.startsWith('/dashboard/connectors/catalog')),
    },
  ],
  alerts: [
    {
      id: 'rules',
      label: 'Rules',
      href: '/dashboard/alerts',
      icon: IconBell,
      matcher: (p) =>
        p === '/dashboard/alerts' ||
        (p.startsWith('/dashboard/alerts') &&
          !p.startsWith('/dashboard/alerts/history') &&
          !p.startsWith('/dashboard/alerts/incidents') &&
          !p.startsWith('/dashboard/alerts/channels')),
    },
    {
      id: 'incidents',
      label: 'Incidents',
      href: '/dashboard/alerts/incidents',
      icon: IconAlertTriangle,
      matcher: (p) => p.startsWith('/dashboard/alerts/incidents'),
    },
    {
      id: 'history',
      label: 'History',
      href: '/dashboard/alerts/history',
      icon: IconHistory,
      matcher: (p) => p.startsWith('/dashboard/alerts/history'),
    },
    {
      id: 'channels',
      label: 'Notification channels',
      labelKey: 'alertChannels',
      href: '/dashboard/alerts/channels',
      icon: IconWebhook,
      matcher: (p) => p.startsWith('/dashboard/alerts/channels'),
    },
  ],
  'device-center': [
    {
      // Opens first: the load through the fleet, its capacity and health.
      id: 'overview',
      label: 'Overview',
      labelKey: 'deviceCenterOverview',
      href: '/dashboard/device-center',
      icon: IconLayoutDashboard,
      matcher: (p) => p === '/dashboard/device-center',
    },
    {
      // The machines and each machine's own page (`/hosts/<id>`).
      id: 'machines',
      label: 'Machines',
      labelKey: 'deviceCenterMachines',
      href: '/dashboard/device-center/hosts',
      icon: IconServer,
      matcher: (p) => p.startsWith('/dashboard/device-center/hosts'),
    },
    {
      // Models and endpoints; a deployment's detail page and the old pool pages belong here.
      id: 'models',
      label: 'Models',
      labelKey: 'deviceCenterModels',
      href: '/dashboard/device-center/models',
      icon: IconStack2,
      matcher: (p) =>
        p.startsWith('/dashboard/device-center/models') ||
        p.startsWith('/dashboard/device-center/deployments') ||
        p.startsWith('/dashboard/device-center/pools'),
    },
    {
      id: 'planner',
      label: 'Planner',
      labelKey: 'deviceCenterPlanner',
      href: '/dashboard/device-center/planner',
      icon: IconCalculator,
      matcher: (p) => p.startsWith('/dashboard/device-center/planner'),
    },
    {
      id: 'settings',
      label: 'Settings',
      labelKey: 'settings',
      href: '/dashboard/device-center/settings',
      icon: IconSettings,
      matcher: (p) => p.startsWith('/dashboard/device-center/settings'),
    },
  ],
  // Personal devices (module `device-models`): models that run on people's own Macs. The pages show the package
  // upgrade notice while the module is not in the package (DashboardLayout), so the entries stay visible.
  'device-models': [
    {
      id: 'overview',
      label: 'Overview',
      labelKey: 'deviceModelsOverview',
      href: '/dashboard/device-models',
      icon: IconDeviceLaptop,
      matcher: (p) => p === '/dashboard/device-models',
    },
    {
      id: 'models',
      label: 'Device models',
      labelKey: 'deviceModelsModels',
      href: '/dashboard/device-models/models',
      icon: IconStack2,
      matcher: (p) => p.startsWith('/dashboard/device-models/models'),
    },
    {
      id: 'devices',
      label: 'Devices',
      labelKey: 'deviceModelsDevices',
      href: '/dashboard/device-models/devices',
      icon: IconDevices,
      matcher: (p) => p.startsWith('/dashboard/device-models/devices'),
    },
    {
      id: 'settings',
      label: 'Settings',
      labelKey: 'deviceModelsSettings',
      href: '/dashboard/device-models/settings',
      icon: IconSettings,
      matcher: (p) => p.startsWith('/dashboard/device-models/settings'),
    },
  ],
};

interface ServiceSubNavProps {
  service: DashboardServiceDefinition;
  pathname: string;
  isPinned: boolean;
  onTogglePin: () => void;
  onOpenDocs: () => void;
  items?: SubNavItem[];
  /** Hide the pin toggle — used for sections that are not pinnable (e.g. Settings). */
  hidePin?: boolean;
}

export default function ServiceSubNav({
  service,
  pathname,
  isPinned,
  onTogglePin,
  onOpenDocs,
  items,
  hidePin = false,
}: ServiceSubNavProps) {
  const rawSearchParams = useSearchParams();
  const pendingKey = usePendingNavigationKey();
  const { getIntentProps } = useIntentPrefetch({ kind: 'full' });
  const searchParams = new URLSearchParams(rawSearchParams?.toString() ?? '');
  const tNav = useTranslations('navigation');
  const ServiceIcon = service.icon;
  const navItems = items ?? SUBNAV_CONFIG[service.id] ?? [];

  return (
    <aside className={classes.subnav}>
      <div className={classes.subnavHeader}>
        <div className={classes.subnavTopRow}>
          <Text component="span" className={classes.subnavEyebrow}>
            {service.category}
          </Text>
          <Tooltip
            label={isPinned ? 'Unpin from rail' : 'Pin to rail'}
            withArrow>
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              onClick={onTogglePin}
              aria-label={isPinned ? 'Unpin' : 'Pin'}
              className={isPinned ? classes.subnavPinActive : ''}>
              {isPinned ? <IconPinFilled size={13} /> : <IconPin size={13} />}
            </ActionIcon>
          </Tooltip>
        </div>
        <div className={classes.subnavTitle}>
          <span className={classes.subnavTitleIcon}>
            <ServiceIcon size={16} stroke={1.7} />
          </span>
          <span>{tNav(service.navLabelKey)}</span>
        </div>
        <Text size="xs" c="dimmed" className={classes.subnavDesc}>
          {tNav(service.navDescriptionKey)}
        </Text>
      </div>

      <div className={classes.subnavBody}>
        {navItems.map((item) => {
          const ItemIcon = item.icon;
          const active = item.matcher
            ? item.matcher(pathname, searchParams)
            : pathname === item.href;
          const pending =
            !active &&
            typeof window !== 'undefined' &&
            isNavigationPendingFor(pendingKey, item.href, window.location.href);
          return (
            <Fragment key={item.id}>
              {item.sectionKey ? (
                <div className={classes.subnavSectionTitle}>{tNav(item.sectionKey)}</div>
              ) : null}
              <Link
                href={item.href}
                className={`${classes.subnavItem} ${active ? classes.subnavItemActive : ''}`}
                aria-current={active ? 'page' : undefined}
                data-pending={pending ? 'true' : undefined}
                {...getIntentProps(item.href)}>
                <ItemIcon size={15} stroke={1.7} />
                <span className={classes.subnavItemLabel}>{item.labelKey ? tNav(item.labelKey) : item.label}</span>
                {item.badge ? (
                  <span className={classes.subnavBadge}>{item.badge}</span>
                ) : null}
              </Link>
            </Fragment>
          );
        })}

        <div className={classes.subnavSectionTitle}>Resources</div>
        <button
          type="button"
          className={classes.subnavItem}
          onClick={onOpenDocs}>
          <IconBook size={15} stroke={1.7} />
          <span className={classes.subnavItemLabel}>Documentation</span>
          <IconExternalLink
            size={11}
            stroke={1.7}
            className={classes.subnavExternal}
          />
        </button>
      </div>
    </aside>
  );
}

export function findServiceForPath(
  services: DashboardServiceDefinition[],
  pathname: string | null,
): DashboardServiceDefinition | null {
  if (!pathname || !pathname.startsWith('/dashboard')) return null;

  let best: DashboardServiceDefinition | null = null;
  let bestLength = 0;

  for (const svc of services) {
    if (svc.href === '/dashboard') continue;
    if (pathname === svc.href || pathname.startsWith(`${svc.href}/`)) {
      if (svc.href.length > bestLength) {
        best = svc;
        bestLength = svc.href.length;
      }
    }
  }
  return best;
}

export function getSubNavItemsForService(
  serviceId: string,
): SubNavItem[] | undefined {
  return SUBNAV_CONFIG[serviceId];
}
