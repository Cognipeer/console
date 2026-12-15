/**
 * The `costCentres` namespace: the Cost centres page (spend folded by the cost centre or department of the people who
 * made it). Turkish counterpart lives in costCentres.tr.ts and must keep the same keys and {placeholders}.
 */

export const costCentresEn = {
  eyebrow: 'Operate · Cost',
  title: 'Cost centres',
  subtitle: 'Spend of the people in each cost centre or department',
  groupBy: {
    costCenter: 'Cost centre',
    department: 'Department',
  },
  totalSpend: 'Total spend',
  scopeNote: 'Counts model usage ({services}), the same figures as the model and agent views. A person is placed by the value they have now, so the figures of a past period follow the person.',
  columns: {
    name: 'Name',
    people: 'People',
    requests: 'Requests',
    tokens: 'Tokens',
    cost: 'Cost',
    share: 'Share',
  },
  unassigned: 'Unassigned',
  unassignedHint: 'People with no {field} set',
  noUser: 'Not attributed',
  noUserHint: 'Spend that is not tied to a person (for example gateway traffic with a service key)',
  fixPeople: 'Set it in People',
  topPeople: 'Top people',
  namesHidden: 'Names of the people are shown to owners, admins and people who can read IAM.',
  unknownPerson: 'Unknown person',
  empty: {
    title: 'No spend observed in this window.',
    description: 'Spend appears here once people use models and have a {field} set.',
  },
  loadFailed: 'Cost centres could not be loaded',
  retry: 'Try again',
};
