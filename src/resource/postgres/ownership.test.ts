import type { ObjectContext } from "@restatedev/restate-sdk";
import { describe, it, vi } from "vitest";
import { modelRoutes } from "../../runtime/model.ts";
import type * as secrets from "../../secrets/store.ts";
import { postgresDatabase } from "./database.ts";
import { postgresRole } from "./role.ts";

const fingerprint = `SHA256:${"a".repeat(43)}`;
const password = "test-role-password";
vi.mock("../ssh/profiles.ts", () => ({
  sshProfileRegistry: {
    defaultName: () => "primary",
    resolve: (name: string) => ({
      hostKeyFingerprint: fingerprint,
      user: name === "another-user" ? "other" : "postgres-host",
      sudo: false,
    }),
  },
}));
vi.mock("../../secrets/store.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof secrets>()),
  withSecret: async (
    _ctx: unknown,
    _ref: string,
    use: (secret: string) => Promise<string>,
  ) => await use(password),
}));

interface PsqlRequest {
  command: string[];
  localPrefix: { text: string };
  expectedHostKeyFingerprint: string;
}

function fakeContext(...responses: string[]) {
  const state = new Map<string, unknown>();
  const calls: PsqlRequest[] = [];
  const ctx = {
    key: "logical-key",
    date: { now: async () => 0 },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async (key: string) => state.get(key) ?? null,
    set: (key: string, value: unknown) => state.set(key, value),
    clear: (key: string) => state.delete(key),
    objectClient: () => ({
      pipeExec: async (request: PsqlRequest) => {
        const stdout = responses[calls.push(request) - 1];
        if (stdout === undefined) throw new Error("Unexpected PostgreSQL call");
        return { stdout };
      },
    }),
  } as unknown as ObjectContext;
  return { ctx, state, calls };
}

const cluster = "7450000000000000000";
const catalog = (row: unknown, systemIdentifier: string | null = cluster) =>
  JSON.stringify({ row, systemIdentifier });
const owner = "app/workflow";
const dbSpec = { database: "appdb", ownerRole: "appuser" };
const dbRow = { ...dbSpec, encoding: "UTF8", oid: "20083" };
const roleSpec = { roleName: "appuser" };
const roleRow = {
  ...roleSpec,
  oid: "20101",
  login: true,
  superuser: false,
  createdb: false,
  createrole: false,
  inherit: false,
  replication: false,
  bypassRls: false,
  connectionLimit: -1,
};

const db = modelRoutes(postgresDatabase).object;
const role = modelRoutes(postgresRole).object;

function retirement({ target, version }: { target: string; version: number }) {
  return { owner, target, version };
}

