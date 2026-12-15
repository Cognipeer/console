/**
 * What the MCP screens say about trust: the instructions an upstream server sent (held for review like a tool
 * definition), the actions that need MCP admin permission, the guardrail indicator of the monitor, the public path
 * hint, the shared sandbox note and the withheld request log row. Registered in `en.ts` as `mcpSecurity`; the twin is
 * `mcpSecurity.tr.ts`.
 */
export const mcpSecurityEn = {
  instructions: {
    title: 'Server instructions changed',
    body: 'The upstream server sent different instructions. They are not served to clients until you approve them.',
    reason: {
      new: 'New instructions',
      changed: 'Changed instructions',
      scan: 'Flagged by the scan: needs your review',
    },
    approved: 'Approved text (served now)',
    approvedNone: 'No upstream instructions are served at the moment.',
    pending: 'Text waiting for review',
    noText: 'You can see that a text is waiting, but only editors can read it.',
    approve: 'Approve instructions',
    reject: 'Reject instructions',
    stale: 'The instructions changed since they were shown. Review them again.',
    policyHint:
      'The change policy "approve" holds changed instructions like changed tools; "notify" accepts them (flagged text always waits).',
    since: 'since {time}',
    length: '{count} characters',
    findings: 'What the scan found',
    guardrailFinding: 'Found by the guardrail',
    heldByGuardrail: 'Held by the guardrail: approving takes MCP admin access',
    rejectNote: 'Rejecting keeps the approved text and does not raise this text again.',
    approvedDone: 'Instructions approved',
    rejectedDone: 'Instructions rejected',
  },
  adminRequired: {
    toolChangePolicy:
      'Switching to "notify" lets the upstream server change tool definitions and instructions without review. It needs MCP admin permission.',
    toolReview:
      'This item was flagged by the scan, or the request also edits what the server lists. Approving it needs MCP admin permission. You can still reject it.',
    lowerCaution:
      'Marking a tool read-only, non-destructive or closed-world needs MCP admin permission, because it makes agents ask less.',
    publicExposure: 'Serving a server at its public URL needs MCP admin permission.',
    subprocess: 'Running a package as a process on this host needs MCP admin permission.',
    stdioSource: 'Package servers need MCP admin permission unless a persistent sandbox is available.',
    browser: 'The browser provider needs MCP admin permission.',
    hubPublic: 'Serving a hub at its public URL needs MCP admin permission.',
  },
  guardrail: {
    column: 'Guardrail',
    none: 'No guardrail',
    noneHint: 'Calls of this server are not checked by a guardrail.',
    missing: 'Guardrail missing',
    missingHint:
      'This server is bound to guardrail "{key}", which no longer exists: its calls are not checked. Choose another guardrail.',
    monitorOnly: 'Monitor only',
    monitorOnlyHint: 'Monitor only: findings are logged, nothing is blocked.',
    defaultCheck: 'Default result check (only observes)',
    defaultCheckHint:
      'New servers start with a check that records hidden instructions and credentials in results. It never blocks. Choose another guardrail, or turn it off, here.',
    defaultCheckNote: 'New servers are checked for hidden instructions in results (monitor only).',
  },
  audit: {
    requestColumn: 'Request',
    requestId: 'Request ID',
    gate: 'Permission level asked',
    peerAddress: 'Connection address',
    peerHint: 'The address the connection came from. The forwarded address above can be set by the caller.',
  },
  hub: {
    internalNeedsWrite: 'You need write access to MCP (and to the module) to add internal instances.',
  },
  publicPath: {
    hint: 'Leave blank for a random unguessable path. Set your own to get a memorable, stable public URL: it must be unique and at least 12 characters (letters, numbers, hyphens). Anyone who knows the URL can call a public endpoint, so use a long, unguessable path.',
  },
  sandboxShared: {
    title: 'One process for every caller',
    text: 'A server hosted in a persistent sandbox is one process. Its files, environment and state are shared by every caller of the server, so people who should not see the same data need separate servers.',
  },
  logs: {
    personalWithheld:
      "This call was made with another person's connection. Only that person and MCP admins can see its content.",
  },
};
