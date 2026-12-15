/**
 * The `help` namespace: the Help menu of the left menu (Documentation, Diagnostics, Contact Support and the
 * recent failed requests with their references) and the text of the dashboard's error page. Used by
 * src/components/layout/launcher/HelpMenu.tsx and src/app/dashboard/error.tsx. help.tr.ts must keep the same keys.
 * `topics` are the kinds of refusal of src/lib/support/errorCatalog.ts.
 */

export const helpEn = {
  menuLabel: 'Help',
  docs: 'Documentation',
  docsHint: 'The guide for this page',
  diagnostics: 'Diagnostics',
  diagnosticsHint: 'Check the health of your setup',
  support: 'Contact Support',
  supportHint: 'Open a request with Cognipeer Support',
  supportHintWithErrors: 'Your recent errors are attached',
  recentErrors: 'Recent errors',
  reference: 'Reference',
  copyReference: 'Copy reference',
  copied: 'Copied',
  whatToDo: 'What to do',
  topics: {
    session: 'Sign-in problem',
    permission: 'No permission',
    licence: 'Not in your licence',
    limit: 'Plan limit reached',
    rateLimit: 'Too many requests',
    server: 'Server error',
    request: 'Request refused',
  },
  /** The summary Support receives when it is opened from the menu; `{count}` is the number of recent failed requests. */
  supportSummary: 'Opened from the console. Recent failed requests: {count}',
  errorPage: {
    title: 'This page could not be loaded',
    body: 'Try again. If it keeps failing, report it to Support: the error details and the references of the failed requests are attached for you.',
    bodyNoSupport: 'Try again. If it keeps failing, send the reference below to your administrator.',
    retry: 'Try again',
    report: 'Report to Support',
    reportFailed: 'Support could not be opened. Try again, or send the reference to your administrator.',
  },
};
