import { it } from "vitest";
import { renderInventory as renderSwampInventory } from "../../../extensions/models/caddy/render.ts";
import { ingressConfig } from "../../app/caddy/config.ts";
import { CaddyConfigSpecSchema } from "./config.ts";
import { renderInventory } from "./render.ts";

it("matches the Swamp renderer byte-for-byte for the deployed inventory", ({
  expect,
}) => {
  const { inventory, dynamicDns } = CaddyConfigSpecSchema.parse(
    ingressConfig.spec,
  );

  expect(renderInventory(inventory, dynamicDns)).toBe(
    renderSwampInventory(inventory, dynamicDns),
  );
});
