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

export async function seedMaterialLibrary(): Promise<{
  categories: number;
  materials: number;
  total: number;
}> {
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
  logger.info(
    { domain: "material-library-seed", currentCount: current, baseline: SEED_BASELINE },
    "Material library below baseline — seeding now",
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
      to_regclass('ai_platform.material_categories') AS categories_table,
      to_regclass('ai_platform.materials') AS materials_table
  `);
  const schemaRow = schema.rows?.[0] as
    | { categories_table?: string | null; materials_table?: string | null }
    | undefined;
  if (!schemaRow?.categories_table || !schemaRow.materials_table) {
    throw new Error("MATERIAL_LIBRARY_SCHEMA_NOT_MIGRATED");
  }
}
