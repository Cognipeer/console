/**
 * Module manifest contract.
 *
 * A module (`src/modules/<id>/module.ts`) declares, as plain data, everything the
 * platform needs to wire it in: API plugins, public (no-session) paths, licence
 * rules and DB mixins. `scripts/gen-modules.mjs` reads every manifest and writes
 * the registries under `src/modules/_generated/`; the registries are checked in
 * and `npm run gen:modules:check` fails when they are stale.
 *
 * Manifests are DATA ONLY: they reference code by `{ name, from }` (export name and
 * module specifier) and never import it. That keeps the generator cheap (no plugin
 * or database code is loaded) and keeps the DB mixin leaf rule intact (see
 * src/enterprise/db-mixins.ts). The generated files do the imports, so `tsc` checks
 * every reference.
 *
 * This file has no runtime dependencies and is part of the community edition.
 */

export type ModuleEdition = 'community' | 'enterprise';

/** A named export of a module, referenced by name so the manifest imports nothing. */
export interface CodeRef {
  /** Export name, e.g. `gpuAgentApiPlugin`. */
  name: string;
  /** Module specifier, e.g. `@/server/api/plugins/gpu-agent`. */
  from: string;
}

export const ref = (name: string, from: string): CodeRef => ({ name, from });

export interface ModuleDbDecl {
  /**
   * Composition position among ALL modules' mixins (lower is applied first).
   * Mixins are composed `m(m(...Base))`, so the order is semantic.
   */
  order: number;
  mongodb?: CodeRef[];
  sqlite?: CodeRef[];
  /** The Postgres twins of the `sqlite` mixins (src/lib/database/postgres.provider.ts). */
  postgres?: CodeRef[];
}

export interface ModuleLicenseRule {
  prefixes: string[];
  exemptPrefixes?: string[];
  requiresOnPrem?: boolean;
}

export interface ModuleManifest {
  /** Licence module id for enterprise modules (`device-center`); a plain id otherwise. Must be a string literal. */
  id: string;
  /** Must be a string literal (tools/edition.mjs may read it textually). */
  edition: ModuleEdition;
  /** platform-services id of the navigation service this module owns, if any. */
  service?: string;
  /**
   * Registration position of this module's API plugins among all modules of its
   * edition (lower first, ties by id). Plugin order is semantic: gpu-terminal before
   * sandbox-terminal so `@fastify/websocket` exists when the realtime plugin registers.
   */
  order: number;
  /** Fastify plugins, registered in array order. */
  api?: CodeRef[];
  /** Paths and prefixes served without a session (the plugin authenticates itself). */
  publicApi?: { paths?: string[]; prefixes?: string[] };
  /** Licence gate for the module's session/admin API surface. */
  license?: ModuleLicenseRule;
  /** Database mixins. One decl per composition slot. */
  db?: ModuleDbDecl[];
}

export const defineModule = <T extends ModuleManifest>(manifest: T): T => manifest;
