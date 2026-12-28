import type { ObjectContext } from "@restatedev/restate-sdk";
import { expect, it, vi } from "vitest";
import { modelRoutes } from "../../runtime/model.ts";
import type { Json, ZitadelApi, ZitadelApiCall, ZitadelTarget } from "./api.ts";
import { zitadelGrant } from "./grant.ts";
import { zitadelOidcApp } from "./oidc-app.ts";
import { zitadelProject } from "./project.ts";
import { zitadelRole } from "./role.ts";

const store = vi.hoisted(() => ({
  inspect: vi.fn(),
  exists: vi.fn(),
  create: vi.fn(),
}));
vi.mock("../../secrets/store.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  secretStore: store,
}));
const transports = vi.hoisted(() => new WeakMap());
vi.mock("./api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withZitadelApi: async <Result>(
    ctx: ObjectContext,
    target: ZitadelTarget,
    consume: (api: ZitadelApi) => Promise<Result>,
  ) =>
    await ctx.run("consume-op-secret", () =>
      consume(transports.get(ctx)(target)),
    ),
}));

const project = modelRoutes(zitadelProject).object;
const role = modelRoutes(zitadelRole).object;
const grant = modelRoutes(zitadelGrant).object;
const oidc = modelRoutes(zitadelOidcApp).object;
const target = {
  apiUrl: "https://auth.example.net",
  secretRef: "zitadel/machine-key",
};
const owner = "AppExample/production";
const projectSpec = { ...target, name: "Example" };
const roleSpec = { ...target, project: "200", key: "viewer" };
const grantSpec = {
  ...target,
  project: "200",
  user: "300",
  roleKeys: ["viewer"],
};
const oidcSpec = { ...target, project: "200", name: "example-client" };
const createdAt = "2026-12-25T02:00:00.123456Z";
const org = "100";
const projectRow = {
  id: "200",
  name: "Example",
  details: { resourceOwner: org },
};
const roleRow = {
  key: "viewer",
  displayName: "viewer",
  details: { resourceOwner: org, creationDate: createdAt },
};
const grantRow = {
  id: "400",
  userId: "300",
  projectId: "200",
  orgId: org,
  roleKeys: ["viewer"],
  details: { resourceOwner: org },
};

function fakeApi(
  respond: (request: ZitadelApiCall, target: ZitadelTarget) => Json,
) {
  const state = new Map<string, unknown>();
  const journal: unknown[] = [];
  const ctx = {
    key: "example",
    get: async (key: string) => state.get(key) ?? null,
    set: (key: string, value: unknown) =>
      state.set(key, structuredClone(value)),
    clear: (key: string) => state.delete(key),
    date: { now: async () => Date.UTC(2026, 11, 25) },
    run: async (_name: string, effect: () => Promise<unknown>) => {
      const result = await effect();
      journal.push(result);
      return result;
    },
  } as unknown as ObjectContext;
  let defaultOrg = org;
  const calls = vi.fn((request: ZitadelApiCall, connection: ZitadelTarget) => {
    const effectiveOrg = connection.orgId ?? defaultOrg;
    const path = request.path.replace(/^\/management\/v1/, "");
    if (path === "/orgs/me") return { org: { id: effectiveOrg } };
    if (path === "/projects/200" && request.method === "GET") {
      return respond({ ...request, path }, connection);
    }
    return respond({ ...request, path }, connection);
  });
  transports.set(ctx, (connection: ZitadelTarget): ZitadelApi => ({
    call: async (request) => ({
      status: 200,
      body: calls(request, connection),
    }),
  }));
  return {
    ctx,
    state,
    journal,
    calls,
    setDefaultOrg: (value: string) => {
      defaultOrg = value;
    },
  };
}

function request<Spec>(spec: Spec, expectedVersion: number | null = null) {
  return { owner, input: { spec }, expectedVersion };
}

function retirement({ target, version }: { target: string; version: number }) {
  return { owner, target, version };
}

function unexpected(call: ZitadelApiCall): never {
  throw new Error(`Unexpected Zitadel request: ${call.method} ${call.path}`);
}

