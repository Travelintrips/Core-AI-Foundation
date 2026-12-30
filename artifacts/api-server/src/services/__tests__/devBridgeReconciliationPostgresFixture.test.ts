import { describe, expect, it } from "vitest";
import {
  assertDisposableLoopbackClient,
  isLiteralLoopbackAddress,
  parseDisposableLoopbackPoolConfig,
} from "../devBridgeReconciliationPostgresFixture.js";

describe("disposable PostgreSQL fixture endpoint fence", () => {
  it("builds Pool scalar config from a literal IPv4 loopback URL", () => {
    const config = parseDisposableLoopbackPoolConfig(
      "postgres://postgres:local-test@127.0.0.1:55521/postgres",
      "postgres",
      2,
    );
    expect(config).toMatchObject({
      host: "127.0.0.1",
      port: 55521,
      database: "postgres",
      user: "postgres",
      password: "local-test",
      ssl: false,
      max: 2,
    });
    expect("connectionString" in config).toBe(false);
  });

  it("accepts IPv6 loopback but rejects localhost name resolution", () => {
    expect(
      parseDisposableLoopbackPoolConfig(
        "postgres://postgres@[::1]:55521/postgres",
        "postgres",
      ).host,
    ).toBe("::1");
    expect(() =>
      parseDisposableLoopbackPoolConfig(
        "postgres://postgres@localhost:55521/postgres",
        "postgres",
      ),
    ).toThrow("DEV_BRIDGE_TEST_DATABASE_URL_NOT_DISPOSABLE_LOOPBACK");
  });

  it.each([
    "host=10.0.0.5",
    "hostaddr=10.0.0.5",
    "port=5432",
    "options=-csearch_path=public",
    "service=prod",
    "servicefile=/tmp/pg_service.conf",
    "passfile=/tmp/pgpass",
    "target_session_attrs=read-write",
    "load_balance_hosts=1",
    "sslmode=require",
    "sslrootcert=/tmp/root.crt",
    "sslcert=/tmp/client.crt",
    "sslkey=/tmp/client.key",
    "replication=database",
    "unknown=value",
    "host=127.0.0.1&host=10.0.0.5",
  ])("rejects connection URL query override %s", (query) => {
    expect(() =>
      parseDisposableLoopbackPoolConfig(
        "postgres://postgres@127.0.0.1:55521/postgres?" + query,
        "postgres",
      ),
    ).toThrow("DEV_BRIDGE_TEST_DATABASE_URL_NOT_DISPOSABLE_LOOPBACK");
  });

  it.each([
    "10.0.0.5",
    "172.16.0.8",
    "192.168.1.10",
    "169.254.10.2",
    "localhost",
    "db.internal.example",
  ])("rejects non-loopback host %s", (host) => {
    expect(() =>
      parseDisposableLoopbackPoolConfig(
        "postgres://postgres@" + host + ":55521/postgres",
        "postgres",
      ),
    ).toThrow("DEV_BRIDGE_TEST_DATABASE_URL_NOT_DISPOSABLE_LOOPBACK");
  });

  it("recognizes only literal loopback socket addresses", () => {
    expect(isLiteralLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLiteralLoopbackAddress("127.0.0.1/32")).toBe(true);
    expect(isLiteralLoopbackAddress("::1/128")).toBe(true);
    expect(isLiteralLoopbackAddress("::1")).toBe(true);
    expect(isLiteralLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLiteralLoopbackAddress("10.0.0.5")).toBe(false);
    expect(isLiteralLoopbackAddress("192.168.1.2")).toBe(false);
  });

  it("verifies both the actual socket peer and PostgreSQL server address", async () => {
    const query = async () => ({
      rows: [
        {
          database_name:
            "bridge_reconciliation_test_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          current_user: "postgres",
          server_address: "127.0.0.1",
        },
      ],
    });
    await expect(
      assertDisposableLoopbackClient(
        {
          connection: { stream: { remoteAddress: "127.0.0.1" } },
          query,
        },
        "bridge_reconciliation_test_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    ).resolves.toBeUndefined();

    await expect(
      assertDisposableLoopbackClient(
        {
          connection: { stream: { remoteAddress: "10.0.0.5" } },
          query,
        },
        "bridge_reconciliation_test_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    ).rejects.toThrow("DEV_BRIDGE_TEST_SOCKET_PEER_NOT_LOOPBACK");

    await expect(
      assertDisposableLoopbackClient(
        {
          connection: { stream: { remoteAddress: "127.0.0.1" } },
          query: async () => ({
            rows: [
              {
                database_name:
                  "bridge_reconciliation_test_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                current_user: "postgres",
                server_address: "192.168.1.4",
              },
            ],
          }),
        },
        "bridge_reconciliation_test_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    ).rejects.toThrow(
      "DEV_BRIDGE_TEST_SERVER_IDENTITY_NOT_DISPOSABLE_LOOPBACK",
    );
  });
});
