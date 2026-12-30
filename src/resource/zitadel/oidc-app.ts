import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import { SecretRefSchema, secretStore } from "../../secrets/store.ts";
import {
  ZitadelApiError,
  ZitadelTargetSchema,
  findAppByName,
  findProjectByName,
  friendlyState,
  getApp,
  looksLikeId,
  mgmt,
  resolveProjectId,
  withZitadelApi,
  type Json,
} from "./api.ts";
import { ZitadelDestroyArgsSchema } from "./project.ts";
import {
  managedProjectId,
  providerId,
  requireId,
  requireIncarnation,
  requireOrg,
  resolveZitadelScope,
  unreviewedZitadelCleanup,
  verifiedBinding,
  withZitadelApply,
  zitadelTarget,
} from "./managed.ts";

export const ZitadelOidcAppSpecSchema = ZitadelTargetSchema.extend({
  /** Exact project name or numeric project ID. */
  project: z.string().min(1),
  /** Exact application name within the project. */
  name: z.string().min(1),
  appType: z.enum(["web", "spa", "native"]).default("web"),
  authMethod: z.enum(["basic", "post", "none", "jwt"]).default("basic"),
  /** Optional destination for a newly issued confidential client secret. */
  clientSecretDestination: SecretRefSchema.optional(),
  redirectUris: z.array(z.string()).default([]),
  postLogoutUris: z.array(z.string()).default([]),
  grantTypes: z
    .array(
      z.enum([
        "authorization_code",
        "implicit",
        "refresh_token",
        "device_code",
      ]),
    )
    .default(["authorization_code", "refresh_token"]),
  responseTypes: z
    .array(z.enum(["code", "id_token", "id_token_token"]))
    .default(["code"]),
  accessTokenType: z.enum(["bearer", "jwt"]).default("bearer"),
  idTokenRoleAssertion: z.boolean().default(false),
  idTokenUserinfoAssertion: z.boolean().default(false),
  devMode: z.boolean().default(false),
}).refine(
  (spec) =>
    spec.clientSecretDestination === undefined ||
    spec.authMethod === "basic" ||
    spec.authMethod === "post",
  {
    path: ["clientSecretDestination"],
    message: "Publishing requires Basic or Post client authentication",
  },
);

export type ZitadelOidcAppSpec = z.input<typeof ZitadelOidcAppSpecSchema>;
type ResolvedOidcAppSpec = z.output<typeof ZitadelOidcAppSpecSchema>;

export interface ZitadelOidcAppRefreshResult {
  converged: boolean;
  observed: {
    exists: boolean;
    project: string;
    projectId: string | null;
    appId: string | null;
    name: string;
    clientId: string | null;
    state: string | null;
    appType?: string;
    authMethod?: string;
    accessTokenType?: string;
    redirectUris?: string[];
    postLogoutUris?: string[];
    grantTypes?: string[];
    responseTypes?: string[];
    devMode?: boolean;
    idTokenRoleAssertion?: boolean;
    idTokenUserinfoAssertion?: boolean;
    credentialPublished?: boolean;
  };
}

/** Deliberately excludes clientSecret and every other credential. */
export interface ZitadelOidcAppApplyResult {
  changed: boolean;
  clientId: string;
  appId?: string;
  projectId?: string;
}

export interface ZitadelOidcAppResource {
  key: string;
  spec: ZitadelOidcAppSpec;
}

