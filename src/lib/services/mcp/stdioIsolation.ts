/**
 * A home directory and package caches of their own for the stdio processes of each workspace (`MCP_STDIO_ISOLATE_HOME`,
 * OWASP MCP04/MCP01). Without it every workspace's subprocess shares the gateway user's home: its `~/.npmrc` (which can
 * hold a registry token), its tool configuration and the npm/uv package caches, so one workspace's package can read or
 * seed what another one installs.
 *
 * Layout: `<DATA_DIR>/mcp-stdio/<workspace>/{home,npm-cache,uv-cache}`. `<workspace>` is made from the workspace id and
 * never contains a path separator or a dot; a short hash of the exact id is part of it, so two ids never share a
 * directory, not even ids that differ only in case (on a case-insensitive file system) or in characters a directory
 * name cannot hold. The processes of a run with no workspace id get a directory of their own as well.
 */

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getConfig } from '@/lib/core/config';

/** The folder of the isolated homes, inside the data directory. */
export const STDIO_HOME_ROOT = 'mcp-stdio';

/** Directory name of a run that names no workspace. */
const NO_WORKSPACE_DIR = 'no-workspace';

export interface StdioHomeDirs {
  /** The workspace's directory (parent of the three below). */
  root: string;
  home: string;
  npmCache: string;
  uvCache: string;
}

/**
 * The directory name for a workspace id: a readable prefix (letters, digits, `_`, `-`; at most 40 characters) and a hash
 * of the exact id. A plain id and a hostile one (`../x`, `a/b`, `..`, an absolute path, a NUL) both give a single path
 * segment that cannot leave the base directory.
 */
export function workspaceDirName(workspaceId: string | undefined): string {
  if (!workspaceId) return NO_WORKSPACE_DIR;
  const slug = workspaceId.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^[_-]+/, '').slice(0, 40) || 'ws';
  const hash = createHash('sha256').update(workspaceId, 'utf8').digest('hex').slice(0, 16);
  return `${slug}-${hash}`;
}

/** The directories of a workspace under `dataDir` (default: the configured `DATA_DIR`). Nothing is created. */
export function stdioHomeDirs(
  workspaceId: string | undefined,
  dataDir: string = getConfig().storage.dataDir,
): StdioHomeDirs {
  const base = path.resolve(dataDir, STDIO_HOME_ROOT);
  const root = path.join(base, workspaceDirName(workspaceId));
  // The name above cannot hold a separator or a dot; this checks that the result really sits inside the base all the same.
  const relative = path.relative(base, root);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) {
    throw new Error('The workspace directory of a stdio process must be a direct child of the stdio folder');
  }
  return {
    root,
    home: path.join(root, 'home'),
    npmCache: path.join(root, 'npm-cache'),
    uvCache: path.join(root, 'uv-cache'),
  };
}

/** Create the directories of a workspace (owner access only) and return them. Throws when they cannot be created. */
export function prepareStdioHome(workspaceId: string | undefined): StdioHomeDirs {
  const dirs = stdioHomeDirs(workspaceId);
  for (const dir of [dirs.home, dirs.npmCache, dirs.uvCache]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dirs;
}

/**
 * The settings that point a process at the directories: its home (both names, for Windows) and the two package caches.
 * Forced last, so neither the gateway's environment nor the server's own `env` replaces them.
 */
export function isolatedHomeEnv(dirs: StdioHomeDirs): Record<string, string> {
  return {
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    NPM_CONFIG_CACHE: dirs.npmCache,
    UV_CACHE_DIR: dirs.uvCache,
  };
}
