import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Uji10DevNav } from "../uji10-dev-nav";

const host = "dev.cstlogistic.co.id";
const owner = { role: "owner", accountType: "internal", status: "active", mustChangePassword: false } as const;

describe("UJI-10 DEV sidebar navigation", () => {
  it("renders a touch-friendly, same-origin link for the active DEV owner", () => {
    const markup = renderToStaticMarkup(<Uji10DevNav hostname={host} user={owner} />);
    expect(markup).toContain('href="/uji10-qa"');
    expect(markup).toContain('data-testid="nav-uji10-dev"');
    expect(markup).toContain("UJI-10 DEV");
    expect(markup).toContain("min-h-11");
  });

  it.each(["cstlogistic.co.id", "aicore.cstlogistic.co.id", "localhost", "dev.cstlogistic.co.id.evil.test"])(
    "hides the link on non-DEV host %s",
    (hostname) => {
      expect(renderToStaticMarkup(<Uji10DevNav hostname={hostname} user={owner} />)).toBe("");
    },
  );

  it("hides the link without a session", () => {
    expect(renderToStaticMarkup(<Uji10DevNav hostname={host} user={null} />)).toBe("");
  });

  it.each([
    { ...owner, role: "admin" as const },
    { ...owner, role: "manager" as const },
    { ...owner, role: "internal_staff" as const },
    { ...owner, accountType: "external" },
    { ...owner, status: "inactive" },
    { ...owner, mustChangePassword: true },
  ])("hides the link for an ineligible session %#", (user) => {
    expect(renderToStaticMarkup(<Uji10DevNav hostname={host} user={user} />)).toBe("");
  });
});