it("pins the credential-default organization and only binds the project it created", async () => {
  let live = false;
  const api = fakeApi((call, connection) => {
    expect(connection.orgId).toBe(org);
    if (call.path === "/projects/_search")
      return { result: live ? [projectRow] : [] };
    if (call.path === "/projects" && call.method === "POST") {
      live = true;
      return { id: projectRow.id };
    }
    if (call.path === "/projects/200" && call.method === "GET")
      return { project: projectRow };
    return unexpected(call);
  });
  const applied = await project.applyManaged(api.ctx, request(projectSpec));
  expect(applied.result).toEqual({ changed: true, projectId: "200" });
  expect(applied.claim).toMatchObject({
    phase: "reconciled",
    binding: "owned",
  });
  const { version } = applied.claim;
  const conflictingOwner = {
    ...request(projectSpec, version),
    owner: "Other/production",
  };
  await expect(project.applyManaged(api.ctx, conflictingOwner)).rejects.toThrow(
    /claimed/,
  );
  await expect(project.apply(api.ctx, { spec: projectSpec })).rejects.toThrow(
    /claimed/,
  );
  await expect(
    project.destroy(api.ctx, { spec: projectSpec, allowDestroy: true }),
  ).rejects.toThrow(/claimed/);
  api.setDefaultOrg("101");
  await expect(
    project.applyManaged(api.ctx, request(projectSpec, version)),
  ).rejects.toThrow(/target/);
  const sameTarget = {
    ...projectSpec,
    apiUrl: "https://AUTH.EXAMPLE.NET:443/",
    orgId: org,
    secretRef: "rotated/machine-key",
  };
  await expect(
    project.applyManaged(api.ctx, request(sameTarget, version)),
  ).resolves.toMatchObject({
    result: { changed: false, projectId: "200" },
    claim: { target: applied.claim.target, binding: "owned" },
  });
  const current = await project.ownershipStatus(api.ctx);
  if (current === null) throw new Error("expected the project claim to remain");
  const calls = api.calls.mock.calls.length;
  const snapshot = await project.status(api.ctx);
  await expect(
    project.destroyManaged(api.ctx, retirement(current)),
  ).resolves.toEqual({
    outcome: "blocked",
    reason: expect.stringContaining("reviewed allowDestroy"),
  });
  await expect(
    project.forgetManaged(api.ctx, retirement(current)),
  ).resolves.toMatchObject({ outcome: "blocked" });
  expect(api.calls).toHaveBeenCalledTimes(calls);
  expect(await project.ownershipStatus(api.ctx)).toEqual(current);
  expect(await project.status(api.ctx)).toEqual(snapshot);
});

it("does not adopt a changed pre-existing project and preserves standalone destroy consent", async () => {
  let live = { ...projectRow, projectRoleAssertion: false };
  const api = fakeApi((call) => {
    if (call.path === "/projects/_search") return { result: [live] };
    if (call.path === "/projects/200" && call.method === "GET")
      return { project: live };
    if (call.path === "/projects/200" && call.method === "PUT") {
      live = {
        ...live,
        projectRoleAssertion: call.body?.projectRoleAssertion === true,
      };
      return {};
    }
    if (call.path === "/projects/200" && call.method === "DELETE") return {};
    return unexpected(call);
  });
  const spec = { ...projectSpec, orgId: org, roleAssertion: true };
  const direct = fakeApi((call, connection) => api.calls(call, connection));
  await expect(project.destroy(direct.ctx, { spec })).rejects.toThrow(
    /allowDestroy=true/,
  );
  expect(direct.calls).not.toHaveBeenCalled();
  await expect(
    project.destroy(direct.ctx, { spec, allowDestroy: true }),
  ).resolves.toEqual({ destroyed: true });
  const applied = await project.applyManaged(api.ctx, request(spec));
  expect(applied).toMatchObject({
    result: { changed: true, projectId: "200" },
    converged: true,
    claim: { binding: "unknown" },
  });
  const calls = api.calls.mock.calls.length;
  await expect(
    project.destroyManaged(api.ctx, retirement(applied.claim)),
  ).resolves.toMatchObject({ outcome: "blocked" });
  await expect(
    project.forgetManaged(api.ctx, retirement(applied.claim)),
  ).resolves.toMatchObject({ outcome: "blocked" });
  expect(api.calls).toHaveBeenCalledTimes(calls);
});

