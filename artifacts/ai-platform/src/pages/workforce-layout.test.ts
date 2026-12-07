import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Source-level ownership regression: no component effects, API calls or DB access.
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const page = readFileSync(new URL("./workforce.tsx", import.meta.url), "utf8");

describe("workforce layout ownership", () => {
  it("keeps the workforce route inside the shared admin layout", () => {
    expect(app).toMatch(/<Layout>\s*<Switch>[\s\S]*?<Route path="\/workforce" component=\{Workforce\} \/>[\s\S]*?<\/Switch>\s*<\/Layout>/);
  });

  it("does not nest another application shell in the workforce page", () => {
    expect(page).not.toMatch(/from ["']@\/components\/layout["']/);
    expect(page).not.toMatch(/<Layout(?:\s|>)/);
    expect(page).toContain('<div className="flex h-full">');
    expect(page).toContain("<DetailPanel");
  });
});
