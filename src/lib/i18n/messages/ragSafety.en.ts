/**
 * The "Security" section of a knowledge base's create and edit forms (`components/rag/RagSafetyFields`): PII and
 * guardrail screening of what is indexed, asked and returned.
 * Registered in `en.ts` as `ragSafety`; the twin is `ragSafety.tr.ts`.
 */
export const ragSafetyEn = {
  title: 'Security',
  description:
    'Screen personal data and unsafe content at the three places text crosses this knowledge base. Each stage uses a PII policy and/or a guardrail of the project. The answer model is protected by its own settings.',
  adminNote: 'Changing this on an existing knowledge base needs Knowledge Engine admin.',
  off: 'off',
  summaryLabel: 'Screening',
  stages: {
    ingest: {
      label: 'Indexing',
      hint: 'A document’s text before it is chunked and embedded. What is removed here is never in the vectors, and cannot come back in a search. The stored original is not changed. A document the PII policy cannot scan in full (custom patterns stop at 262,144 characters) is refused, never indexed unscreened.',
    },
    query: {
      label: 'Questions',
      hint: 'The question before it is embedded, searched and written to the query log.',
    },
    retrieval: {
      label: 'Returned passages',
      hint: 'Every passage a search hands on to a caller, an agent, an MCP client or the answer model. The place to stop instructions planted in a document.',
    },
  },
  pii: {
    label: 'PII policy',
    placeholder: 'No PII screening',
    action: 'When it finds personal data',
    actions: {
      redact: 'Redact (replace with the category)',
      mask: 'Mask',
      block: 'Refuse the text',
    },
  },
  guardrail: {
    label: 'Guardrail',
    placeholder: 'No guardrail',
    hint: 'Only guardrails that run on the input hook are listed. Prefer fast checks (regex, prompt shield, PII, secrets): on returned passages the guardrail runs once per passage.',
    missing: 'Guardrail “{key}” is not in this project, or does not run on the input hook. Saving fails until another is chosen.',
    disabledSuffix: 'disabled',
  },
  onViolation: {
    label: 'A refused passage',
    drop: 'Leave it out of the results',
    fail: 'Refuse the whole search',
  },
  loading: 'Loading…',
  reindex: {
    title: 'Saving this starts a re-index',
    body: 'The screening of indexed text changed. Every document is screened, chunked and embedded again in the background; searches keep answering from the current vectors until it finishes.',
  },
};
