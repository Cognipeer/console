/**
 * Header authentication of a hosted MCP server: the switch and the header name on the create screen
 * (`CreateMcpModal`), the card, the connector secret and the connection details on the Security tab
 * (`McpSecurityPanel`, `McpHeaderSecretModal`), the Usage tab and the request log labels.
 * Registered in `en.ts` as `mcpHeaderAuth`; the twin is `mcpHeaderAuth.tr.ts`.
 */
export const mcpHeaderAuthEn = {
  create: {
    label: 'Header authentication',
    hint: 'Optional, off by default. Lets clients that can send only one custom header, such as Claude custom connectors, call this server. Authorization: Bearer keeps working either way.',
    secretHint: 'After saving, create a connector secret on the Security tab for clients that cannot hold an API token.',
  },
  switch: {
    label: 'Accept a credential in a custom header',
  },
  name: {
    label: 'Header name',
    hint: 'The exact name you enter in the client. Claude accepts only custom header names that Anthropic has approved; X-API-Key is accepted for every connector. Ask Claude Support to approve any other name.',
    placeholder: 'X-API-Key',
  },
  errors: {
    required: 'Enter a header name',
    format: 'Use letters, digits and hyphens only (no underscore), up to {max} characters',
    reserved: '"{name}" is used by HTTP or by the platform. Choose another name',
    authorization: 'Authorization already works with "Bearer <token>". Choose a custom name',
  },
  card: {
    title: 'Header authentication',
    description:
      'Let clients that can send only one custom header, such as Claude custom connectors, call this server. The credential is an API token limited to this server and to the MCP service, or a secret of its own. Authorization: Bearer keeps working either way.',
    tokenNote:
      'Only an API token that is limited to this MCP server and to the MCP service is accepted in this header; any other token is refused. Create a dedicated token limited to both: pick this server under MCP servers, restrict its service permissions to MCP (the API documentation shows how) and set an expiry.',
    tokenLink: 'Open API Tokens',
    sharedWarning:
      'Everyone who uses the connector shares this token, and calls appear in the logs as its owner. Use a dedicated token with an expiry and, if you can, an IP allowlist.',
    publicNote: 'Not used by public URLs: they need no authentication.',
    hintsTitle: 'Paste into the client',
    unsavedNote: 'You have unsaved changes: the details below show the saved setting.',
    save: 'Save',
    saved: 'Header authentication saved',
    saveFailed: 'The setting could not be saved',
  },
  secret: {
    title: 'Connector secret',
    description:
      'A secret of its own for this server, for clients that cannot hold an API token. It works only on this server\'s connector URL.',
    unsupported:
      'A server whose tools reach past Cognipeer (a browser or a sandbox) takes an API token only, not a connector secret.',
    noPerson:
      'Calls made with the secret have no person behind them: the logs show a connector, and the server\'s access list and your IAM policies do not apply. The secret is the access decision.',
    notSet: 'No secret set',
    status: {
      generated: 'Generated, ends in {hint}',
      generatedNoHint: 'Generated',
      custom: 'Your own secret, {length} characters',
      setAt: 'Set {when}',
      overlap: 'Old secret also valid until {when}',
    },
    generate: 'Generate a secret',
    custom: 'Type my own',
    replace: 'Replace secret',
    revoke: 'Revoke',
    value: {
      label: 'Secret',
      hint: 'At least {min} characters from the keyboard (no accents), no space at either end.',
    },
    errors: {
      short: 'Use at least {min} characters',
      long: 'Use at most {max} characters',
      charset: 'Use plain keyboard characters only (no accents, no line breaks)',
      edges: 'Remove the spaces at the start or end',
      apiToken: 'This looks like an API token. A token cannot be a connector secret: type another value or generate one',
    },
    warnings: {
      lowVariety: 'Very few different characters, easy to guess',
      context: 'Contains the server\'s name or key',
      common: 'A very common value',
      proceed: 'You can still use it, but you have to confirm it first.',
      accept: 'Use this value anyway',
    },
    grace: {
      label: 'Keep the old secret working for',
      none: 'Not at all',
      '1h': '1 hour',
      '24h': '24 hours',
      hint: 'Update the client with the new secret within this time.',
    },
    modal: {
      createTitle: 'Create a connector secret',
      replaceTitle: 'Replace the connector secret',
      mode: 'How to set the secret',
      generateText: 'Cognipeer creates a long random secret and shows it once. Paste it into the client straight away.',
      replaceNote: 'The client must be updated with the new secret. Until then it is refused, unless you keep the old secret working for a while.',
      submitGenerate: 'Generate',
      submitCustom: 'Save secret',
      cancel: 'Cancel',
      close: 'Close',
    },
    once: {
      title: 'Copy your secret now',
      body: 'It is shown only once and cannot be read again. Paste it into the client now.',
      done: 'I have stored it',
      valueLabel: 'Your new secret',
      copy: 'Copy secret',
      copied: 'Copied',
      leave: 'The secret is not stored yet. It cannot be shown again once this window is closed.',
      leaveBack: 'Go back',
      leaveClose: 'Close anyway',
    },
    revokeDialog: {
      title: 'Revoke the connector secret',
      confirm: 'Revoke the secret? Clients using it stop working at once.',
      confirmLabel: 'Revoke secret',
    },
    saved: 'Secret saved',
    savedWeak: 'Secret saved, but it is a weak choice: {reasons}.',
    revoked: 'Secret revoked',
    failed: 'The secret could not be saved',
    revokeFailed: 'The secret could not be revoked',
    serverErrors: {
      requiresHeaderAuth: 'Turn on header authentication and save it first.',
      unsupported: 'This server accepts an API token only, not a connector secret.',
      changed: 'Someone else changed the secret meanwhile. Reload the page and try again.',
      weak: 'The server found this value weak and did not save it. Tick "Use this value anyway" to save it, or choose a stronger one.',
      apiToken: 'This value is or contains an API token, and a token cannot be a connector secret. Type another value or generate one.',
      forbidden: 'Creating or replacing a connector secret needs admin permission on MCP servers.',
    },
  },
  connect: {
    title: 'Connect from Claude',
    intro:
      'In Claude, add a custom connector and choose API key > Send as > Custom header with these values. Other MCP clients that can send a custom header use the same values.',
    credential: 'Credential',
    apiToken: 'API token',
    secret: 'Connector secret',
    url: 'Server URL',
    secretUrl: 'Connector URL',
    urlHint: 'Claude picks the transport from the address: an address ending in /sse uses SSE. Keep both protocols enabled for this server.',
    headerName: 'Header name',
    headerValue: 'Header value (your API token)',
    secretValue: 'Header value (your connector secret)',
    placeholderToken: '<your API token>',
    placeholderSecret: '<your connector secret>',
    claudeCode: 'Claude Code',
    curl: 'curl',
    approval: 'Claude accepts only custom header names that Anthropic has approved; X-API-Key is accepted for every connector.',
    tokenNote: 'Use a dedicated API token limited to this server and to the MCP service. Any other token is refused.',
    secretNote: 'The secret works only on this connector URL, not on the API token URL.',
    noSecret: 'Set a connector secret on the Security tab to use this option.',
    openSecurity: 'Open the Security tab',
    copy: 'Copy {what}',
    copied: 'Copied',
  },
  badge: 'Header: {name}',
  badgeSecret: 'Connector secret',
  logs: {
    callerConnector: 'Connector',
    channelConnector: 'Connector (header secret)',
    credential: 'Credential',
    credentialToken: 'API token in header {name}',
    credentialSecret: 'Connector secret in header {name}',
    credentialSecretGeneration: 'Connector secret in header {name}, generation {generation}',
  },
};