const APP_TYPE: Record<ResolvedOidcAppSpec["appType"], string> = {
  web: "OIDC_APP_TYPE_WEB",
  spa: "OIDC_APP_TYPE_USER_AGENT",
  native: "OIDC_APP_TYPE_NATIVE",
};
const AUTH_METHOD: Record<ResolvedOidcAppSpec["authMethod"], string> = {
  basic: "OIDC_AUTH_METHOD_TYPE_BASIC",
  post: "OIDC_AUTH_METHOD_TYPE_POST",
  none: "OIDC_AUTH_METHOD_TYPE_NONE",
  jwt: "OIDC_AUTH_METHOD_TYPE_PRIVATE_KEY_JWT",
};
const GRANT_TYPE: Record<ResolvedOidcAppSpec["grantTypes"][number], string> = {
  authorization_code: "OIDC_GRANT_TYPE_AUTHORIZATION_CODE",
  implicit: "OIDC_GRANT_TYPE_IMPLICIT",
  refresh_token: "OIDC_GRANT_TYPE_REFRESH_TOKEN",
  device_code: "OIDC_GRANT_TYPE_DEVICE_CODE",
};
const RESPONSE_TYPE: Record<
  ResolvedOidcAppSpec["responseTypes"][number],
  string
> = {
  code: "OIDC_RESPONSE_TYPE_CODE",
  id_token: "OIDC_RESPONSE_TYPE_ID_TOKEN",
  id_token_token: "OIDC_RESPONSE_TYPE_ID_TOKEN_TOKEN",
};
const ACCESS_TOKEN_TYPE: Record<
  ResolvedOidcAppSpec["accessTokenType"],
  string
> = {
  bearer: "OIDC_TOKEN_TYPE_BEARER",
  jwt: "OIDC_TOKEN_TYPE_JWT",
};

function reverseEnum(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([friendly, wire]) => [wire, friendly]),
  );
}

const APP_TYPE_REVERSE = reverseEnum(APP_TYPE);
const AUTH_METHOD_REVERSE = reverseEnum(AUTH_METHOD);
const GRANT_TYPE_REVERSE = reverseEnum(GRANT_TYPE);
const RESPONSE_TYPE_REVERSE = reverseEnum(RESPONSE_TYPE);
const ACCESS_TOKEN_TYPE_REVERSE = reverseEnum(ACCESS_TOKEN_TYPE);

export interface OidcWireConfig {
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  responseTypes: string[];
  grantTypes: string[];
  appType: string;
  authMethodType: string | undefined;
  accessTokenType: string;
  devMode: boolean;
  idTokenRoleAssertion: boolean;
  idTokenUserinfoAssertion: boolean;
}

/** Map the friendly desired configuration to Zitadel's protobuf enums. */
export function desiredOidcWire(spec: ResolvedOidcAppSpec): OidcWireConfig {
  return {
    redirectUris: spec.redirectUris,
    postLogoutRedirectUris: spec.postLogoutUris,
    responseTypes: spec.responseTypes.map((value) => RESPONSE_TYPE[value]),
    grantTypes: spec.grantTypes.map((value) => GRANT_TYPE[value]),
    appType: APP_TYPE[spec.appType],
    authMethodType: AUTH_METHOD[spec.authMethod],
    accessTokenType: ACCESS_TOKEN_TYPE[spec.accessTokenType],
    devMode: spec.devMode,
    idTokenRoleAssertion: spec.idTokenRoleAssertion,
    idTokenUserinfoAssertion: spec.idTokenUserinfoAssertion,
  };
}

/** Normalize proto3 zero-value omission before comparing OIDC drift. */
export function observedOidcWire(oidc: Json): OidcWireConfig {
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.map(String) : [];
  return {
    redirectUris: strings(oidc.redirectUris),
    postLogoutRedirectUris: strings(oidc.postLogoutRedirectUris),
    responseTypes: strings(oidc.responseTypes),
    grantTypes: strings(oidc.grantTypes),
    appType:
      typeof oidc.appType === "string" ? oidc.appType : "OIDC_APP_TYPE_WEB",
    authMethodType:
      typeof oidc.authMethodType === "string"
        ? oidc.authMethodType
        : "OIDC_AUTH_METHOD_TYPE_BASIC",
    accessTokenType:
      typeof oidc.accessTokenType === "string"
        ? oidc.accessTokenType
        : "OIDC_TOKEN_TYPE_BEARER",
    devMode: typeof oidc.devMode === "boolean" ? oidc.devMode : false,
    idTokenRoleAssertion:
      typeof oidc.idTokenRoleAssertion === "boolean"
        ? oidc.idTokenRoleAssertion
        : false,
    idTokenUserinfoAssertion:
      typeof oidc.idTokenUserinfoAssertion === "boolean"
        ? oidc.idTokenUserinfoAssertion
        : false,
  };
}

