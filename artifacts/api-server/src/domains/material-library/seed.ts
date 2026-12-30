/**
 * seed.ts — Idempotent seed for the Material Library.
 *
 * Upserts 13 categories + 500+ materials using ON CONFLICT DO UPDATE.
 * Safe to run multiple times; does not delete existing data.
 */

import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { upsertCategory, upsertMaterial, countMaterials } from "./materialLibraryRepository.js";
import { DEFAULT_CATEGORIES } from "@workspace/db/schema";
import { ALL_MATERIALS } from "./seedData.js";

async function hasMaterialLibrarySeedDmlPrivileges(): Promise<boolean> {
  const privileges = await db.execute(sql`
    SELECT
      has_table_privilege(current_user, 'ai_platform.material_categories', 'INSERT') AS categories_insert,
      has_table_privilege(current_user, 'ai_platform.material_categories', 'UPDATE') AS categories_update,
      has_table_privilege(current_user, 'ai_platform.materials', 'INSERT') AS materials_insert,
      has_table_privilege(current_user, 'ai_platform.materials', 'UPDATE') AS materials_update
  `);
  const grantState = privileges.rows?.[0] as
    | {
        categories_insert?: boolean;
        categories_update?: boolean;
        materials_insert?: boolean;
        materials_update?: boolean;
      }
    | undefined;
  return grantState?.categories_insert === true &&
    grantState.categories_update === true &&
    grantState.materials_insert === true &&
    grantState.materials_update === true;
}

export async function seedMaterialLibrary(): Promise<{
  categories: number;
  materials: number;
  total: number;
}> {
  if (!(await hasMaterialLibrarySeedDmlPrivileges())) {
    throw new Error("MATERIAL_LIBRARY_SEED_DML_PRIVILEGES_MISSING");
  }

  let categoriesSeeded = 0;
  let materialsSeeded = 0;

  // ── Categories ──────────────────────────────────────────────────────────────
  for (const cat of DEFAULT_CATEGORIES) {
    await upsertCategory(cat);
    categoriesSeeded++;
  }

  // ── Materials ───────────────────────────────────────────────────────────────
  for (const m of ALL_MATERIALS) {
    await upsertMaterial({
      materialCode:   m.materialCode,
      name:           m.name,
      slug:           m.slug,
      category:       m.category,
      subcategory:    m.subcategory,
      brand:          m.brand,
      materialType:   m.materialType,
      color:          m.color,
      finish:         m.finish,
      texture:        m.texture,
      pattern:        m.pattern,
      description:    m.description,
      priceTier:      m.priceTier,
      thumbnailUrl:   null,
      previewImages:  null,
      technicalData:  null,
      searchKeywords: m.searchKeywords,
      status:         "active",
    });
    materialsSeeded++;
  }

  const total = await countMaterials();

  logger.info({
    domain: "material-library-seed",
    categoriesSeeded,
    materialsSeeded,
    totalInDb: total,
  }, "Material library seed complete");

  return { categories: categoriesSeeded, materials: materialsSeeded, total };
}

const SEED_BASELINE = 500; // minimum expected material count after a full seed

/**
 * seedMaterialLibraryIfEmpty — only runs the full seed when the catalog is
 * empty or below the expected baseline. Avoids 500+ upserts on every boot.
 *
 * The explicit POST /material-library/seed endpoint (admin-only) always runs
 * the full upsert, so new materials added to seedData.ts can be pushed to any
 * existing installation without restarting.
 */
export async function seedMaterialLibraryIfEmpty(): Promise<void> {
  const current = await countMaterials();
  if (current >= SEED_BASELINE) {
    logger.info(
      { domain: "material-library-seed", currentCount: current, baseline: SEED_BASELINE },
      "Material library already seeded — skipping startup seed",
    );
    return;
  }

  if (!(await hasMaterialLibrarySeedDmlPrivileges())) {
    logger.warn(
      { domain: "material-library-seed", currentCount: current, baseline: SEED_BASELINE },
      "Material library seed skipped — runtime role lacks explicit DML grants",
    );
    return;
  }

  logger.info(
    { domain: "material-library-seed", currentCount: current, baseline: SEED_BASELINE },
    "Material library below baseline — seeding with verified DML grants",
  );
  await seedMaterialLibrary();
}

/**
 * Verifies the migration-owned Material Library schema.
 * Runtime database credentials are DML-only and must never create tables or indexes.
 */
export async function ensureMaterialLibraryTables(): Promise<void> {
  const schema = await db.execute(sql`
    SELECT
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'ai_platform'
          AND relation.relname = 'material_categories'
          AND relation.relkind = 'r'
      ) AS categories_table_exists,
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'ai_platform'
          AND relation.relname = 'materials'
          AND relation.relkind = 'r'
      ) AS materials_table_exists,
      COALESCE((
        SELECT has_table_privilege(relation.oid, 'SELECT')
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'ai_platform'
          AND relation.relname = 'material_categories'
          AND relation.relkind = 'r'
      ), FALSE) AS categories_select,
      COALESCE((
        SELECT has_table_privilege(relation.oid, 'SELECT')
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace
          ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'ai_platform'
          AND relation.relname = 'materials'
          AND relation.relkind = 'r'
      ), FALSE) AS materials_select
  `);
  const schemaRow = schema.rows?.[0] as
    | {
        categories_table_exists?: boolean;
        materials_table_exists?: boolean;
        categories_select?: boolean;
        materials_select?: boolean;
      }
    | undefined;
  if (
    schemaRow?.categories_table_exists !== true ||
    schemaRow.materials_table_exists !== true
  ) {
    throw new Error("MATERIAL_LIBRARY_SCHEMA_NOT_MIGRATED");
  }
  if (
    schemaRow.categories_select !== true ||
    schemaRow.materials_select !== true
  ) {
    throw new Error("MATERIAL_LIBRARY_RUNTIME_SELECT_PRIVILEGES_MISSING");
  }
}
