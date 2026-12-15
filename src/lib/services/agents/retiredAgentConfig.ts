/**
 * Settings an agent's config no longer has inside one of its sections. A stored agent, an export file or a published
 * version may still carry them; nothing reads them. The save and the export drop them (`stripLegacyExecutionConfig`),
 * the validation accepts them without a word, and Build's "changed since the published version" ignores them, so a
 * version published before they went never reads as different for their sake. Pure: the editor imports it too.
 *
 *  - `session.rotate`: rooms no longer rotate.
 *  - `session.convert`: "Add people" (a room from a person's own conversation) is the portal's switch,
 *    `experience.rooms.addPeople`.
 *  - `clientToolSurfaces.portal`: whether a page that embeds a portal gets the agent's own client tools is the portal's
 *    switch for the agent, `agents[].agentClientTools`.
 */
export const RETIRED_AGENT_CONFIG_FIELDS = {
  session: ['rotate', 'convert'],
  clientToolSurfaces: ['portal'],
} as const satisfies Record<string, readonly string[]>;

type RetiredSection = keyof typeof RETIRED_AGENT_CONFIG_FIELDS;

/** Whether `field` of `section` is one the agent no longer has. */
export function isRetiredAgentConfigField(section: RetiredSection, field: string): boolean {
  return (RETIRED_AGENT_CONFIG_FIELDS[section] as readonly string[]).includes(field);
}

/**
 * `config` without its retired fields, and without a section that held nothing else. The same object when it holds
 * none of them.
 */
export function withoutRetiredAgentConfigFields<T extends object>(config: T): T {
  let next = config;
  for (const section of Object.keys(RETIRED_AGENT_CONFIG_FIELDS) as RetiredSection[]) {
    const value = (next as Record<string, unknown>)[section];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const fields = RETIRED_AGENT_CONFIG_FIELDS[section] as readonly string[];
    if (!fields.some((field) => Object.prototype.hasOwnProperty.call(value, field))) continue;
    const rest = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !fields.includes(key)));
    if (Object.keys(rest).length > 0) {
      next = { ...next, [section]: rest };
    } else {
      const { [section]: _dropped, ...others } = next as Record<string, unknown>;
      void _dropped;
      next = others as T;
    }
  }
  return next;
}
