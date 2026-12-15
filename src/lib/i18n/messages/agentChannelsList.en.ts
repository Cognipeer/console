/**
 * Agent channels: a channel's modal and the Channels section of an agent's Ship tab (there is no Channels page).
 * Spread into the `agentChannels` namespace in `en.ts`; the shared words are in agentChannels.en.ts (`common`).
 */
export const agentChannelsListEn = {
  list: {
    // Names the thing in the shared delete dialog ("Delete channel?").
    noun: 'channel',
    disable: {
      title: 'Disable {name}?',
      message: 'The connection closes and the bot stops answering until you enable the channel again.',
      confirm: 'Disable',
    },
    enable: {
      title: 'Enable {name}?',
      message: 'Cognipeer first checks the connection with the stored credentials.',
      confirm: 'Enable',
    },
    delete: {
      warning: 'The channel record is deleted. Session history stays in Cognipeer.',
    },
    notify: {
      enabled: 'Channel enabled',
      disabled: 'Channel disabled',
      deleted: 'Channel deleted',
    },
  },
  detail: {
    loading: 'Loading channel…',
    meta: {
      connectionsOne: '1 connection open',
      connectionsOther: '{count} connections open',
      lastMessage: 'Last message {time}',
      noMessage: 'No message yet',
    },
    actions: {
      guide: 'Setup guide',
      disable: 'Disable',
      enable: 'Enable',
      more: 'More actions',
      edit: 'Edit details',
      delete: 'Delete',
    },
    // What a failed action says in its notification (the reason follows from the server's code).
    errors: {
      save: 'The change could not be saved',
      switch: 'The channel could not be switched on',
      verify: 'The checks could not run',
    },
    banner: {
      draft: {
        title: 'Setup not finished',
        text: 'This channel is not connected yet. Finish the setup: the bot starts answering once its credentials are verified.',
        action: 'Continue setup',
      },
      error: {
        title: 'The connection has a problem',
      },
      waiting: {
        title: 'No message has arrived yet',
        text: 'Cognipeer has not received anything from Teams yet. Check these three things:',
        endpoint: 'The messaging endpoint is set on your Azure Bot.',
        channel: 'The Microsoft Teams channel is turned on for the bot.',
        package: 'The app package is uploaded to Teams.',
      },
    },
    notice: {
      verified: 'All checks passed',
      failed: 'Some checks failed',
      dismiss: 'Dismiss',
    },
    access: {
      title: 'Where and who',
      where: 'Where it answers',
      who: 'Who may use it',
    },
    people: {
      title: 'People matching',
      emailMatch: {
        label: 'Match by email automatically',
        hint: 'A person whose email is verified by {platform} is matched to the Cognipeer user with the same email.',
      },
      domains: {
        label: 'Allowed email domains',
        empty: '(empty = all)',
        hint: 'Leave empty to allow every verified email. Up to {max} domains.',
        placeholder: 'example.com',
        invalid: '“{value}” is not a domain name. Use something like example.com.',
      },
      notes: {
        noAccount: 'A person who cannot be matched to a Cognipeer user is told to ask their admin.',
      },
      saved: 'People matching updated',
    },
    outbound: {
      title: 'Messages from the agent',
      label: 'The agent may write on its own',
      hint: "With the channel tools, the agent can message people and post in channels as this bot, for example to report on a task it is doing. The agent's owner still has to give it the tools, and sending follows the agent's approval settings.",
      rules: {
        slack: 'It posts only in public channels of this workspace that the bot was invited to (never in private or shared channels), and says on whose behalf it writes.',
        teams: 'It posts only in the channels of teams the bot is installed in, writes only to people who have the app, and says on whose behalf it writes.',
      },
      on: 'The agent may now write on its own',
      off: 'The agent no longer writes on its own',
    },
    connection: {
      title: 'Connection',
      changeTokens: 'Change tokens',
      renewSecret: 'Renew secret',
      addTokens: 'Add tokens',
      addCredentials: 'Add credentials',
      downloadManifest: 'Download manifest',
      downloadPackage: 'Download Teams package',
      downloadFailed: 'The file could not be downloaded',
      noCredentials: 'No credentials are saved yet.',
      bot: 'Bot',
      workspace: 'Workspace',
      appToken: 'App-level token',
      botToken: 'Bot token',
      mode: 'Connection mode',
      socketMode: 'Socket Mode (outbound connection)',
      scopes: 'Granted permissions ({count})',
      createdBy: 'Created by',
      appId: 'App ID',
      tenantId: 'Tenant ID',
      secret: 'Client secret',
      secretUpdated: 'updated {date}',
      endpoint: 'Messaging endpoint',
      knownTeams: 'Teams the bot is in',
    },
    edit: {
      title: 'Edit channel',
      subtitle: "Name, description and the language of the bot's own messages.",
      sectionDetails: 'Details',
      sectionDetailsHint: 'How this channel is named in Cognipeer.',
      name: 'Name',
      nameHint: 'Only the name in Cognipeer changes. The app in {platform} keeps its own name.',
      nameRequired: 'Enter a name.',
      nameTooLong: 'At most {max} characters.',
      nameAria: 'Channel name',
      description: 'Description',
      descriptionAria: 'Channel description',
      optional: 'optional',
      descriptionTooLong: 'At most {max} characters.',
      sectionLanguage: 'Bot language',
      sectionLanguageHint: "The language of the bot's own messages.",
      language: 'Language',
      languageAria: 'Bot language',
      languageHint: "The bot writes its own messages (such as refusals) in this language. Answers come in the agent's language.",
      summary: {
        channel: 'Channel',
        platform: 'Platform',
        workspace: 'Workspace',
        state: 'State',
        ready: 'Ready to save',
      },
      checklist: {
        name: 'Name entered',
        changed: 'Something to save',
      },
      ready: '{done} of {total} ready',
      saved: 'Channel updated',
    },
  },
  // The cells the list and the channel page share (agent, where, who).
  cells: {
    agent: {
      skipped: 'This agent is not ready: the channel does not answer until it is.',
    },
    where: {
      dm: 'DM',
      dmOnly: 'Direct messages only',
      allChannels: 'All channels',
      nowhere: 'Nowhere',
    },
    who: {
      everyone: 'Everyone',
      nobody: 'Nobody',
      group: '{name} (group)',
      unknownGroup: 'A group',
      unknownPerson: 'A person',
    },
    more: '+{count}',
    moreAria: '{count} more: {names}',
  },
  // The Channels section of an agent's Ship tab.
  toolGroup: {
    name: 'Channels (Slack / Teams)',
    description: "Write to Slack or Teams as the agent's own bot. Works where the agent is deployed to a channel whose admin lets it write on its own.",
    typeLabel: 'System',
    tools: {
      list_channels: 'List the channels the bot can post to (read-only).',
      send_direct_message: 'Send a direct message to a person, found by email.',
      send_channel_message: 'Post in a channel, or in the thread of a message it posted.',
      update_message: 'Edit a message the agent sent.',
    },
  },
  ship: {
    title: 'Channels',
    description: 'Slack and Microsoft Teams channels where this agent answers.',
    add: 'Add channel',
    empty: 'This agent is not connected to Slack or Microsoft Teams yet.',
    loadFailed: 'The channels could not be loaded.',
    retry: 'Try again',
    openAria: 'Open {name}',
  },
};
