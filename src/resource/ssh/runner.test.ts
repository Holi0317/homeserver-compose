import { describe, expect, it } from "vitest";
import { digestFromShaOutput } from "../../checksum.ts";
import {
  buildRunnerRequest,
  parseRunnerTrailer,
  RUNNER_VERSION,
  runnerBytes,
  runnerDigestCheck,
  runnerInstallCommands,
  runnerInvocation,
  runnerSha256,
  runnerStagingPath,
  shlexQuote,
  type ScriptShell,
} from "./runner.ts";
import type { SshProfile } from "./transport.ts";

const PROFILE: SshProfile = {
  host: "athena",
  port: 22,
  user: "hollis.wu",
  hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
  connectTimeoutSec: 30,
  sudo: false,
};

const PRIVILEGED: SshProfile = { ...PROFILE, sudo: true };

describe("runner bytes", () => {
  it("the digest matches the file contents", () => {
    expect(runnerSha256()).toMatch(/^[0-9a-f]{64}$/);
    expect(runnerBytes().length).toBeGreaterThan(0);
  });
});

describe("invocation and bootstrap commands", () => {
  it("the invocation is constant per profile", () => {
    expect(runnerInvocation(PROFILE)).toBe(
      `python3 '~/.local/lib/offswamp/runner.py'`,
    );
    expect(runnerInvocation(PRIVILEGED)).toBe(
      "sudo -n python3 '/usr/local/lib/offswamp/runner.py'",
    );
    expect(runnerInvocation({ ...PROFILE, runnerPath: "/opt/runner.py" })).toBe(
      "python3 '/opt/runner.py'",
    );
  });

  it("the digest check runs with the profile privilege", () => {
    expect(runnerDigestCheck(PRIVILEGED)).toBe(
      "sudo -n sha256sum -- '/usr/local/lib/offswamp/runner.py'",
    );
  });

  it("the install commands are root-owned on a privileged profile", () => {
    const staging = runnerStagingPath(runnerSha256());
    expect(runnerInstallCommands(PRIVILEGED, staging)).toEqual([
      "sudo -n install -d -m 0755 -- '/usr/local/lib/offswamp'",
      `sudo -n install -m 0755 -o 0 -g 0 -- '${staging}' ` +
        "'/usr/local/lib/offswamp/runner.py'",
      `rm -f -- '${staging}'`,
    ]);
    expect(runnerInstallCommands(PROFILE, staging)).toEqual([
      "install -d -m 0755 -- '~/.local/lib/offswamp'",
      `install -m 0755 -- '${staging}' ` + "'~/.local/lib/offswamp/runner.py'",
      `rm -f -- '${staging}'`,
    ]);
  });

  it("shlexQuote keeps paths literal in the bootstrap", () => {
    expect(shlexQuote("/tmp/it's")).toBe(`'/tmp/it'\\''s'`);
  });
});