describe("PostgresDatabase ownership", () => {
  it("preserves standalone reassignment and requires explicit direct drop consent", async ({
    expect,
  }) => {
    const { ctx, calls } = fakeContext(
      "true",
      catalog({ ...dbRow, ownerRole: "old_owner" }),
      "",
      "",
      catalog(dbRow),
      catalog(dbRow),
      "",
    );
    await expect(db.apply(ctx, { spec: dbSpec })).resolves.toEqual({
      changed: true,
      ...dbSpec,
      encoding: "UTF8",
    });
    expect(calls[2].localPrefix.text).toContain(
      'REASSIGN OWNED BY "old_owner" TO "appuser";',
    );
    expect(calls[2].command).toEqual(expect.arrayContaining(["-d", "appdb"]));
    expect(calls[3].localPrefix.text).toContain(
      'ALTER DATABASE "appdb" OWNER TO "appuser";',
    );
    expect(calls[3].expectedHostKeyFingerprint).toBe(fingerprint);
    await expect(db.destroy(ctx, { spec: dbSpec })).rejects.toThrow(
      "requires allowDestroy=true",
    );
    expect(calls).toHaveLength(6);
    await expect(
      db.destroy(ctx, { spec: dbSpec, allowDestroy: true }),
    ).resolves.toEqual({ destroyed: true });
    expect(calls[6].localPrefix.text).toBe(
      'DROP DATABASE IF EXISTS "appdb";\n',
    );
  });

  it("claims a created database without treating its post-create OID as ownership proof", async ({
    expect,
  }) => {
    const { ctx, calls } = fakeContext(
      "true",
      catalog(null),
      "",
      catalog(dbRow),
      catalog(dbRow),
    );
    const result = await db.applyManaged(ctx, {
      owner,
      expectedVersion: null,
      input: { spec: dbSpec },
    });
    expect(result).toMatchObject({
      result: { changed: true },
      converged: true,
      claim: { binding: "unknown" },
    });
    expect(calls[2].localPrefix.text).toContain('CREATE DATABASE "appdb"');
    const snapshot = await db.status(ctx);
    expect(snapshot?.observation?.observed).toMatchObject({
      identity: { oid: dbRow.oid, systemIdentifier: cluster },
    });

    await expect(
      db.applyManaged(ctx, {
        owner: "competing/workflow",
        expectedVersion: result.claim.version,
        input: { spec: dbSpec },
      }),
    ).rejects.toThrow(`claimed by ${owner}`);
    await expect(
      db.applyManaged(ctx, {
        owner,
        expectedVersion: result.claim.version,
        input: { spec: { ...dbSpec, ssh: "another-user" } },
      }),
    ).rejects.toThrow("does not match its recorded target");
    await expect(
      db.destroy(ctx, { spec: dbSpec, allowDestroy: true }),
    ).rejects.toThrow(`claimed by ${owner}`);
    await expect(
      db.destroyManaged(ctx, retirement(result.claim)),
    ).resolves.toMatchObject({ outcome: "blocked", reason: /verify/ });
    await expect(
      db.forgetManaged(ctx, retirement(result.claim)),
    ).resolves.toMatchObject({ outcome: "blocked" });
    expect(calls).toHaveLength(5);
    expect(await db.ownershipStatus(ctx)).toEqual(result.claim);
    expect(await db.status(ctx)).toEqual(snapshot);
  });

  it("retains a provisional claim when the database catalog probe is inconclusive", async ({
    expect,
  }) => {
    const { ctx, calls } = fakeContext("true", "");
    await expect(
      db.applyManaged(ctx, {
        owner,
        expectedVersion: null,
        input: { spec: dbSpec },
      }),
    ).rejects.toThrow("Cannot verify PostgreSQL catalog response");
    expect(calls).toHaveLength(2);
    expect(await db.ownershipStatus(ctx)).toMatchObject({
      owner,
      binding: "unknown",
      phase: "provisional",
    });
  });

  it("never drops the bootstrap database", async ({ expect }) => {
    const { ctx, calls } = fakeContext();
    await expect(
      db.destroy(ctx, {
        spec: { database: "postgres", ownerRole: "postgres" },
        allowDestroy: true,
      }),
    ).rejects.toThrow("bootstrap postgres database cannot be destroyed");
    expect(calls).toEqual([]);
  });
});

