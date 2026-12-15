'use client';

/**
 * Build → Web search / Web page fetch / Browser: the agent's built-in capabilities, each in a section of its own
 * (the way Sandbox is). A switch turns it on, a dropdown picks the service it runs on (a web search provider, a
 * crawler, a browser), and below are the settings of that capability.
 *
 * What it edits is the capability's `system` tool binding (`agentCapabilities.ts`): switching off removes the binding,
 * and the pick is remembered while the page is open, so switching back on restores it.
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Alert, Anchor, Code, Group, NumberInput, Select, Stack, Switch, Text } from '@mantine/core';
import { IconAlertTriangle, IconInfoCircle } from '@tabler/icons-react';
import type { IAgentToolBinding } from '@/lib/database/provider/types.domain';
import { apiGet } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';
import {
    capabilityBinding,
    capabilityDef,
    type AgentCapabilityId,
} from '@/lib/services/agents/agentCapabilities';
import {
    WEB_SEARCH_MAX_RESULTS,
    webSearchMaxResultsOf,
    webSearchSafeSearchOf,
} from '@/lib/services/webSearch/agentLimits';
import { ConfigBlock } from './ConfigSection';

/** One service a capability can run on. */
export interface CapabilityService {
    value: string;
    label: string;
    /** Switched off (listed only when the agent already uses it). */
    inactive?: boolean;
    /** Where its own settings are. */
    href?: string;
    /** A crawler: the hosts its pages may come from (start addresses and allow list). */
    hosts?: string[];
}

export interface CapabilityServices {
    loaded: boolean;
    /** The list could not be read (an error, or no access to that service): its section cannot tell what exists. */
    failed: Record<AgentCapabilityId, boolean>;
    websearch: CapabilityService[];
    webfetch: CapabilityService[];
    browser: CapabilityService[];
}

const SERVICE_PAGES: Record<AgentCapabilityId, string> = {
    websearch: '/dashboard/websearch',
    webfetch: '/dashboard/crawler',
    browser: '/dashboard/browser',
};

const hostOf = (url: unknown): string | null => {
    if (typeof url !== 'string') return null;
    try {
        return new URL(url).host || null;
    } catch {
        return null;
    }
};

/** The hosts a crawler's pages may come from: its start addresses' hosts, then its allow list. */
export function crawlerHosts(crawler: { seeds?: unknown; scope?: { allowList?: unknown } | null }): string[] {
    const seeds = Array.isArray(crawler.seeds) ? crawler.seeds.map(hostOf).filter((host): host is string => Boolean(host)) : [];
    const allow = Array.isArray(crawler.scope?.allowList)
        ? crawler.scope!.allowList.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];
    return [...new Set([...seeds, ...allow])];
}

async function list<T>(url: string, key: string): Promise<T[] | null> {
    try {
        const body = await apiGet<Record<string, T[]>>(url);
        return Array.isArray(body?.[key]) ? body[key] : [];
    } catch {
        return null;
    }
}

/** The services the three capabilities can run on, loaded once for the page. */
export function useCapabilityServices(enabled = true): CapabilityServices {
    const [state, setState] = useState<CapabilityServices>({
        loaded: false,
        failed: { websearch: false, webfetch: false, browser: false },
        websearch: [],
        webfetch: [],
        browser: [],
    });
    useEffect(() => {
        if (!enabled) return undefined;
        let cancelled = false;
        void (async () => {
            const [providers, crawlers, browsers] = await Promise.all([
                list<{ key: string; label?: string; name?: string; status?: string }>('/api/websearch/providers', 'providers'),
                list<{ id?: string; _id?: string; key: string; name?: string; status?: string; seeds?: unknown; scope?: { allowList?: unknown } }>('/api/crawler/crawlers', 'crawlers'),
                list<{ id?: string; _id?: string; key?: string; name?: string; status?: string }>('/api/browser/browsers', 'browsers'),
            ]);
            if (cancelled) return;
            const inactive = (status: unknown) => typeof status === 'string' && status !== 'active';
            setState({
                loaded: true,
                failed: { websearch: providers === null, webfetch: crawlers === null, browser: browsers === null },
                websearch: (providers ?? []).map((provider) => ({
                    value: provider.key,
                    label: `${provider.label || provider.name || provider.key} (${provider.key})`,
                    inactive: inactive(provider.status),
                    href: `/dashboard/websearch/${encodeURIComponent(provider.key)}`,
                })),
                webfetch: (crawlers ?? []).map((crawler) => ({
                    value: crawler.key,
                    label: `${crawler.name || crawler.key} (${crawler.key})`,
                    inactive: inactive(crawler.status),
                    href: `/dashboard/crawler/${encodeURIComponent(String(crawler.id ?? crawler._id ?? crawler.key))}`,
                    hosts: crawlerHosts(crawler),
                })),
                browser: (browsers ?? []).map((browser) => {
                    const id = String(browser.id ?? browser._id ?? '');
                    return {
                        value: id,
                        label: browser.key ? `${browser.name || browser.key} (${browser.key})` : browser.name || id,
                        inactive: inactive(browser.status),
                        href: `/dashboard/browser/${encodeURIComponent(id)}`,
                    };
                }),
            });
        })();
        return () => { cancelled = true; };
    }, [enabled]);
    return state;
}