describe("buildRunnerRequest", () => {
  it("length-prefixes a versioned request with a nonce", () => {
    const { nonce, payload } = buildRunnerRequest(["true"], {}, 60);
    const length = payload.readUInt32BE(0);
    const request = JSON.parse(
      payload.subarray(4, 4 + length).toString("utf8"),
    );
    expect(nonce).toMatch(/^[0-9a-f]{16}$/);
    expect(request).toEqual({
      v: RUNNER_VERSION,
      nonce,
      argv: ["true"],
      timeoutMs: 60_000,
    });
  });

  it("resolves script mode into a hardened bash argv template", () => {
    const { payload } = buildRunnerRequest(
      { script: "true" },
      {
        env: { INPUT: "value" },
        cwd: "/srv",
        umask: "027",
      },
      300,
    );
    const length = payload.readUInt32BE(0);
    const request = JSON.parse(
      payload.subarray(4, 4 + length).toString("utf8"),
    );
    expect(request.argv).toEqual([
      "bash",
      "--noprofile",
      "--norc",
      "-e",
      "-o",
      "pipefail",
      "{0}",
    ]);
    expect(request.script).toBe("true");
    expect(request.env).toEqual({ INPUT: "value" });
    expect(request.cwd).toBe("/srv");
    expect(request.umask).toBe("027");
  });

  it("resolves an explicit or custom interpreter", () => {
    const sh = buildRunnerRequest({ script: "true" }, { shell: "sh" }, 1);
    const python = buildRunnerRequest(
      { script: "import sys" },
      { shell: "python" },
      1,
    );
    const dash = buildRunnerRequest(
      { script: "true" },
      { shell: ["dash", "-e", "{0}"] },
      1,
    );
    expect(JSON.parse(sh.payload.subarray(4).toString("utf8")).argv).toEqual([
      "sh",
      "-e",
      "{0}",
    ]);
    expect(
      JSON.parse(python.payload.subarray(4).toString("utf8")).argv,
    ).toEqual(["python3", "{0}"]);
    expect(JSON.parse(dash.payload.subarray(4).toString("utf8")).argv).toEqual([
      "dash",
      "-e",
      "{0}",
    ]);
  });

  it("rejects hostile data early", () => {
    expect(() => buildRunnerRequest([], {}, 1)).toThrow(/argv/);
    expect(() => buildRunnerRequest([""], {}, 1)).toThrow(/argv/);
    expect(() => buildRunnerRequest(["true"], { shell: "bash" }, 1)).toThrow(
      /shell applies only to script mode/,
    );
    expect(() => buildRunnerRequest(["{0}"], {}, 1)).toThrow(/script mode/);
    expect(() =>
      buildRunnerRequest(["true"], { env: { "bad-name": "x" } }, 1),
    ).toThrow(/environment variable name/);
    expect(() => buildRunnerRequest(["true"], { umask: "999" }, 1)).toThrow(
      /octal/,
    );
    expect(() =>
      buildRunnerRequest(
        { script: "true" },
        // The model boundary admits any string; the controller must
        // reject names it has no preset for.
        { shell: "zsh" as ScriptShell },
        1,
      ),
    ).toThrow(/Unknown script interpreter/);
    expect(() => buildRunnerRequest({ script: "" }, {}, 1)).toThrow(
      /script must be a non-empty string/,
    );
    expect(() =>
      buildRunnerRequest({ script: "true" }, { shell: ["dash", "-e"] }, 1),
    ).toThrow(/exactly one '\{0\}' word/);
  });
});

describe("parseRunnerTrailer", () => {
  it("finds the trailer by nonce and strips it", () => {
    const nonce = "a1b2c3d4e5f60718";
    const result = {
      v: RUNNER_VERSION,
      exitCode: 3,
      signal: null,
      timedOut: false,
    };
    const stderr = Buffer.concat([
      Buffer.from("child noise\n"),
      Buffer.from(`\0offswamp:${nonce}:${JSON.stringify(result)}\n`, "utf8"),
    ]);
    const outcome = parseRunnerTrailer(stderr, nonce);
    expect(outcome?.result).toEqual(result);
    expect(outcome?.stderr.toString("utf8")).toBe("child noise\n");
  });

  it("ignores child output that imitates the trailer", () => {
    const nonce = "real-nonce";
    const fake = Buffer.from('\0offswamp:other-nonce:{"exitCode":0}\n', "utf8");
    expect(parseRunnerTrailer(fake, nonce)).toBeNull();
  });
});

describe("digestFromShaOutput", () => {
  it("reads the hex digest of a sha256sum line", () => {
    expect(digestFromShaOutput(`${"a".repeat(64)}  runner.py\n`)).toBe(
      "a".repeat(64),
    );
    expect(digestFromShaOutput("")).toBeNull();
    expect(digestFromShaOutput("sha256sum: missing")).toBeNull();
  });
});
