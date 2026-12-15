/**
 * The Tools screens: the review of the actions an MCP tool lists (a new or changed definition waits for approval) and
 * the header names an accepting tool passes on. Registered in `en.ts` as `toolReview`; the twin is `toolReview.tr.ts`.
 */
export const toolReviewEn = {
  title: 'Actions waiting for review',
  body: 'The upstream server added or changed these actions. They cannot be used by agents or run from the test tab until you approve them.',
  reason: {
    new: 'New action',
    changed: 'Changed since it was approved',
    scan: "Flagged by the scan: needs an admin's review",
  },
  approved: 'Approved definition',
  pending: 'Definition waiting for review',
  showSchema: 'Show input schema',
  hideSchema: 'Hide input schema',
  findings: 'What the scan found',
  approve: 'Approve',
  reject: 'Reject',
  approveAll: 'Approve all that are not flagged',
  rejected: {
    title: 'Rejected actions',
    body: 'These actions are switched off. Enabling one switches it on for the definition you rejected.',
  },
  enable: 'Enable',
  stale: 'The definition changed since it was shown. Review it again.',
  adminRequired: 'Approving a flagged definition needs the Tools admin permission. You can reject it.',
  heldNotice: 'This action is waiting for review and was not run.',
  badge: '{count} waiting for review',
  since: 'since {time}',
  approvedDone: 'Approved: {names}',
  rejectedDone: 'Rejected: {names}',
  enabledDone: 'Enabled: {names}',
  headers: {
    title: 'Runtime headers',
    switch: 'Accept caller headers',
    description: 'Allow API, A2A and realtime callers to pass per-request headers to the upstream.',
    save: 'Save',
    saved: 'Runtime header policy saved',
    failed: 'Failed to update runtime header policy',
    names: {
      label: 'Header names to pass on',
      help: "Only the headers you list here are passed to the tool's upstream. Without a name, no caller header is passed on.",
      required: 'List at least one header name to accept caller headers.',
      placeholder: 'e.g. X-Request-Region',
    },
  },
};