function sameSet(wanted: string[], observed: string[]): boolean {
  const a = [...wanted].sort();
  const b = [...observed].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** List drifted wire fields; list ordering alone is not drift. */
export function oidcDrift(
  desired: OidcWireConfig,
  observed: OidcWireConfig,
): string[] {
  const drifted: string[] = [];
  for (const field of [
    "redirectUris",
    "postLogoutRedirectUris",
    "responseTypes",
    "grantTypes",
  ] as const) {
    if (!sameSet(desired[field], observed[field])) drifted.push(field);
  }
  for (const field of [
    "appType",
    "accessTokenType",
    "devMode",
    "idTokenRoleAssertion",
    "idTokenUserinfoAssertion",
  ] as const) {
    if (desired[field] !== observed[field]) drifted.push(field);
  }
  if (
    desired.authMethodType !== undefined &&
    desired.authMethodType !== observed.authMethodType
  ) {
    drifted.push("authMethodType");
  }
  return drifted;
}

function friendlyEnum(value: string, reverse: Record<string, string>): string {
  return reverse[value] ?? friendlyState(value);
}

function observedOidcFriendly(oidc: Json) {
  const wire = observedOidcWire(oidc);
  const friendlyArray = (values: string[], reverse: Record<string, string>) =>
    values.map((value) => friendlyEnum(value, reverse));
  return {
    appType: friendlyEnum(wire.appType, APP_TYPE_REVERSE),
    authMethod:
      wire.authMethodType === undefined
        ? undefined
        : friendlyEnum(wire.authMethodType, AUTH_METHOD_REVERSE),
    accessTokenType: friendlyEnum(
      wire.accessTokenType,
      ACCESS_TOKEN_TYPE_REVERSE,
    ),
    redirectUris: wire.redirectUris,
    postLogoutUris: wire.postLogoutRedirectUris,
    grantTypes: friendlyArray(wire.grantTypes, GRANT_TYPE_REVERSE),
    responseTypes: friendlyArray(wire.responseTypes, RESPONSE_TYPE_REVERSE),
    devMode: wire.devMode,
    idTokenRoleAssertion: wire.idTokenRoleAssertion,
    idTokenUserinfoAssertion: wire.idTokenUserinfoAssertion,
  };
}

function oidcConfig(app: Json): Json {
  return typeof app.oidcConfig === "object" &&
    app.oidcConfig !== null &&
    !Array.isArray(app.oidcConfig)
    ? (app.oidcConfig as Json)
    : {};
}

const oidcAppBinding = z.strictObject({
  orgId: providerId,
  projectId: providerId,
  appId: providerId,
});

function verifyOidcApp(
  app: Json,
  orgId: string,
  appId: string,
  name: string,
): void {
  requireIncarnation(app.id === appId && app.name === name, "OIDC app");
  requireOrg(app, orgId, "OIDC app");
  const clientId = oidcConfig(app).clientId;
  if (typeof clientId !== "string" || clientId === "") {
    throw new TerminalError(
      "Zitadel application is not a verified OIDC client",
    );
  }
}

function credentialProvenance(apiUrl: string, appId: string) {
  return { issuer: new URL(apiUrl).href.replace(/\/+$/, ""), appId };
}

async function hasPublishedCredential(
  ref: string,
  apiUrl: string,
  appId: string,
) {
  const record = await secretStore.inspect(ref);
  const expected = credentialProvenance(apiUrl, appId);
  return (
    record?.hasValue === true &&
    record.metadata.issuer === expected.issuer &&
    record.metadata.appId === expected.appId
  );
}

export const zitadelOidcApp = defineModel({
  name: "ZitadelOidcApp",
  spec: ZitadelOidcAppSpecSchema,
  resolveSpec: (ctx, spec) => resolveZitadelScope(ctx, spec),
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.secretRef]),

  refresh: {
    handler: async ({ ctx, spec }): Promise<ZitadelOidcAppRefreshResult> =>
      await withZitadelApi(ctx, spec, async (api) => {
        const project = looksLikeId(spec.project)
          ? null
          : await findProjectByName(api, spec.project);
        const projectId = looksLikeId(spec.project)
          ? spec.project
          : typeof project?.id === "string"
            ? project.id
            : null;
        const found =
          projectId === null
            ? null
            : await findAppByName(api, projectId, spec.name);
        const app =
          found !== null && typeof found.id === "string" && projectId !== null
            ? await getApp(api, projectId, found.id)
            : found;
        const oidc = app === null ? {} : oidcConfig(app);
        const observed: ZitadelOidcAppRefreshResult["observed"] = {
          exists: app !== null,
          project: spec.project,
          projectId,
          appId: typeof app?.id === "string" ? app.id : null,
          name: spec.name,
          clientId: typeof oidc.clientId === "string" ? oidc.clientId : null,
          ...(spec.clientSecretDestination === undefined
            ? {}
            : {
                credentialPublished:
                  typeof app?.id === "string" &&
                  (await hasPublishedCredential(
                    spec.clientSecretDestination,
                    spec.apiUrl,
                    app.id,
                  )),
              }),
          state: app === null ? null : friendlyState(app.state),
          ...(app === null ? {} : observedOidcFriendly(oidc)),
        };
        const converged =
          app !== null &&
          observed.credentialPublished !== false &&
          oidcDrift(desiredOidcWire(spec), observedOidcWire(oidc)).length === 0;
        return { converged, observed };
      }),
  },

  apply: {
    handler: async ({
      ctx,
      spec,
      management,
      managedBinding,
    }): Promise<ZitadelOidcAppApplyResult> =>
      await withZitadelApply<ZitadelOidcAppApplyResult>(
        ctx,
        spec,
        management !== undefined,
        async (api) => {
          const projectId =
            management === undefined
              ? await resolveProjectId(api, spec.project)
              : await managedProjectId(api, spec.project, spec.orgId);
          const desired = desiredOidcWire(spec);
          const existing = await findAppByName(
            api,
            projectId,
            spec.name,
            management !== undefined,
          );
          if (managedBinding !== undefined) {
            const bound = oidcAppBinding.parse(managedBinding);
            requireIncarnation(
              bound.projectId === projectId && bound.appId === existing?.id,
              "OIDC app",
            );
          }
          const destination = spec.clientSecretDestination;
          if (
            existing !== null &&
            (management !== undefined || destination !== undefined)
          )
            requireId(existing.id, "OIDC app");
          const creating = existing === null;
          let changed = false;
          let appId: string;
          if (existing === null || typeof existing.id !== "string") {
            if (
              destination !== undefined &&
              (await secretStore.exists(destination))
            ) {
              throw new TerminalError(
                "OIDC secret destination is occupied; review it before creating the app",
              );
            }
            const created = await api.call({
              method: "POST",
              path: mgmt(
                `/projects/${encodeURIComponent(projectId)}/apps/oidc`,
              ),
              body: { name: spec.name, ...desired },
            });
            if (
              typeof created.body.appId !== "string" ||
              created.body.appId === ""
            ) {
              throw new Error("Zitadel OIDC app creation returned no app ID");
            }
            appId = created.body.appId;
            if (destination !== undefined) {
              const secret = created.body.clientSecret;
              if (typeof secret !== "string" || secret === "") {
                throw new TerminalError(
                  "Zitadel created the app without a client secret; recover the credential explicitly",
                );
              }
              await secretStore.create(
                destination,
                secret,
                credentialProvenance(spec.apiUrl, appId),
              );
              if (
                !(await hasPublishedCredential(destination, spec.apiUrl, appId))
              ) {
                throw new TerminalError(
                  "Published OIDC secret could not be verified; review the destination before retrying",
                );
              }
            }
            changed = true;
          } else {
            appId = existing.id;
            if (
              destination !== undefined &&
              !(await hasPublishedCredential(destination, spec.apiUrl, appId))
            ) {
              throw new TerminalError(
                "Existing Zitadel app has no matching published secret; recover the credential explicitly",
              );
            }
            const current =
              management === undefined
                ? existing
                : await getApp(api, projectId, appId);
            if (management !== undefined)
              verifyOidcApp(current, spec.orgId, appId, spec.name);
            if (
              oidcDrift(desired, observedOidcWire(oidcConfig(current))).length >
              0
            ) {
              try {
                await api.call({
                  method: "PUT",
                  path: mgmt(
                    `/projects/${encodeURIComponent(projectId)}/apps/${encodeURIComponent(appId)}/oidc_config`,
                  ),
                  body: { ...desired },
                });
                changed = true;
              } catch (error) {
                if (!(error instanceof ZitadelApiError && error.noChanges)) {
                  throw error;
                }
              }
            }
          }

          const app = await getApp(api, projectId, appId);
          if (management !== undefined)
            verifyOidcApp(app, spec.orgId, appId, spec.name);
          const clientId = oidcConfig(app).clientId;
          if (typeof clientId !== "string" || clientId === "") {
            throw new Error(
              `Zitadel OIDC app ${spec.name} has no observable clientId`,
            );
          }
          return {
            changed,
            clientId,
            appId,
            projectId,
            ...(management !== undefined &&
              creating && {
                creation: { orgId: spec.orgId, projectId, appId },
              }),
          };
        },
      ),
  },

  ownership: {
    target: (spec) => zitadelTarget(spec, spec.project, spec.name),
    destroySpec: oidcAppBinding,
    check: async ({ ctx, spec, destroySpec }) =>
      await withZitadelApi(ctx, spec, async (api) => {
        const app = await findAppByName(
          api,
          destroySpec.projectId,
          spec.name,
          true,
        );
        requireIncarnation(app?.id === destroySpec.appId, "OIDC app");
      }),
    bind: ({ spec, applied, refreshed, previous }) =>
      verifiedBinding(
        oidcAppBinding,
        applied,
        previous,
        (proof) =>
          proof.orgId === spec.orgId &&
          proof.projectId === refreshed.observed.projectId &&
          proof.appId === refreshed.observed.appId,
      ),
    destroy: async () => unreviewedZitadelCleanup(),
  },

  destroy: {
    args: ZitadelDestroyArgsSchema,
    handler: async ({ ctx, spec, args }): Promise<{ destroyed: boolean }> => {
      if (!args.allowDestroy) {
        throw new TerminalError(
          `Destroying Zitadel OIDC app ${spec.name} in project ${spec.project} requires allowDestroy=true`,
        );
      }
      return await withZitadelApi(ctx, spec, async (api) => {
        const project = looksLikeId(spec.project)
          ? null
          : await findProjectByName(api, spec.project);
        const projectId = looksLikeId(spec.project)
          ? spec.project
          : typeof project?.id === "string"
            ? project.id
            : null;
        if (projectId === null) return { destroyed: false };
        const app = await findAppByName(api, projectId, spec.name);
        if (app === null || typeof app.id !== "string") {
          return { destroyed: false };
        }
        await api.call({
          method: "DELETE",
          path: mgmt(
            `/projects/${encodeURIComponent(projectId)}/apps/${encodeURIComponent(app.id)}`,
          ),
        });
        return { destroyed: true };
      });
    },
  },
});
