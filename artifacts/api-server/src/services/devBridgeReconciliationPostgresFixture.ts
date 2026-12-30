import type { PoolConfig } from "@workspace/db/pg";

export const DISPOSABLE_BRIDGE_DATABASE_PREFIX = "bridge_reconciliation_test_";

type DisposableLoopbackClient = {
  connection?: { stream?: { remoteAddress?: string } };
  query: (text: string) => Promise<{ rows: Array<Record<string, unknown>> }>;
};
export type DisposableLoopbackPoolConfig = Pick<
  PoolConfig,
  "host" | "port" | "database" | "user" | "password" | "ssl" | "max"
> & {
  verify: (
    client: DisposableLoopbackClient,
    done: (error?: Error) => void,
  ) => void | Promise<void>;
};

function normalizedHost(host: string): string {
  return host.replace(/^\[|\]$/g, "").toLowerCase();
}

export function isLiteralLoopbackAddress(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const host = normalizedHost(value.trim());
  return (
    host === "127.0.0.1" ||
    host === "127.0.0.1/32" ||
    host === "::1" ||
    host === "::1/128" ||
    host === "::ffff:127.0.0.1" ||
    host === "::ffff:127.0.0.1/128"
  );
}

/**
 * Parse only a URL for a local PostgreSQL admin/fixture connection. All query
 * parameters are rejected (including duplicate and libpq-only parameters);
 * Pool receives scalar fields and never receives the original connectionString.
 */
export function parseDisposableLoopbackPoolConfig(
  value: string,
  expectedDatabase: string,
  max = 4,
): DisposableLoopbackPoolConfig {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("DEV_BRIDGE_TEST_DATABASE_URL_INVALID");
  }

  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    !isLiteralLoopbackAddress(parsed.hostname) ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username === "" ||
    decodeURIComponent(parsed.username) !== "postgres" ||
    decodeURIComponent(parsed.pathname.replace(/^\//, "")) !==
      expectedDatabase ||
    !Number.isInteger(max) ||
    max < 1 ||
    max > 8
  ) {
    throw new Error("DEV_BRIDGE_TEST_DATABASE_URL_NOT_DISPOSABLE_LOOPBACK");
  }

  const port = parsed.port === "" ? 5432 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("DEV_BRIDGE_TEST_DATABASE_PORT_INVALID");
  }

  return {
    host: normalizedHost(parsed.hostname),
    port,
    database: expectedDatabase,
    user: decodeURIComponent(parsed.username),
    ...(parsed.password === ""
      ? {}
      : { password: decodeURIComponent(parsed.password) }),
    ssl: false,
    max,
    verify: async (
      client: DisposableLoopbackClient,
      done: (error?: Error) => void,
    ) => {
      try {
        await assertDisposableLoopbackClient(client, expectedDatabase);
        done();
      } catch (error) {
        done(
          error instanceof Error
            ? error
            : new Error("DEV_BRIDGE_TEST_CONNECTION_VERIFY_FAILED"),
        );
      }
    },
  };
}

export async function assertDisposableLoopbackClient(
  client: {
    connection?: { stream?: { remoteAddress?: string } };
    query: (text: string) => Promise<{ rows: Array<Record<string, unknown>> }>;
  },
  expectedDatabase: string,
): Promise<void> {
  const peer = client.connection?.stream?.remoteAddress;
  if (!isLiteralLoopbackAddress(peer)) {
    throw new Error("DEV_BRIDGE_TEST_SOCKET_PEER_NOT_LOOPBACK");
  }

  const identity = await client.query(
    "SELECT current_database() AS database_name, current_user AS current_user, " +
      "inet_server_addr()::text AS server_address, inet_server_port() AS server_port, " +
      "current_setting('server_version_num')::integer AS server_version_num",
  );
  const row = identity.rows[0];
  if (
    row?.["database_name"] !== expectedDatabase ||
    row?.["current_user"] !== "postgres" ||
    typeof row?.["server_address"] !== "string" ||
    !Number.isInteger(row?.["server_port"]) ||
    Number(row?.["server_port"]) < 1 ||
    !Number.isInteger(row?.["server_version_num"]) ||
    Number(row?.["server_version_num"]) < 170000 ||
    Number(row?.["server_version_num"]) >= 180000
  ) {
    throw new Error("DEV_BRIDGE_TEST_SERVER_IDENTITY_NOT_VERIFIED");
  }
}
