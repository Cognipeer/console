'use client';

/**
 * Where the agent's client tools are offered — one switch per surface the agent
 * decides, all on by default. A page that embeds a portal is not one of them: the
 * portal's administrator decides that per agent (the portal's Agents tab), since only
 * the portal knows what its page runs. The list under the switches is the whole
 * truth: no other surface ever gets them.
 */

import { Stack, Switch, Text } from '@mantine/core';
import type { IAgentClientToolSurfaces } from '@/lib/database/provider/types.domain';
import { useTranslations } from '@/lib/i18n';
import { ConfigBlock } from './ConfigSection';

export interface ClientToolsSurfacesProps {
    value: IAgentClientToolSurfaces | undefined;
    onChange: (next: IAgentClientToolSurfaces | undefined) => void;
}

const SURFACES = ['api', 'playground'] as const;

/**
 * Only a surface switched OFF is stored; none off = no object at all. A field the agent no longer has (`portal`, now
 * the portal's) is not carried over.
 */
export function setSurface(
    value: IAgentClientToolSurfaces | undefined,
    surface: (typeof SURFACES)[number],
    on: boolean,
): IAgentClientToolSurfaces | undefined {
    const next: IAgentClientToolSurfaces = {};
    for (const known of SURFACES) if (value?.[known] === false) next[known] = false;
    if (on) delete next[surface];
    else next[surface] = false;
    return Object.keys(next).length > 0 ? next : undefined;
}

export default function ClientToolsSurfaces({ value, onChange }: ClientToolsSurfacesProps) {
    const t = useTranslations('agents.clientTools');
    return (
        <ConfigBlock title={t('surfacesTitle')}>
            <Stack gap="sm">
                {SURFACES.map((surface) => (
                    <Switch
                        key={surface}
                        label={t(`surface_${surface}`)}
                        description={t(`surface_${surface}_description`)}
                        checked={value?.[surface] !== false}
                        onChange={(event) => onChange(setSurface(value, surface, event.currentTarget.checked))}
                    />
                ))}
                <Text size="xs" c="dimmed" data-testid="client-tools-portal-note">{t('surfacePortalNote')}</Text>
                <Text size="xs" c="dimmed">{t('surfacesNever')}</Text>
            </Stack>
        </ConfigBlock>
    );
}
