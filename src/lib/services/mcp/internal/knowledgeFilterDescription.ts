/** The `filter` argument's description of a knowledge base search tool. A leaf module: the served tool list builds it again too. */

import type { IRagFieldGuideEntry } from '@/lib/database';
import { describeFilterFields } from '@/lib/services/rag/table/fieldGuide';

/** The filterable keys and what the guide may say of them. */
export function searchFilterDescription(filterableFields: string[], fieldGuide?: Record<string, IRagFieldGuideEntry>): string {
  return 'Optional metadata filter. Supported fields: '
    + `${describeFilterFields(filterableFields, fieldGuide)}. `
    + 'Use { "field": value } for equality or operators '
    + '$eq, $ne, $gt, $gte, $lt, $lte, $in, $nin, $exists, combined with $and / $or / $not.';
}
