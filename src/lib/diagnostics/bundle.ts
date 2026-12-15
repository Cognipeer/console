/**
 * The support bundle as a file: its name and its bytes.
 *
 * Its own module (no server imports) so the Diagnostics page, the API and the doctor CLI name and write the file the
 * same way: a bundle made from the page and one made with `npm run doctor -- --bundle` differ only in their content's
 * moment and origin, never in their format.
 */

/** The file name of a support bundle: product, deployment and time, nothing that names the customer. */
export function bundleFileName(report: {
  generatedAt: string;
  summary: { deployment: { mode: string }; product?: { version: string | null } };
}): string {
  const stamp = report.generatedAt.replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  const version = (report.summary.product?.version ?? 'dev').replace(/[^A-Za-z0-9._-]/g, '') || 'dev';
  const mode = report.summary.deployment.mode.replace(/[^a-z]/g, '') || 'unknown';
  return `cognipeer-diagnostics-${version}-${mode}-${stamp}.json`;
}

/** The bundle's bytes: the report as indented JSON with a final newline. */
export function serializeBundle(report: unknown): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