/** The service a capability's binding names, as the section header shows it. */
export function capabilityServiceLabel(
    id: AgentCapabilityId,
    binding: IAgentToolBinding | undefined,
    services: CapabilityServices,
): string | null {
    if (!binding) return null;
    const def = capabilityDef(id);
    const picked = binding.config?.[def.field];
    if (typeof picked !== 'string' || !picked) return null;
    const found = services[id].find((service) => service.value === picked);
    return found ? found.label.replace(/\s*\([^)]*\)$/, '') : picked;
}

export interface AgentCapabilityPanelProps {
    id: AgentCapabilityId;
    /** The agent's binding of this capability; undefined while it is off. */
    binding: IAgentToolBinding | undefined;
    onChange: (next: IAgentToolBinding | undefined) => void;
    services: CapabilityServices;
    readOnly?: boolean;
    /** Scrolls to another Build section (the browser points at Approvals & questions). */
    onGoToSection?: (section: string) => void;
}

const optionalNumber = (next: string | number) => (typeof next === 'number' ? next : undefined);

/** The dropdown entry for "nothing picked": the project's active provider, the provider's own safe-search level. */
const AUTO = '__auto';

export default function AgentCapabilityPanel({ id, binding, onChange, services, readOnly = false, onGoToSection }: AgentCapabilityPanelProps) {
    const t = useTranslations('agents.capabilities');
    const def = capabilityDef(id);
    const enabled = Boolean(binding);
    const config = binding?.config ?? {};
    // What the section had while it was on: switching it on again brings it back.
    const remembered = useRef<Record<string, unknown>>(config);
    useEffect(() => {
        if (binding) remembered.current = binding.config ?? {};
    }, [binding]);

    const offered = services[id];
    const active = offered.filter((service) => !service.inactive);
    const picked = typeof config[def.field] === 'string' ? (config[def.field] as string) : '';
    const pickedService = picked ? offered.find((service) => service.value === picked) : undefined;
    const failed = services.failed[id];
    const pickedGone = Boolean(picked) && services.loaded && !failed && (!pickedService || pickedService.inactive);
    const noService = services.loaded && !failed && active.length === 0;

    const setConfig = (next: Record<string, unknown>) => onChange(capabilityBinding(id, next));
    const patch = (next: Record<string, unknown>) => setConfig({ ...config, ...next });

    const toggle = (on: boolean) => {
        if (!on) {
            onChange(undefined);
            return;
        }
        const restored = { ...remembered.current };
        // Nothing to remember yet: the only active service is the obvious pick (web search may stay automatic).
        if (!restored[def.field] && def.serviceRequired && active.length === 1) restored[def.field] = active[0]!.value;
        setConfig(restored);
    };

    const data = [
        ...(id === 'websearch' ? [{ value: AUTO, label: t('websearch.providerAuto') }] : []),
        ...active.map((service) => ({ value: service.value, label: service.label })),
        // The stored pick, even when it is switched off or gone: it is what the agent has.
        ...(picked && !active.some((service) => service.value === picked)
            ? [{ value: picked, label: pickedService ? pickedService.label : picked }]
            : []),
    ];

    const serviceLabel = id === 'websearch' ? t('websearch.provider') : id === 'webfetch' ? t('webfetch.crawler') : t('browser.browser');
    const placeholder = id === 'webfetch' ? t('webfetch.crawlerPlaceholder') : id === 'browser' ? t('browser.browserPlaceholder') : undefined;
    const required = id === 'webfetch' ? t('webfetch.crawlerRequired') : id === 'browser' ? t('browser.browserRequired') : undefined;
    const emptyText = t(`${id}.empty`);
    const emptyLink = t(`${id}.emptyLink`);

    return (
        <Stack gap="md" data-testid={`agent-capability-${id}`}>
            {noService && !enabled ? (
                <Alert variant="light" color="gray" icon={<IconInfoCircle size={16} />} data-testid={`agent-capability-${id}-empty`}>
                    <Text size="sm">
                        {emptyText}{' '}
                        <Anchor component={Link} href={SERVICE_PAGES[id]} size="sm">{emptyLink} ↗</Anchor>
                    </Text>
                </Alert>
            ) : null}
            {failed && enabled ? (
                <Alert variant="light" color="red" icon={<IconAlertTriangle size={16} />}>
                    <Text size="sm">{t('loadFailed')}</Text>
                </Alert>
            ) : null}

            <Switch
                label={t(`${id}.enable`)}
                description={t(`${id}.enableDescription`)}
                checked={enabled}
                onChange={(event) => toggle(event.currentTarget.checked)}
                disabled={readOnly || (!enabled && noService)}
                data-testid={`agent-capability-${id}-switch`}
            />

            {enabled ? (
                <>
                    <Select
                        label={serviceLabel}
                        description={id === 'websearch' ? t('websearch.providerAutoHint') : undefined}
                        placeholder={services.loaded ? placeholder : t('loading')}
                        withAsterisk={def.serviceRequired}
                        data={data}
                        value={picked || (id === 'websearch' ? AUTO : null)}
                        onChange={(next) => patch({ [def.field]: next && next !== AUTO ? next : undefined })}
                        error={def.serviceRequired && !picked ? required : undefined}
                        disabled={readOnly}
                        searchable
                        allowDeselect={false}
                        nothingFoundMessage={emptyText}
                        data-testid={`agent-capability-${id}-service`}
                    />

                    {pickedGone ? (
                        <Alert variant="light" color="orange" icon={<IconAlertTriangle size={16} />} p="xs" data-testid={`agent-capability-${id}-gone`}>
                            <Text size="sm">{t('selectedInactive')}</Text>
                        </Alert>
                    ) : null}

                    {id === 'websearch' ? (
                        <ConfigBlock title={t('websearch.limits')}>
                            <Stack gap="xs">
                                <Text size="xs" c="dimmed">{t('websearch.limitsHint')}</Text>
                                <Group grow align="flex-start">
                                    <Select
                                        label={t('websearch.safeSearch')}
                                        data={[
                                            { value: AUTO, label: t('websearch.safeSearchDefault') },
                                            { value: 'off', label: t('websearch.safeSearchOff') },
                                            { value: 'moderate', label: t('websearch.safeSearchModerate') },
                                            { value: 'strict', label: t('websearch.safeSearchStrict') },
                                        ]}
                                        value={webSearchSafeSearchOf(config.safeSearch) ?? AUTO}
                                        onChange={(next) => patch({ safeSearch: next && next !== AUTO ? next : undefined })}
                                        allowDeselect={false}
                                        disabled={readOnly}
                                        data-testid="agent-capability-websearch-safesearch"
                                    />
                                    <NumberInput
                                        label={t('websearch.maxResults')}
                                        placeholder={t('websearch.maxResultsPlaceholder')}
                                        min={1}
                                        max={WEB_SEARCH_MAX_RESULTS}
                                        allowDecimal={false}
                                        value={webSearchMaxResultsOf(config.maxResults) ?? (typeof config.maxResults === 'number' ? config.maxResults : '')}
                                        onChange={(next) => patch({ maxResults: optionalNumber(next) })}
                                        disabled={readOnly}
                                        data-testid="agent-capability-websearch-maxresults"
                                    />
                                </Group>
                            </Stack>
                        </ConfigBlock>
                    ) : null}

                    {id === 'webfetch' && pickedService && !pickedGone ? (
                        <Alert variant="light" color="gray" icon={<IconInfoCircle size={16} />} p="xs" data-testid="agent-capability-webfetch-hosts">
                            <Stack gap={4}>
                                <Text size="sm" fw={600}>{t('webfetch.hosts')}</Text>
                                {(pickedService.hosts ?? []).length > 0 ? (
                                    <>
                                        <Group gap={6}>
                                            {(pickedService.hosts ?? []).map((host) => <Code key={host}>{host}</Code>)}
                                        </Group>
                                        <Text size="xs" c="dimmed">{t('webfetch.hostsHint')}</Text>
                                    </>
                                ) : (
                                    <Text size="xs" c="orange.8">{t('webfetch.hostsNone')}</Text>
                                )}
                                {pickedService.href ? (
                                    <Anchor component={Link} href={pickedService.href} size="xs">{t('webfetch.settingsLink')} ↗</Anchor>
                                ) : null}
                            </Stack>
                        </Alert>
                    ) : null}

                    {id === 'browser' ? (
                        <Alert
                            variant="light"
                            color="orange"
                            icon={<IconAlertTriangle size={16} />}
                            title={t('browser.warningTitle')}
                            data-testid="agent-capability-browser-warning"
                        >
                            <Stack gap={4}>
                                <Text size="sm">{t('browser.warning')}</Text>
                                {onGoToSection ? (
                                    <Anchor component="button" type="button" size="sm" ta="left" onClick={() => onGoToSection('hitl')}>
                                        {t('browser.warningLink')}
                                    </Anchor>
                                ) : null}
                            </Stack>
                        </Alert>
                    ) : null}

                    {id !== 'webfetch' ? (
                        <Text size="xs" c="dimmed">
                            {t(`${id}.settingsHint`)}{' '}
                            <Anchor component={Link} href={pickedService?.href ?? SERVICE_PAGES[id]} size="xs">{emptyLink} ↗</Anchor>
                        </Text>
                    ) : null}
                </>
            ) : null}
        </Stack>
    );
}
