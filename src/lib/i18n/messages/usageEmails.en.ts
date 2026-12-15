/**
 * The `usageEmails` namespace: the usage email settings card (usage page) and the personal preferences card
 * (account page). Turkish counterpart in usageEmails.tr.ts must keep the same keys.
 */

export const usageEmailsEn = {
  settings: {
    title: 'Usage emails',
    description: 'Emails to the workspace owners and admins about credits and plan limits.',
    alerts: 'Low balance and limit alerts',
    alertsHint: 'When credits fall to 20%, 5% and 0, and when a monthly limit reaches 80% and 100%.',
    weekly: 'Weekly summary',
    weeklyHint: 'Mondays at 09:00: the last 7 days\' spend, top models and agents, balance and limits.',
    monthly: 'Monthly summary',
    monthlyHint: 'On the 1st at 09:00: last month compared with the month before.',
    timeZone: 'Time zone',
    timeZoneHint: 'The summaries are sent at 09:00 in this time zone.',
    locale: 'Default language',
    localeHint: 'For recipients who have not chosen a language on their account page.',
    save: 'Save',
    saved: 'Usage email settings saved',
    saveFailed: 'Usage email settings could not be saved',
    loadFailed: 'Usage email settings could not be loaded',
  },
  preferences: {
    title: 'Usage emails',
    description: 'Emails you receive as an owner or admin of this workspace.',
    alerts: 'Low balance and limit alerts',
    weekly: 'Weekly usage summary',
    monthly: 'Monthly usage summary',
    locale: 'Language',
    localeDefault: 'Workspace default ({locale})',
    save: 'Save',
    saved: 'Email preferences saved',
    saveFailed: 'Email preferences could not be saved',
  },
  locales: {
    en: 'English',
    tr: 'Turkish',
  },
};