it("will not accept a role key as evidence of a creation without a creation timestamp", async () => {
  let live = false;
  const api = fakeApi((call) => {
    if (call.path === "/projects/200") return { project: projectRow };
    if (call.path === "/projects/200/roles/_search")
      return { result: live ? [roleRow] : [] };
    if (call.path === "/projects/200/roles" && call.method === "POST") {
      live = true;
      return { details: { resourceOwner: org } };
    }
    return unexpected(call);
  });
  const applied = await role.applyManaged(api.ctx, request(roleSpec));
  expect(applied).toMatchObject({
    result: { changed: true, projectId: "200", roleKey: "viewer" },
    converged: true,
    claim: { binding: "unknown" },
  });
  await expect(
    role.destroyManaged(api.ctx, retirement(applied.claim)),
  ).resolves.toMatchObject({ outcome: "blocked" });
  await expect(
    role.forgetManaged(api.ctx, retirement(applied.claim)),
  ).resolves.toMatchObject({ outcome: "blocked" });
});

it("refuses to change a recreated role after the prior binding check succeeded", async () => {
  let live = false;
  let replacementSearch = 0;
  const api = fakeApi((call) => {
    if (call.path === "/projects/200") return { project: projectRow };
    if (call.path === "/projects/200/roles/_search") {
      if (!live) return { result: [] };
      return {
        result: [
          replacementSearch > 0 && --replacementSearch === 0
            ? {
                ...roleRow,
                details: {
                  resourceOwner: org,
                  creationDate: "2026-12-25T03:00:00Z",
                },
              }
            : roleRow,
        ],
      };
    }
    if (call.path === "/projects/200/roles" && call.method === "POST") {
      live = true;
      return { details: roleRow.details };
    }
    return unexpected(call);
  });
  const applied = await role.applyManaged(api.ctx, request(roleSpec));
  expect(applied.claim.binding).toBe("owned");
  replacementSearch = 2;
  await expect(
    role.applyManaged(
      api.ctx,
      request({ ...roleSpec, displayName: "New label" }, applied.claim.version),
    ),
  ).rejects.toThrow(/role incarnation/);
  const current = await role.ownershipStatus(api.ctx);
  expect(current?.binding).toBe("owned");
  const writes = api.calls.mock.calls.filter(
    ([call]) => call.method === "PUT" || call.method === "DELETE",
  );
  expect(writes).toEqual([]);
});

it("rejects ambiguous or delegated grants before changing role assignments", async () => {
  let matches: Json[] = [grantRow, { ...grantRow, id: "401" }];
  const api = fakeApi((call) => {
    if (call.path === "/users/300") return { user: { id: "300" } };
    if (call.path === "/projects/200") return { project: projectRow };
    if (call.path === "/users/grants/_search") return { result: matches };
    return unexpected(call);
  });
  const spec = { ...grantSpec, roleKeys: ["editor"] };
  await expect(grant.applyManaged(api.ctx, request(spec))).rejects.toThrow(
    /multiple exact matches/,
  );
  const current = await grant.ownershipStatus(api.ctx);
  expect(current).toMatchObject({ phase: "provisional", binding: "unknown" });
  matches = [{ ...grantRow, projectGrantId: "600" }];
  await expect(
    grant.applyManaged(api.ctx, request(spec, current?.version)),
  ).rejects.toThrow(/not a direct grant/);
});

it("does not bind a grant when search returns a different ID from the creation response", async () => {
  let live = false;
  const api = fakeApi((call) => {
    if (call.path === "/users/300") return { user: { id: "300" } };
    if (call.path === "/projects/200") return { project: projectRow };
    if (call.path === "/users/grants/_search")
      return { result: live ? [grantRow] : [] };
    if (call.path === "/users/300/grants" && call.method === "POST") {
      live = true;
      return { userGrantId: "401" };
    }
    return unexpected(call);
  });
  await expect(grant.applyManaged(api.ctx, request(grantSpec))).rejects.toThrow(
    /grant incarnation/,
  );
  const current = await grant.ownershipStatus(api.ctx);
  if (current === null) throw new Error("expected the grant claim to remain");
  expect(current).toMatchObject({ phase: "provisional", binding: "unknown" });
  await expect(
    grant.destroyManaged(api.ctx, retirement(current)),
  ).resolves.toMatchObject({ outcome: "blocked" });
});

