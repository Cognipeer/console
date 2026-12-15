/**
 * SQLite Provider – Tenant operations mixin
 */

import type { ITenant, ITenantUserDirectoryEntry } from '../provider.interface';
import type { Constructor, SqliteRow } from './types';
import { SQLiteProviderBase, TABLES } from './base';

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function TenantMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class TenantOps extends Base {
    // ── Cross-tenant user directory (main DB) ────────────────────────

    async registerUserInDirectory(entry: ITenantUserDirectoryEntry): Promise<void> {
      const db = this.getMainDb();
      const now = this.now();
      const normalizedEmail = this.normalizeEmail(entry.email);

      db.prepare(`
        INSERT INTO ${TABLES.tenantUserDirectory} (email, tenantId, tenantSlug, tenantDbName, tenantCompanyName, createdAt, updatedAt)
        VALUES (@email, @tenantId, @tenantSlug, @tenantDbName, @tenantCompanyName, @createdAt, @updatedAt)
        ON CONFLICT(email, tenantId) DO UPDATE SET
          tenantSlug = @tenantSlug,
          tenantDbName = @tenantDbName,
          tenantCompanyName = @tenantCompanyName,
          updatedAt = @updatedAt
      `).run({
        email: normalizedEmail,
        tenantId: entry.tenantId,
        tenantSlug: entry.tenantSlug,
        tenantDbName: entry.tenantDbName,
        tenantCompanyName: entry.tenantCompanyName,
        createdAt: now,
        updatedAt: now,
      });
    }

    async unregisterUserFromDirectory(email: string, tenantId: string): Promise<void> {
      const db = this.getMainDb();
      db.prepare(`DELETE FROM ${TABLES.tenantUserDirectory} WHERE email = @email AND tenantId = @tenantId`)
        .run({ email: this.normalizeEmail(email), tenantId });
    }

    async listTenantsForUser(email: string): Promise<ITenantUserDirectoryEntry[]> {
      const db = this.getMainDb();
      const rows = db.prepare(`SELECT * FROM ${TABLES.tenantUserDirectory} WHERE email = @email`)
        .all({ email: this.normalizeEmail(email) }) as SqliteRow[];

      return rows.map((r) => ({
        email: r.email as string,
        tenantId: r.tenantId as string,
        tenantSlug: r.tenantSlug as string,
        tenantDbName: r.tenantDbName as string,
        tenantCompanyName: r.tenantCompanyName as string,
        createdAt: this.toDate(r.createdAt),
        updatedAt: this.toDate(r.updatedAt),
      }));
    }

    // ── Tenant CRUD (main DB) ────────────────────────────────────────

    async createTenant(
      tenantData: Omit<ITenant, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<ITenant> {
      const db = this.getMainDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.tenants} (
          id, companyName, slug, dbName, licenseType, licenseId, licenseKey,
          licenseStatus, licensePayload, licenseActivatedAt, licenseLastVerifiedAt,
          licenseExpiresAt, licenseError, ownerId, createdAt, updatedAt
        )
        VALUES (
          @id, @companyName, @slug, @dbName, @licenseType, @licenseId, @licenseKey,
          @licenseStatus, @licensePayload, @licenseActivatedAt, @licenseLastVerifiedAt,
          @licenseExpiresAt, @licenseError, @ownerId, @createdAt, @updatedAt
        )
      `).run({
        id,
        companyName: tenantData.companyName,
        slug: tenantData.slug,
        dbName: tenantData.dbName,
        licenseType: tenantData.licenseType,
        licenseId: tenantData.licenseId ?? null,
        licenseKey: tenantData.licenseKey ?? null,
        licenseStatus: tenantData.licenseStatus ?? 'free',
        licensePayload: tenantData.licensePayload === undefined ? null : this.toJson(tenantData.licensePayload),
        licenseActivatedAt: tenantData.licenseActivatedAt?.toISOString() ?? null,
        licenseLastVerifiedAt: tenantData.licenseLastVerifiedAt?.toISOString() ?? null,
        licenseExpiresAt: tenantData.licenseExpiresAt?.toISOString() ?? null,
        licenseError: tenantData.licenseError ?? null,
        ownerId: tenantData.ownerId ?? null,
        createdAt: now,
        updatedAt: now,
      });

      return {
        ...tenantData,
        _id: id,
        createdAt: new Date(now),
        updatedAt: new Date(now),
      };
    }

    async findTenantBySlug(slug: string): Promise<ITenant | null> {
      // A slug is matched as a plain value only.
      if (typeof slug !== 'string' || slug.length === 0) return null;
      const db = this.getMainDb();
      const row = db.prepare(`SELECT * FROM ${TABLES.tenants} WHERE slug = @slug`)
        .get({ slug }) as SqliteRow | undefined;
      return row ? this.mapTenantRow(row) : null;
    }

    async findTenantById(id: string): Promise<ITenant | null> {
      const db = this.getMainDb();
      const row = db.prepare(`SELECT * FROM ${TABLES.tenants} WHERE id = @id`)
        .get({ id }) as SqliteRow | undefined;
      return row ? this.mapTenantRow(row) : null;
    }

    async listTenants(options?: { includeClosed?: boolean }): Promise<ITenant[]> {
      const db = this.getMainDb();
      const where = options?.includeClosed ? '' : " WHERE lifecycleStatus IS NULL OR lifecycleStatus NOT IN ('purging', 'deleted')";
      const rows = db.prepare(`SELECT * FROM ${TABLES.tenants}${where}`).all() as SqliteRow[];
      return rows.map((r) => this.mapTenantRow(r));
    }

    async updateTenant(id: string, data: Partial<ITenant>): Promise<ITenant | null> {
      const db = this.getMainDb();
      const now = this.now();

      const sets: string[] = ['updatedAt = @updatedAt'];
      const params: Record<string, unknown> = { id, updatedAt: now };

      if (data.companyName !== undefined) { sets.push('companyName = @companyName'); params.companyName = data.companyName; }
      if (data.slug !== undefined) { sets.push('slug = @slug'); params.slug = data.slug; }
      if (data.dbName !== undefined) { sets.push('dbName = @dbName'); params.dbName = data.dbName; }
      if (data.licenseType !== undefined) { sets.push('licenseType = @licenseType'); params.licenseType = data.licenseType; }
      if (data.licenseId !== undefined) { sets.push('licenseId = @licenseId'); params.licenseId = data.licenseId; }
      if (data.licenseKey !== undefined) { sets.push('licenseKey = @licenseKey'); params.licenseKey = data.licenseKey; }
      if (data.licenseStatus !== undefined) { sets.push('licenseStatus = @licenseStatus'); params.licenseStatus = data.licenseStatus; }
      if (data.licensePayload !== undefined) { sets.push('licensePayload = @licensePayload'); params.licensePayload = this.toJson(data.licensePayload); }
      if (data.licenseActivatedAt !== undefined) { sets.push('licenseActivatedAt = @licenseActivatedAt'); params.licenseActivatedAt = data.licenseActivatedAt?.toISOString() ?? null; }
      if (data.licenseLastVerifiedAt !== undefined) { sets.push('licenseLastVerifiedAt = @licenseLastVerifiedAt'); params.licenseLastVerifiedAt = data.licenseLastVerifiedAt?.toISOString() ?? null; }
      if (data.licenseExpiresAt !== undefined) { sets.push('licenseExpiresAt = @licenseExpiresAt'); params.licenseExpiresAt = data.licenseExpiresAt?.toISOString() ?? null; }
      if (data.licenseError !== undefined) { sets.push('licenseError = @licenseError'); params.licenseError = data.licenseError; }
      if (data.ownerId !== undefined) { sets.push('ownerId = @ownerId'); params.ownerId = data.ownerId; }
      if (data.lifecycleStatus !== undefined) { sets.push('lifecycleStatus = @lifecycleStatus'); params.lifecycleStatus = data.lifecycleStatus; }
      if (data.offboarding !== undefined) { sets.push('offboarding = @offboarding'); params.offboarding = data.offboarding === null ? null : this.toJson(data.offboarding); }

      db.prepare(`UPDATE ${TABLES.tenants} SET ${sets.join(', ')} WHERE id = @id`).run(params);

      return this.findTenantById(id);
    }

    async transitionTenantOffboarding(
      id: string,
      expected: { lifecycleStatus: NonNullable<ITenant['lifecycleStatus']> | null; etag: string | null },
      patch: Partial<Pick<ITenant, 'lifecycleStatus' | 'offboarding' | 'licenseKey' | 'licensePayload'>>,
    ): Promise<ITenant | null> {
      const db = this.getMainDb();
      const sets: string[] = ['updatedAt = @updatedAt'];
      const params: Record<string, unknown> = { id, updatedAt: this.now() };
      if (patch.lifecycleStatus !== undefined) { sets.push('lifecycleStatus = @lifecycleStatus'); params.lifecycleStatus = patch.lifecycleStatus; }
      if (patch.offboarding !== undefined) { sets.push('offboarding = @offboarding'); params.offboarding = patch.offboarding === null ? null : this.toJson(patch.offboarding); }
      if (patch.licenseKey !== undefined) { sets.push('licenseKey = @licenseKey'); params.licenseKey = patch.licenseKey; }
      if (patch.licensePayload !== undefined) { sets.push('licensePayload = @licensePayload'); params.licensePayload = this.toJson(patch.licensePayload); }
      // The expected state: the update matches no row once another writer has moved the tenant on.
      const where = ['id = @id'];
      if (expected.lifecycleStatus === null) {
        where.push('lifecycleStatus IS NULL');
      } else {
        where.push('lifecycleStatus = @expectedStatus');
        params.expectedStatus = expected.lifecycleStatus;
      }
      // The etag: no record (or none with an etag) is a state of its own, never matched by a later one.
      if (expected.etag === null) {
        where.push(`json_extract(offboarding, '$.etag') IS NULL`);
      } else {
        where.push(`json_extract(offboarding, '$.etag') = @expectedEtag`);
        params.expectedEtag = expected.etag;
      }
      const { changes } = db.prepare(`UPDATE ${TABLES.tenants} SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`).run(params);
      return changes === 1 ? this.findTenantById(id) : null;
    }

    async deleteTenantMainRows(table: string, field: string, tenantId: string): Promise<number> {
      if (!IDENTIFIER_RE.test(table) || !IDENTIFIER_RE.test(field)) return 0;
      const db = this.getMainDb();
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === field)) return 0;
      return db.prepare(`DELETE FROM ${table} WHERE "${field}" = @tenantId`).run({ tenantId }).changes;
    }

    async countTenantMainRows(table: string, field: string, tenantId: string): Promise<number> {
      if (!IDENTIFIER_RE.test(table) || !IDENTIFIER_RE.test(field)) return 0;
      const db = this.getMainDb();
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === field)) return 0;
      return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE "${field}" = @tenantId`).get({ tenantId }) as { n: number }).n);
    }

    /** The row key of a main table (`id`, else SQLite's rowid), or null when the table or `field` is not there. */
    private mainRowKeyColumn(table: string, field: string): string | null {
      if (!IDENTIFIER_RE.test(table) || !IDENTIFIER_RE.test(field)) return null;
      const columns = this.getMainDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === field)) return null;
      return columns.some((c) => c.name === 'id') ? '"id"' : 'rowid';
    }

    async listTenantMainRowKeys(table: string, field: string, tenantId: string, limit: number): Promise<string[]> {
      const key = this.mainRowKeyColumn(table, field);
      if (!key) return [];
      const rows = this.getMainDb()
        .prepare(`SELECT CAST(${key} AS TEXT) AS k FROM ${table} WHERE "${field}" = @tenantId ORDER BY ${key} LIMIT @limit`)
        .all({ tenantId, limit: Math.max(1, Math.floor(limit)) }) as Array<{ k: string }>;
      return rows.map((row) => String(row.k));
    }

    async deleteTenantMainRowsByKeys(table: string, field: string, tenantId: string, keys: string[]): Promise<number> {
      const key = this.mainRowKeyColumn(table, field);
      if (!key || keys.length === 0) return 0;
      const params: Record<string, unknown> = { tenantId };
      keys.forEach((k, i) => { params[`k${i}`] = k; });
      const list = keys.map((_, i) => `@k${i}`).join(', ');
      return this.getMainDb()
        .prepare(`DELETE FROM ${table} WHERE "${field}" = @tenantId AND CAST(${key} AS TEXT) IN (${list})`)
        .run(params).changes;
    }

    protected mapTenantRow(r: SqliteRow): ITenant {
      return {
        _id: r.id as string,
        companyName: r.companyName as string,
        slug: r.slug as string,
        dbName: r.dbName as string,
        licenseType: r.licenseType as string,
        licenseId: r.licenseId as string | null | undefined,
        licenseKey: r.licenseKey as string | null | undefined,
        licenseStatus: r.licenseStatus as ITenant['licenseStatus'],
        licensePayload: r.licensePayload == null ? undefined : this.parseJson<Record<string, unknown> | null>(r.licensePayload, null),
        licenseActivatedAt: this.toDate(r.licenseActivatedAt),
        licenseLastVerifiedAt: this.toDate(r.licenseLastVerifiedAt),
        licenseExpiresAt: this.toDate(r.licenseExpiresAt),
        licenseError: r.licenseError as string | null | undefined,
        ownerId: r.ownerId as string | undefined,
        ...(r.lifecycleStatus != null ? { lifecycleStatus: r.lifecycleStatus as ITenant['lifecycleStatus'] } : {}),
        ...(r.offboarding != null ? { offboarding: this.parseJson<ITenant['offboarding']>(r.offboarding, null) } : {}),
        createdAt: this.toDate(r.createdAt),
        updatedAt: this.toDate(r.updatedAt),
      };
    }
  };
}