describe("PostgresRole ownership", () => {
  it("preserves standalone role convergence and direct destroy consent", async ({
    expect,
  }) => {
    const { ctx, calls } = fakeContext(
      catalog(roleRow),
      catalog(roleRow),
      catalog(roleRow),
      "",
    );
    await expect(role.apply(ctx, { spec: roleSpec })).resolves.toEqual({
      changed: false,
      ...roleSpec,
    });
    await expect(
      role.destroy(ctx, { spec: roleSpec, allowDestroy: false }),
    ).rejects.toThrow("requires allowDestroy=true");
    expect(calls).toHaveLength(3);
    await expect(
      role.destroy(ctx, { spec: roleSpec, allowDestroy: true }),
    ).resolves.toEqual({ destroyed: true });
    expect(calls[3].localPrefix.text).toBe('DROP ROLE IF EXISTS "appuser";\n');
  });

  it("binds only safe creation proof and blocks cleanup without reviewed consent", async ({
    expect,
  }) => {
    const { ctx, calls, state } = fakeContext(
      catalog(null),
      catalog(roleRow),
      catalog(roleRow),
      catalog(roleRow),
    );
    const { claim } = await role.applyManaged(ctx, {
      owner,
      expectedVersion: null,
      input: { spec: { ...roleSpec, secretRef: "app.role-password" } },
    });
    expect(claim).toMatchObject({ binding: "owned", phase: "reconciled" });
    expect(calls[1].localPrefix.text).toMatch(
      /^BEGIN;\nCREATE ROLE "appuser" .*PASSWORD 'SCRAM-SHA-256\$.*;\nSELECT[\s\S]+\nCOMMIT;/,
    );
    expect(state.get("resource/ownership")).toMatchObject({
      claim: {
        binding: {
          destroySpec: {
            ...roleSpec,
            ssh: "primary",
            containerName: "postgres",
            identity: { oid: roleRow.oid, systemIdentifier: cluster },
          },
        },
      },
    });
    expect(JSON.stringify(state.get("resource/ownership"))).not.toMatch(
      /app\.role-password|SCRAM-SHA-256|test-role-password/,
    );

    const snapshot = await role.status(ctx);
    await expect(
      role.applyManaged(ctx, {
        owner: "competing/workflow",
        expectedVersion: claim.version,
        input: { spec: roleSpec },
      }),
    ).rejects.toThrow(`claimed by ${owner}`);
    await expect(
      role.destroy(ctx, { spec: roleSpec, allowDestroy: true }),
    ).rejects.toThrow(`claimed by ${owner}`);
    await expect(role.destroyManaged(ctx, retirement(claim))).resolves.toEqual({
      outcome: "blocked",
      reason: expect.stringContaining("reviewed allowDestroy migration"),
    });
    await expect(
      role.forgetManaged(ctx, retirement(claim)),
    ).resolves.toMatchObject({ outcome: "blocked" });
    expect(calls).toHaveLength(4);
    expect(await role.ownershipStatus(ctx)).toEqual(claim);
    expect(await role.status(ctx)).toEqual(snapshot);
  });

  it.for([
    catalog({ ...roleRow, oid: "20201" }),
    catalog(roleRow, "7450000000000000001"),
    catalog(roleRow, null),
  ])(
    "rejects a changed or unverifiable bound identity: %s",
    async (observed, { expect }) => {
      const { ctx, calls } = fakeContext(
        catalog(null),
        catalog(roleRow),
        catalog(roleRow),
        catalog(roleRow),
        observed,
      );
      const { claim } = await role.applyManaged(ctx, {
        owner,
        expectedVersion: null,
        input: { spec: roleSpec },
      });
      await expect(
        role.applyManaged(ctx, {
          owner,
          expectedVersion: claim.version,
          input: { spec: { ...roleSpec, login: false } },
        }),
      ).rejects.toThrow("Cannot verify the bound PostgreSQL role appuser");
      expect(calls).toHaveLength(5);
      expect(await role.ownershipStatus(ctx)).toEqual(claim);
    },
  );

  it("does not adopt a pre-existing role even when its catalog identity is known", async ({
    expect,
  }) => {
    const { ctx, calls } = fakeContext(
      catalog(roleRow),
      catalog(roleRow),
      catalog(roleRow),
    );
    const { claim } = await role.applyManaged(ctx, {
      owner,
      expectedVersion: null,
      input: { spec: roleSpec },
    });
    expect(claim.binding).toBe("unknown");
    await expect(
      role.destroyManaged(ctx, retirement(claim)),
    ).resolves.toMatchObject({ outcome: "blocked" });
    expect(calls).toHaveLength(3);
  });

  it("does not bind a replacement observed after role creation commits", async ({
    expect,
  }) => {
    const replacement = catalog({ ...roleRow, oid: "20202" });
    const { ctx } = fakeContext(
      catalog(null),
      catalog(roleRow),
      replacement,
      replacement,
    );
    const { claim, converged } = await role.applyManaged(ctx, {
      owner,
      expectedVersion: null,
      input: { spec: roleSpec },
    });
    expect(converged).toBe(true);
    expect(claim).toMatchObject({ binding: "unknown", phase: "provisional" });
  });

  it("never drops the bootstrap role", async ({ expect }) => {
    const { ctx, calls } = fakeContext();
    await expect(
      role.destroy(ctx, { spec: { roleName: "postgres" }, allowDestroy: true }),
    ).rejects.toThrow("bootstrap postgres role cannot be destroyed");
    expect(calls).toEqual([]);
  });
});
