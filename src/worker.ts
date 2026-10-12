import * as restate from "@restatedev/restate-sdk";

/**
 * Minimal worker endpoint for the restate POC. Replace with real model
 * services (lab-vwd.1); kept deliberately small here so pitchfork's watch and
 * restart path has something binding to.
 */
const smoke = restate.service({
  name: "smoke",
  handlers: {
    ping: (ctx: restate.Context) => ctx.run(() => Promise.resolve("pong")),
  },
});

void restate.serve({ services: [smoke], port: 9080 });
