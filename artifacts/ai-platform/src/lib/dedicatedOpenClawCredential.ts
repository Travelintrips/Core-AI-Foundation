import type { InternalUser } from "@/hooks/use-internal-auth";

export type DedicatedOpenClawCredentialName = "cst-owner-reviewer" | "cst-openclaw-model";

export function isDedicatedOpenClawCredential(name: string): name is DedicatedOpenClawCredentialName {
  return name === "cst-owner-reviewer" || name === "cst-openclaw-model";
}

export function canIssueDedicatedOpenClawCredential(
  origin: string,
  user: Pick<InternalUser, "role" | "accountType" | "status" | "mustChangePassword"> | null,
  authLoading: boolean,
): boolean {
  return !authLoading && origin === "https://dev.cstlogistic.co.id" &&
    user?.role === "owner" && user.accountType === "internal" &&
    user.status === "active" && user.mustChangePassword === false;
}

export function dedicatedOpenClawCredentialScopes(name: DedicatedOpenClawCredentialName): string[] {
  if (name === "cst-owner-reviewer") return ["agent:presence", "agent:work"];
  if (name === "cst-openclaw-model") return ["model:chat"];
  throw new Error("Invalid dedicated credential identity");
}