it("guards OIDC project and app scope without capturing the newly issued credential", async () => {
  let projectOwner = "101";
  let live: Json | null = null;
  const api = fakeApi((call) => {
    if (call.path === "/projects/200" && call.method === "GET") {
      return {
        project: { ...projectRow, details: { resourceOwner: projectOwner } },
      };
    }
    if (call.path === "/projects/200/apps/_search")
      return { result: live ? [live] : [] };
    if (call.path === "/projects/200/apps/oidc" && call.method === "POST") {
      live = {
        id: "500",
        name: oidcSpec.name,
        details: { resourceOwner: org },
        oidcConfig: { ...call.body, clientId: "500@Example" },
      };
      return { appId: "500", clientSecret: "new-provider-secret" };
    }
    if (call.path === "/projects/200/apps/500" && call.method === "GET")
      return { app: live };
    return unexpected(call);
  });
  await expect(oidc.applyManaged(api.ctx, request(oidcSpec))).rejects.toThrow(
    /project.*organization/,
  );
  const current = await oidc.ownershipStatus(api.ctx);
  projectOwner = org;
  const applied = await oidc.applyManaged(
    api.ctx,
    request(oidcSpec, current?.version),
  );
  expect(applied.result).toEqual({
    changed: true,
    projectId: "200",
    appId: "500",
    clientId: "500@Example",
  });
  expect(applied.claim.binding).toBe("owned");
  expect(
    JSON.stringify([...api.journal, ...api.state.values(), applied]),
  ).not.toContain("new-provider-secret");
  live = Object.assign({}, live, { id: "501" });
  await expect(
    oidc.applyManaged(api.ctx, request(oidcSpec, applied.claim.version)),
  ).rejects.toThrow(/OIDC app incarnation/);
  const count = api.calls.mock.calls.length;
  await expect(
    oidc.destroyManaged(api.ctx, retirement(applied.claim)),
  ).resolves.toMatchObject({ outcome: "blocked" });
  expect(api.calls).toHaveBeenCalledTimes(count);
});

it.each(["success", "lost-response", "failed-write", "occupied"] as const)(
  "handles OIDC publication: %s",
  async (outcome) => {
    const destination = "example/oidc-client-secret";
    const spec = { ...oidcSpec, clientSecretDestination: destination };
    let live: Json | null = null;
    let published = false;
    store.exists.mockReset().mockResolvedValue(outcome === "occupied");
    store.inspect.mockReset().mockImplementation(async () =>
      published
        ? {
            hasValue: true,
            metadata: { issuer: target.apiUrl, appId: "500" },
          }
        : null,
    );
    store.create.mockReset().mockImplementation(async () => {
      published = outcome !== "failed-write";
      if (outcome !== "success") throw new Error("vault write failed");
    });
    const api = fakeApi((call) => {
      if (call.path === "/projects/200") return { project: projectRow };
      if (call.path === "/projects/200/apps/_search")
        return { result: live ? [live] : [] };
      if (call.path === "/projects/200/apps/oidc" && call.method === "POST") {
        live = {
          id: "500",
          name: spec.name,
          details: { resourceOwner: org },
          oidcConfig: { ...call.body, clientId: "500@Example" },
        };
        return { appId: "500", clientSecret: "new-provider-secret" };
      }
      if (call.path === "/projects/200/apps/500") return { app: live };
      return unexpected(call);
    });
    const first = oidc.applyManaged(api.ctx, request(spec));
    if (outcome === "occupied") {
      await expect(first).rejects.toThrow(/destination is occupied/);
      expect(store.create).not.toHaveBeenCalled();
      expect(
        api.calls.mock.calls.filter(
          ([call]) => call.method === "POST" && call.path.endsWith("/oidc"),
        ),
      ).toHaveLength(0);
      return;
    }
    if (outcome === "success") {
      await expect(first).resolves.toMatchObject({
        converged: true,
        result: { changed: true },
      });
    } else {
      await expect(first).rejects.toThrow(/vault write failed/);
    }
    const claim = await oidc.ownershipStatus(api.ctx);
    const retry = oidc.applyManaged(api.ctx, request(spec, claim?.version));
    if (outcome === "failed-write") {
      await expect(retry).rejects.toThrow(/recover the credential explicitly/);
    } else {
      await expect(retry).resolves.toMatchObject({
        converged: true,
        result: { changed: false },
      });
    }
    expect(store.create).toHaveBeenCalledExactlyOnceWith(
      destination,
      "new-provider-secret",
      { issuer: target.apiUrl, appId: "500" },
    );
    expect(
      JSON.stringify([...api.journal, ...api.state.values()]),
    ).not.toContain("new-provider-secret");
  },
);
