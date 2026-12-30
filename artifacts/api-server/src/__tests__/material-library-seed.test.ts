/**
 * Seed data integrity tests — Task 1 verification.
 *
 * Asserts:
 *   - total seed records >= 500
 *   - all materialCode values are unique
 *   - category count is exactly 13
 *
 * These run in the existing vitest node environment without a live DB.
 */

import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { ALL_MATERIALS } from "../domains/material-library/seedData.js";

describe("Seed data integrity", () => {
  it("contains at least 500 material records", () => {
    expect(ALL_MATERIALS.length).toBeGreaterThanOrEqual(500);
  });

  it("all materialCode values are unique", () => {
    const codes = ALL_MATERIALS.map((m) => m.materialCode);
    const unique = new Set(codes);
    expect(unique.size).toBe(codes.length);
  });

  it("covers exactly 13 distinct categories", () => {
    const categories = new Set(ALL_MATERIALS.map((m) => m.category));
    expect(categories.size).toBe(13);
  });

  it("materialCode format is MAT-XXX-NNN for all records", () => {
    const pattern = /^MAT-[A-Z]{2,4}-\d{3}$/;
    const invalid = ALL_MATERIALS.filter((m) => !pattern.test(m.materialCode));
    expect(invalid).toHaveLength(0);
  });

  it("every record has a non-empty name, slug, and category", () => {
    const bad = ALL_MATERIALS.filter(
      (m) => !m.name.trim() || !m.slug.trim() || !m.category.trim(),
    );
    expect(bad).toHaveLength(0);
  });

  it("priceTier is one of the four allowed values for every record", () => {
    const allowed = new Set(["Budget", "Standard", "Premium", "Luxury"]);
    const bad = ALL_MATERIALS.filter((m) => !allowed.has(m.priceTier));
    expect(bad).toHaveLength(0);
  });

  it("verifies migration-owned tables without running runtime DDL", () => {
    const source = readFileSync(
      new URL("../domains/material-library/seed.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("pg_catalog.pg_class");
    expect(source).toContain("MATERIAL_LIBRARY_SCHEMA_NOT_MIGRATED");
    expect(source).toContain("MATERIAL_LIBRARY_RUNTIME_SELECT_PRIVILEGES_MISSING");
    expect(source).toContain("has_table_privilege(relation.oid, 'SELECT')");
    expect(source).not.toContain("CREATE TABLE IF NOT EXISTS ai_platform.material_categories");
    expect(source).not.toContain("CREATE TABLE IF NOT EXISTS ai_platform.materials");
    expect(source).not.toContain("CREATE INDEX IF NOT EXISTS idx_materials_category");
  });

  it("does not seed below-baseline catalogs without explicit insert/update grants", () => {
    const source = readFileSync(
      new URL("../domains/material-library/seed.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("has_table_privilege(current_user, 'ai_platform.material_categories', 'INSERT')");
    expect(source).toContain("has_table_privilege(current_user, 'ai_platform.material_categories', 'UPDATE')");
    expect(source).toContain("has_table_privilege(current_user, 'ai_platform.materials', 'INSERT')");
    expect(source).toContain("has_table_privilege(current_user, 'ai_platform.materials', 'UPDATE')");
    expect(source).toContain("Material library seed skipped — runtime role lacks explicit DML grants");
    expect(source).toContain("MATERIAL_LIBRARY_SEED_DML_PRIVILEGES_MISSING");
    expect(source).toContain("if (!(await hasMaterialLibrarySeedDmlPrivileges()))");
  });
});
