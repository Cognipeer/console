/**
 * The one list of the platforms' names, as every Governance screen shows them (Sources, Overview, Agents, Findings,
 * the setup pages). Product names are not translated. `governance.en.ts` and `governance.tr.ts` spread this list into
 * their own blocks (`agents.sources`, `findings.sources`, `overview.source`, `sources.rows`), so a name is changed here
 * only; the module reads it through `src/modules/governance/sources/platformNames.ts`. A test keeps it equal to the
 * `vendor` of each source definition. Client safe: no imports.
 */
export const GOVERNANCE_PLATFORM_NAMES = {
  chatgpt: 'ChatGPT Enterprise',
  claude: 'Claude Enterprise',
  github_copilot: 'GitHub Copilot',
  copilot_studio: 'Microsoft Copilot Studio',
  m365_copilot: 'Microsoft 365 Copilot',
  vertex_ai: 'Google Vertex AI',
  azure_foundry: 'Microsoft Foundry',
  n8n: 'n8n',
  bedrock: 'Amazon Bedrock',
  agentforce: 'Salesforce Agentforce',
  servicenow: 'ServiceNow AI Agents',
  cursor: 'Cursor',
  openai_platform: 'OpenAI API Platform',
  langsmith: 'LangSmith',
  claude_code: 'Claude Code',
  claude_platform: 'Claude Platform',
  claude_analytics: 'Claude Enterprise (Analytics API)',
  entra_ai_apps: 'Microsoft Entra ID (AI apps)',
  otel: 'OpenTelemetry',
} as const;
