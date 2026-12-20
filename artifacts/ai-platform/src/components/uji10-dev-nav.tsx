import * as React from "react";
import { ClipboardCheck } from "lucide-react";
import type { InternalUser } from "@/hooks/use-internal-auth";

type NavUser = Pick<InternalUser, "role" | "accountType" | "status" | "mustChangePassword">;

export function Uji10DevNav({ hostname, user }: { hostname: string; user: NavUser | null }) {
  // This is navigation only; the destination and its APIs enforce authorization independently.
  if (hostname !== "dev.cstlogistic.co.id" || !user ||
      user.role !== "owner" || user.accountType !== "internal" ||
      user.status !== "active" || user.mustChangePassword !== false) {
    return null;
  }

  return (
    <div className="px-2 mb-2">
      <a
        href="/uji10-qa"
        className="flex min-h-11 items-center gap-2.5 rounded-md px-2.5 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-400"
        style={{ background: "rgba(124,110,250,0.12)", color: "#B7ACFF", border: "1px solid rgba(124,110,250,0.30)" }}
        data-testid="nav-uji10-dev"
      >
        <ClipboardCheck className="size-4 flex-shrink-0" aria-hidden="true" />
        <span>UJI-10 DEV</span>
      </a>
    </div>
  );
}
