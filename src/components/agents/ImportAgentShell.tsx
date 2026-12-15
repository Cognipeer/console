'use client';

/**
 * New → Import: bring an agent in from a definition document.
 *
 * Paste or upload JSON, YAML or a Markdown file with YAML front-matter. The
 * server detects the format (a console manifest, a Claude Managed Agent or a
 * Microsoft Copilot Studio agent, whose topics become draft flows);
 * when it cannot tell, the format picker decides. The preview is where the
 * mapping is settled before anything is written: which console model, what
 * to do with each MCP server (reuse one already here, create it — with its
 * credentials — or skip) and each skill (map, create, skip). Import creates
 * everything in one go and rolls back if any part fails.
 */

import { useMemo, useRef, useState, type DragEvent } from 'react';
import {
    Alert,
    Badge,
    Button,
    Code,
    FileButton,
    Group,
    PasswordInput,
    SegmentedControl,
    Select,
    Stack,
    Text,
    TextInput,
    Textarea,
} from '@mantine/core';
import { IconAlertTriangle, IconFileImport, IconUpload } from '@tabler/icons-react';
import FormShell, { FormField, FormRow, FormSection, SummaryGroup, SummaryKV } from '@/components/common/ui/FormShell';
import { httpErrorOr, useImportAgentDocument, usePreviewAgentImport } from '@/lib/api/queries/agents';
import type { AgentImportPreview as Preview, EmbeddedResourceRow as ResourceRow } from '@/lib/services/agents/import/importService';

type ResourceChoice = {
    action: 'reuse' | 'create' | 'skip';
    token?: string;
    headerName?: string;
    headerValue?: string;
    username?: string;
    password?: string;
    env?: Record<string, string>;
};
const RESOURCE_LABELS: Record<ResourceRow['type'], string> = { skills: 'Skill', prompts: 'Prompt', mcpServers: 'MCP server', tools: 'Tool' };
const resourceRef = (row: ResourceRow) => `${row.type}:${row.key}`;

/**
 * What a row does unless the person changes it: use the one this project already has, else create it. A definition
 * whose address or launch arguments were masked when the file was exported cannot be created from it (the import
 * refuses), so it defaults to the safe choice: use the existing one, or skip it.
 */
const defaultResourceAction = (row: ResourceRow): ResourceChoice['action'] => (
    row.existing ? 'reuse' : row.maskedLocator ? 'skip' : 'create'
);

type McpChoice = {
    action: 'reuse' | 'create' | 'skip';
    key?: string;
    authType: 'none' | 'token' | 'header';
    token?: string;
    headerName?: string;
    headerValue?: string;
    transport: 'streamable-http' | 'sse';
};
type SkillChoice = { action: 'skip' | 'map' | 'create'; key?: string; title?: string; header?: string; body?: string };

const FORMAT_OPTIONS = [
    { value: 'auto', label: 'Detect automatically' },
    { value: 'claude-managed-agent', label: 'Claude Managed Agent' },
    { value: 'cognipeer', label: 'Cognipeer agent manifest' },
    { value: 'copilot-studio', label: 'Microsoft Copilot Studio' },
];

const TOPIC_STATUS: Record<NonNullable<Preview['topics']>[number]['status'], { label: string; color: string }> = {
    flow: { label: 'Draft flow', color: 'yellow' },
    existing: { label: 'Flow from an earlier import', color: 'blue' },
    skipped: { label: 'Not imported', color: 'gray' },
};

export interface ImportAgentShellProps {
    opened: boolean;
    onClose: () => void;
    onImported: (agentId: string) => void;
    /**
     * Update mode: the document replaces the config of this existing agent
     * instead of creating a new one. The key is fixed to the target's.
     */
    target?: { key: string; name: string };
}

export default function ImportAgentShell({ opened, onClose, onImported, target }: ImportAgentShellProps) {
    const updating = Boolean(target);
    const [content, setContent] = useState('');
    const [fileName, setFileName] = useState<string | null>(null);
    const [format, setFormat] = useState<string>('auto');
    const [preview, setPreview] = useState<Preview | null>(null);
    const [reading, setReading] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [importing, setImporting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [name, setName] = useState('');
    const [key, setKey] = useState('');
    const [modelKey, setModelKey] = useState<string | null>(null);
    const [mcp, setMcp] = useState<Record<string, McpChoice>>({});
    const [skills, setSkills] = useState<Record<string, SkillChoice>>({});
    const [resources, setResources] = useState<Record<string, ResourceChoice>>({});
    const resetRef = useRef<() => void>(null);
    const previewImport = usePreviewAgentImport<Preview>();
    const importDocument = useImportAgentDocument();

    const reset = () => {
        setContent('');
        setFileName(null);
        setFormat('auto');
        setPreview(null);
        setError(null);
        resetRef.current?.();
    };

    const close = () => {
        reset();
        onClose();
    };

    const read = async (text = content, formatHint = format) => {
        setReading(true);
        setError(null);
        try {
            const next = await previewImport.mutateAsync({ content: text, format: formatHint });
            setPreview(next);
            setName(next.agent?.name ?? target?.name ?? '');
            setKey(target?.key ?? next.agent?.key ?? '');
            setModelKey(next.model?.suggestedKey ?? null);
            setMcp(Object.fromEntries(next.mcpServers.map((server) => [server.ref, {
                action: server.existing ? 'reuse' : 'create',
                key: server.existing?.key,
                authType: 'none',
                transport: 'streamable-http',
            } satisfies McpChoice])));
            setSkills(Object.fromEntries(next.skills.map((skill) => [skill.ref, skill.existing
                ? { action: 'map', key: skill.existing.key }
                : { action: 'skip', title: skill.label, header: `Imported ${skill.kind} skill ${skill.label}`, body: '' }])));
            setResources(Object.fromEntries(next.resources.map((row) => [resourceRef(row), {
                action: defaultResourceAction(row),
                ...(row.auth?.headerName ? { headerName: row.auth.headerName } : {}),
                ...(row.auth?.username ? { username: row.auth.username } : {}),
            } satisfies ResourceChoice])));
        } catch (err) {
            setPreview(null);
            setError(httpErrorOr(err));
        } finally {
            setReading(false);
        }
    };

    const onFile = async (file: File | null) => {
        if (!file) return;
        const text = await file.text();
        setFileName(file.name);
        setContent(text);
        await read(text, format);
    };

    /** Only a file dragged in counts: dragging text inside the textarea keeps working as before. */
    const carriesFile = (event: DragEvent<HTMLDivElement>) => Array.from(event.dataTransfer.types).includes('Files');

    const needsFormat = Boolean(preview && !preview.format.id);
    const isClaude = preview?.format.id === 'claude-managed-agent';
    const blockers = useMemo(() => {
        const list: string[] = [];
        if (!preview || !preview.format.id) list.push('Choose the document format');
        if (preview?.format.id && !modelKey) list.push('Choose a model');
        if (preview?.format.id && preview.format.id !== 'cognipeer' && !key.trim()) list.push('Set an agent key');
        for (const [ref, choice] of Object.entries(skills)) {
            if (choice.action === 'map' && !choice.key) list.push(`Pick a skill for ${ref}`);
            if (choice.action === 'create' && (!choice.title?.trim() || !choice.header?.trim())) list.push(`Name the new skill for ${ref}`);
        }
        for (const [ref, choice] of Object.entries(mcp)) {
            if (choice.action === 'reuse' && !choice.key) list.push(`Pick an MCP server for ${ref}`);
        }
        return list;
    }, [preview, modelKey, key, skills, mcp]);

    const submit = async () => {
        if (!preview?.format.id) return;
        setImporting(true);
        setError(null);
        try {
            const data = await importDocument.mutateAsync({
                content,
                format: preview.format.id,
                key: (target?.key ?? key).trim() || undefined,
                name: name.trim() || undefined,
                ...(updating ? { overwrite: true } : {}),
                modelKey,
                mcp: Object.fromEntries(Object.entries(mcp).map(([ref, choice]) => [ref,
                    choice.action === 'reuse' ? { action: 'reuse', key: choice.key }
                        : choice.action === 'skip' ? { action: 'skip' }
                            : {
                                action: 'create',
                                transport: choice.transport,
                                auth: {
                                    type: choice.authType,
                                    ...(choice.authType === 'token' ? { token: choice.token } : {}),
                                    ...(choice.authType === 'header' ? { headerName: choice.headerName, headerValue: choice.headerValue } : {}),
                                },
                            }])),
                skills: Object.fromEntries(Object.entries(skills).map(([ref, choice]) => [ref,
                    choice.action === 'map' ? { action: 'map', key: choice.key }
                        : choice.action === 'create' ? { action: 'create', title: choice.title, header: choice.header, body: choice.body ?? '' }
                            : { action: 'skip' }])),
                resources: Object.fromEntries(Object.entries(resources).map(([ref, choice]) => [ref,
                    choice.action !== 'create' ? { action: choice.action }
                        : {
                            action: 'create',
                            auth: {
                                token: choice.token || undefined,
                                headerName: choice.headerName || undefined,
                                headerValue: choice.headerValue || undefined,
                                username: choice.username || undefined,
                                password: choice.password || undefined,
                            },
                            ...(choice.env ? { env: choice.env } : {}),
                        }])),
            });
            reset();
            onImported(String(data.agent._id));
        } catch (err) {
            setError(httpErrorOr(err));
        } finally {
            setImporting(false);
        }
    };

    const summary = (
        <Stack gap="md">
            <SummaryGroup title="Document">
                <SummaryKV label="File" value={fileName ?? (content ? 'Pasted' : '—')} />
                <SummaryKV label="Format" value={preview?.format.label ?? (preview ? 'Not recognised' : '—')} />
                <SummaryKV label="Envelope" value={preview?.envelope.toUpperCase() ?? '—'} />
            </SummaryGroup>
            {preview?.format.id ? (
                <SummaryGroup title={updating ? 'Will update' : 'Will create'}>
                    <SummaryKV label="Agent" value={key || '—'} />
                    <SummaryKV label="MCP servers" value={String(Object.values(mcp).filter((c) => c.action === 'create').length)} />
                    <SummaryKV label="Skills" value={String(Object.values(skills).filter((c) => c.action === 'create').length)} />
                    {preview.topics?.length ? (
                        <SummaryKV label="Flows (topics)" value={String(preview.topics.filter((t) => t.status === 'flow').length)} />
                    ) : null}
                    {preview.resources.length ? (
                        <SummaryKV label="Embedded definitions" value={`${Object.values(resources).filter((c) => c.action === 'create').length} new · ${Object.values(resources).filter((c) => c.action === 'reuse').length} reused`} />
                    ) : null}
                </SummaryGroup>
            ) : null}
        </Stack>
    );

    return (
        <FormShell
            open={opened}
            onClose={close}
            icon={<IconFileImport size={16} />}
            title={updating ? `Update “${target?.name}” from file` : 'Import agent'}
            subtitle={updating
                ? 'Replaces this agent’s configuration with the document — Claude Managed Agent, Copilot Studio agent or Cognipeer manifest (JSON, YAML or Markdown). Published versions are not touched.'
                : 'From a Claude Managed Agent definition, a Microsoft Copilot Studio agent or a Cognipeer agent manifest — JSON, YAML or Markdown with front-matter.'}
            summary={summary}
            footerStatus={preview ? (blockers.length === 0 ? updating ? 'Ready to update' : 'Ready to import' : blockers[0]) : 'Paste or upload a document'}
            primaryAction={{
                label: updating ? 'Update agent' : 'Import agent',
                color: 'teal',
                loading: importing,
                disabled: !preview || blockers.length > 0,
                onClick: () => { void submit(); },
            }}
            secondaryAction={{ label: 'Cancel', variant: 'default', onClick: close }}
        >
            <FormSection number={1} title="Document" description="Paste the definition, drop a file here or upload a .json, .yaml or .md file. For Copilot Studio, upload botContent.yml from the agent snapshot." done={Boolean(preview?.format.id)}>
                <Stack gap="sm">
                    <Group gap="sm">
                        <FileButton resetRef={resetRef} onChange={(file) => { void onFile(file); }} accept=".json,.yaml,.yml,.md,.markdown,application/json,text/yaml,text/markdown">
                            {(props) => <Button {...props} variant="default" size="xs" leftSection={<IconUpload size={14} />}>Upload file</Button>}
                        </FileButton>
                        {fileName ? <Text size="xs" c="dimmed">{fileName}</Text> : null}
                        <Select
                            size="xs"
                            ml="auto"
                            w={240}
                            data={FORMAT_OPTIONS}
                            value={format}
                            onChange={(value) => {
                                const next = value ?? 'auto';
                                setFormat(next);
                                if (content.trim()) void read(content, next);
                            }}
                            allowDeselect={false}
                            aria-label="Document format"
                        />
                    </Group>
                    <div
                        data-testid="agent-import-dropzone"
                        onDragOver={(event) => {
                            if (!carriesFile(event)) return;
                            event.preventDefault();
                            setDragging(true);
                        }}
                        onDragLeave={(event) => {
                            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
                        }}
                        onDrop={(event) => {
                            if (!carriesFile(event)) return;
                            event.preventDefault();
                            setDragging(false);
                            void onFile(event.dataTransfer.files?.[0] ?? null);
                        }}
                        style={{
                            borderRadius: 8,
                            outline: dragging ? '2px dashed var(--mantine-color-teal-6)' : 'none',
                            outlineOffset: 2,
                        }}
                    >
                        <Textarea
                            placeholder={'---\nname: Support agent\nmodel: claude-opus-5-5\nmcp_servers:\n  - type: url\n    name: github\n    url: https://api.githubcopilot.com/mcp/\n---\n\nYou are a helpful support agent.'}
                            autosize
                            minRows={8}
                            maxRows={16}
                            styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)', fontSize: 12 } }}
                            value={content}
                            onChange={(event) => { setContent(event.currentTarget.value); setPreview(null); }}
                        />
                    </div>
                    <Group justify="flex-end">
                        <Button size="xs" variant="light" loading={reading} disabled={!content.trim()} onClick={() => { void read(); }}>
                            Read document
                        </Button>
                    </Group>
                    {preview?.format.id ? (
                        <Group gap="xs">
                            <Badge variant="light" color="teal">{preview.format.label}</Badge>
                            <Text size="xs" c="dimmed">{preview.format.detected ? 'detected automatically' : 'chosen manually'}</Text>
                        </Group>
                    ) : null}
                    {needsFormat ? (
                        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={16} />}>
                            <Text size="sm">
                                This document doesn’t match a known format by itself. Choose the format above to read it.
                            </Text>
                        </Alert>
                    ) : null}
                    {error ? <Alert color="red" variant="light">{error}</Alert> : null}
                </Stack>
            </FormSection>

            {preview?.format.id ? (
                <FormSection number={2} title="Agent" description="Name, key and the Cognipeer model that will run it." done={Boolean(modelKey && key)}>
                    <Stack gap="sm">
                        <FormRow cols={2}>
                            <FormField label="Name" required>
                                <TextInput value={name} onChange={(event) => setName(event.currentTarget.value)} />
                            </FormField>
                            <FormField label="Key" required hint={updating ? 'Fixed — this is the agent being updated.' : preview.agent?.exists ? 'An agent with this key already exists — choose another.' : undefined}>
                                <TextInput value={key} disabled={updating} onChange={(event) => setKey(event.currentTarget.value)} error={!updating && preview.agent?.exists && key === preview.agent.key ? true : undefined} />
                            </FormField>
                        </FormRow>
                        <FormField
                            label="Model"
                            required
                            hint={preview.model?.requested ? <>The document asks for <Code>{preview.model.requested}</Code>.</> : undefined}
                        >
                            <Select
                                searchable
                                placeholder="Choose a model"
                                data={(preview.model?.options ?? []).map((m) => ({ value: m.key, label: `${m.name} (${m.modelId})` }))}
                                value={modelKey}
                                onChange={setModelKey}
                            />
                        </FormField>
                        {isClaude ? (
                            <Group gap="xs">
                                {preview.capabilities.sandbox.requested.length > 0 ? (
                                    <Badge variant="light" color={preview.capabilities.sandbox.available ? 'grape' : 'gray'}>
                                        Sandbox: {preview.capabilities.sandbox.requested.join(', ')}{preview.capabilities.sandbox.available ? '' : ' — unavailable'}
                                    </Badge>
                                ) : null}
                                {preview.capabilities.webSearch.requested ? (
                                    <Badge variant="light" color={preview.capabilities.webSearch.available ? 'blue' : 'gray'}>
                                        web_search → Web Search{preview.capabilities.webSearch.available ? '' : ' (no provider yet)'}
                                    </Badge>
                                ) : null}
                                {preview.capabilities.webFetch.requested ? <Badge variant="light" color="blue">web_fetch → Browser Use</Badge> : null}
                            </Group>
                        ) : null}
                        {preview.enables?.length ? (
                            <Group gap="xs">
                                <Text size="xs" c="dimmed">Switched on as in Copilot Studio:</Text>
                                {preview.enables.map((item) => <Badge key={item} variant="light" color="teal">{item}</Badge>)}
                            </Group>
                        ) : null}
                    </Stack>
                </FormSection>
            ) : null}

            {preview?.format.id && preview.mcpServers.length > 0 ? (
                <FormSection number={3} title="MCP servers" description="Each one is reused if it already exists here, or created now — with its credentials — and its tools are bound to the agent.">
                    <Stack gap="md">
                        {preview.mcpServers.map((server) => {
                            const choice = mcp[server.ref];
                            if (!choice) return null;
                            const set = (patch: Partial<McpChoice>) => setMcp((prev) => ({ ...prev, [server.ref]: { ...prev[server.ref], ...patch } }));
                            return (
                                <Stack key={server.ref} gap={6} p="sm" style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 8 }}>
                                    <Group justify="space-between" wrap="nowrap">
                                        <div style={{ minWidth: 0 }}>
                                            <Text size="sm" fw={600}>{server.ref}</Text>
                                            <Text size="xs" c="dimmed" ff="monospace" truncate>{server.url}</Text>
                                        </div>
                                        <SegmentedControl
                                            size="xs"
                                            value={choice.action}
                                            onChange={(value) => set({ action: value as McpChoice['action'] })}
                                            data={[
                                                ...(server.existing ? [{ value: 'reuse', label: `Reuse ${server.existing.name}` }] : []),
                                                { value: 'create', label: 'Create' },
                                                { value: 'skip', label: 'Skip' },
                                            ]}
                                        />
                                    </Group>
                                    {!server.referenced ? <Text size="xs" c="dimmed">Listed without an mcp_toolset — created, but no tools are bound.</Text> : null}
                                    {choice.action === 'create' ? (
                                        <FormRow cols={3}>
                                            <FormField label="Credentials">
                                                <Select
                                                    size="xs"
                                                    data={[{ value: 'none', label: 'None' }, { value: 'token', label: 'Bearer token' }, { value: 'header', label: 'Custom header' }]}
                                                    value={choice.authType}
                                                    onChange={(value) => set({ authType: (value ?? 'none') as McpChoice['authType'] })}
                                                    allowDeselect={false}
                                                />
                                            </FormField>
                                            {choice.authType === 'token' ? (
                                                <FormField label="Token">
                                                    <PasswordInput size="xs" autoComplete="off" value={choice.token ?? ''} onChange={(event) => set({ token: event.currentTarget.value })} />
                                                </FormField>
                                            ) : choice.authType === 'header' ? (
                                                <>
                                                    <FormField label="Header">
                                                        <TextInput size="xs" autoComplete="off" placeholder="X-API-Key" value={choice.headerName ?? ''} onChange={(event) => set({ headerName: event.currentTarget.value })} />
                                                    </FormField>
                                                    <FormField label="Value">
                                                        <PasswordInput size="xs" autoComplete="off" value={choice.headerValue ?? ''} onChange={(event) => set({ headerValue: event.currentTarget.value })} />
                                                    </FormField>
                                                </>
                                            ) : (
                                                <FormField label="Transport">
                                                    <Select
                                                        size="xs"
                                                        data={[{ value: 'streamable-http', label: 'Streamable HTTP' }, { value: 'sse', label: 'SSE' }]}
                                                        value={choice.transport}
                                                        onChange={(value) => set({ transport: (value ?? 'streamable-http') as McpChoice['transport'] })}
                                                        allowDeselect={false}
                                                    />
                                                </FormField>
                                            )}
                                        </FormRow>
                                    ) : null}
                                </Stack>
                            );
                        })}
                    </Stack>
                </FormSection>
            ) : null}

            {preview?.format.id && preview.skills.length > 0 ? (
                <FormSection number={4} title="Skills" description="A Claude skill is referenced by id — its content is not in the file. Map it to a Cognipeer skill, create a new one to fill in, or skip it.">
                    <Stack gap="md">
                        {preview.skills.map((skill) => {
                            const choice = skills[skill.ref];
                            if (!choice) return null;
                            const set = (patch: Partial<SkillChoice>) => setSkills((prev) => ({ ...prev, [skill.ref]: { ...prev[skill.ref], ...patch } }));
                            return (
                                <Stack key={skill.ref} gap={6} p="sm" style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 8 }}>
                                    <Group justify="space-between" wrap="nowrap">
                                        <Group gap="xs">
                                            <Text size="sm" fw={600} ff="monospace">{skill.label}</Text>
                                            <Badge size="xs" variant="light" color={skill.kind === 'anthropic' ? 'orange' : 'gray'}>{skill.kind}</Badge>
                                        </Group>
                                        <SegmentedControl
                                            size="xs"
                                            value={choice.action}
                                            onChange={(value) => set({ action: value as SkillChoice['action'] })}
                                            data={[{ value: 'map', label: 'Use existing' }, { value: 'create', label: 'Create new' }, { value: 'skip', label: 'Skip' }]}
                                        />
                                    </Group>
                                    {choice.action === 'map' ? (
                                        <Select
                                            size="xs"
                                            searchable
                                            placeholder="Choose a skill"
                                            data={preview.skillOptions.map((s) => ({ value: s.key, label: s.title }))}
                                            value={choice.key ?? null}
                                            onChange={(value) => set({ key: value ?? undefined })}
                                        />
                                    ) : null}
                                    {choice.action === 'create' ? (
                                        <Stack gap={6}>
                                            <FormRow cols={2}>
                                                <FormField label="Title" required>
                                                    <TextInput size="xs" value={choice.title ?? ''} onChange={(event) => set({ title: event.currentTarget.value })} />
                                                </FormField>
                                                <FormField label="When to use it" required>
                                                    <TextInput size="xs" value={choice.header ?? ''} onChange={(event) => set({ header: event.currentTarget.value })} />
                                                </FormField>
                                            </FormRow>
                                            <Textarea size="xs" autosize minRows={2} maxRows={6} placeholder="Instructions (can be filled in later under Skills)" value={choice.body ?? ''} onChange={(event) => set({ body: event.currentTarget.value })} />
                                        </Stack>
                                    ) : null}
                                </Stack>
                            );
                        })}
                    </Stack>
                </FormSection>
            ) : null}

            {preview?.format.id && preview.resources.length > 0 ? (
                <FormSection number={3} title="Included definitions" description="The manifest carries these definitions. Each is reused when this project already has it, or created now — credentials were not exported, so enter them here.">
                    <Stack gap="md">
                        {preview.resources.map((row) => {
                            const ref = resourceRef(row);
                            const choice = resources[ref];
                            if (!choice) return null;
                            const set = (patch: Partial<ResourceChoice>) => setResources((prev) => ({ ...prev, [ref]: { ...prev[ref], ...patch } }));
                            return (
                                <Stack key={ref} gap={6} p="sm" style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 8 }}>
                                    <Group justify="space-between" wrap="nowrap">
                                        <div style={{ minWidth: 0 }}>
                                            <Group gap="xs">
                                                <Text size="sm" fw={600}>{row.name}</Text>
                                                <Badge size="xs" variant="light" color="gray">{RESOURCE_LABELS[row.type]}</Badge>
                                                <Text size="xs" c="dimmed" ff="monospace">{row.key}</Text>
                                            </Group>
                                            {row.detail ? <Text size="xs" c="dimmed" truncate>{row.detail}</Text> : null}
                                        </div>
                                        <SegmentedControl
                                            size="xs"
                                            value={choice.action}
                                            onChange={(value) => set({ action: value as ResourceChoice['action'] })}
                                            data={[
                                                ...(row.existing ? [{ value: 'reuse', label: `Use existing ${row.existing.name}` }] : []),
                                                { value: 'create', label: row.existing ? 'Create a copy' : 'Create', disabled: Boolean(row.maskedLocator) },
                                                { value: 'skip', label: 'Skip' },
                                            ]}
                                        />
                                    </Group>
                                    {row.maskedLocator ? (
                                        <Text size="xs" c="dimmed" data-testid="masked-locator-note">
                                            Its address or launch arguments were masked when this file was exported, so it cannot be created from it.{' '}
                                            {row.existing ? 'Use the one this project already has, or skip it' : 'Skip it'}, then add it under {row.type === 'tools' ? 'Tools' : 'MCP'} with its full address.
                                        </Text>
                                    ) : null}
                                    {choice.action === 'create' && row.auth && row.auth.type !== 'none' ? (
                                        <FormRow cols={2}>
                                            {row.auth.type === 'token' ? (
                                                <FormField label="Bearer token">
                                                    <PasswordInput size="xs" autoComplete="off" value={choice.token ?? ''} onChange={(event) => set({ token: event.currentTarget.value })} />
                                                </FormField>
                                            ) : row.auth.type === 'header' ? (
                                                <>
                                                    <FormField label="Header">
                                                        <TextInput size="xs" autoComplete="off" value={choice.headerName ?? ''} onChange={(event) => set({ headerName: event.currentTarget.value })} />
                                                    </FormField>
                                                    <FormField label="Value">
                                                        <PasswordInput size="xs" autoComplete="off" value={choice.headerValue ?? ''} onChange={(event) => set({ headerValue: event.currentTarget.value })} />
                                                    </FormField>
                                                </>
                                            ) : (
                                                <>
                                                    <FormField label="Username">
                                                        <TextInput size="xs" autoComplete="off" value={choice.username ?? ''} onChange={(event) => set({ username: event.currentTarget.value })} />
                                                    </FormField>
                                                    <FormField label="Password">
                                                        <PasswordInput size="xs" autoComplete="off" value={choice.password ?? ''} onChange={(event) => set({ password: event.currentTarget.value })} />
                                                    </FormField>
                                                </>
                                            )}
                                        </FormRow>
                                    ) : null}
                                    {choice.action === 'create' && row.envKeys?.length ? (
                                        <FormRow cols={2}>
                                            {row.envKeys.map((name) => (
                                                <FormField key={name} label={name}>
                                                    <PasswordInput
                                                        size="xs"
                                                        value={choice.env?.[name] ?? ''}
                                                        onChange={(event) => set({ env: { ...(choice.env ?? {}), [name]: event.currentTarget.value } })}
                                                    />
                                                </FormField>
                                            ))}
                                        </FormRow>
                                    ) : null}
                                </Stack>
                            );
                        })}
                    </Stack>
                </FormSection>
            ) : null}

            {preview?.format.id && preview.topics?.length ? (
                <FormSection title="Topics" description="Each custom topic becomes a flow the agent calls as a tool. A fully converted one is published at once; one with steps to rebuild stays a draft until you rebuild them and publish it under Flows.">
                    <Stack gap={6}>
                        {preview.topics.map((topic, index) => (
                            <Group key={index} justify="space-between" wrap="nowrap" gap="sm">
                                <div style={{ minWidth: 0 }}>
                                    <Text size="sm" fw={600} truncate>{topic.name}</Text>
                                    {topic.toolName ? <Text size="xs" c="dimmed" ff="monospace" truncate>{topic.toolName}</Text> : null}
                                    {topic.reason ? <Text size="xs" c="dimmed">{topic.reason}</Text> : null}
                                </div>
                                <Group gap={4} wrap="nowrap">
                                    {topic.unsupported ? <Badge size="xs" variant="light" color="yellow">{topic.unsupported} to rebuild</Badge> : null}
                                    {topic.published
                                        ? <Badge size="xs" variant="light" color="teal">Published flow</Badge>
                                        : <Badge size="xs" variant="light" color={TOPIC_STATUS[topic.status].color}>{TOPIC_STATUS[topic.status].label}</Badge>}
                                </Group>
                            </Group>
                        ))}
                    </Stack>
                </FormSection>
            ) : null}

            {preview?.format.id && preview.warnings.length > 0 ? (
                <FormSection title="Notes" description="What will not carry over as-is.">
                    <Stack gap={6}>
                        {preview.warnings.map((warning, index) => (
                            <Alert key={index} color="yellow" variant="light" p="xs" icon={<IconAlertTriangle size={14} />}>
                                <Text size="xs">{warning.message}</Text>
                            </Alert>
                        ))}
                    </Stack>
                </FormSection>
            ) : null}
        </FormShell>
    );
}
