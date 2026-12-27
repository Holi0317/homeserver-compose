import { expect, it, vi } from "vitest";
import { runLabCli } from "./index.ts";

interface RecordedRequest {
  input: Parameters<typeof fetch>[0];
  init?: Parameters<typeof fetch>[1];
}

function dependencies(fetcher: typeof fetch) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    overrides: {
      fetch: fetcher,
      env: {},
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    },
  };
}

it("model invocation encodes path keys and sends the supplied JSON", async ({
  expect,
}) => {
  const requests: RecordedRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    return new Response('{"converged":true}', { status: 200 });
  };
  const io = dependencies(fetcher);
  const input = { spec: { content: "unit content", ssh: "athena" } };

  const code = await runLabCli(
    [
      "model",
      "File",
      "/etc/systemd/system/httpbin.container",
      "refresh",
      "--input",
      JSON.stringify(input),
      "--ingress-url",
      "http://restate.test:8080",
    ],
    io.overrides,
  );

  expect(code).toBe(0);
  expect(String(requests[0]?.input)).toBe(
    "http://restate.test:8080/restate/call/File/%2Fetc%2Fsystemd%2Fsystem%2Fhttpbin.container/refresh",
  );
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual(input);
  expect(JSON.parse(io.stdout.join(""))).toEqual({ converged: true });
  expect(io.stderr).toEqual([]);
});

it("workflow runs are sent asynchronously unless --wait is requested", async ({
  expect,
}) => {
  const requests: RecordedRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    return new Response('{"invocationId":"inv_123","status":"Accepted"}', {
      status: 200,
    });
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(
    ["workflow", "AppCaddy", "caddy-2026-10-16", "--input", "{}"],
    io.overrides,
  );

  expect(code).toBe(0);
  expect(String(requests[0]?.input)).toBe(
    "http://127.0.0.1:8080/restate/send/AppCaddy/caddy-2026-10-16/run",
  );
  expect(JSON.parse(io.stdout.join(""))).toEqual({
    invocationId: "inv_123",
    status: "Accepted",
  });
});

it("workflow --wait calls request/response and honors an explicit handler", async ({
  expect,
}) => {
  const requests: RecordedRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    return new Response('"ok"', { status: 200 });
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(
    ["workflow", "AppCaddy", "caddy-2026-10-16", "gate", "--wait"],
    io.overrides,
  );

  expect(code).toBe(0);
  expect(String(requests[0]?.input)).toBe(
    "http://127.0.0.1:8080/restate/call/AppCaddy/caddy-2026-10-16/gate",
  );
});

it("workflow --send and --wait are mutually exclusive", async ({ expect }) => {
  let called = false;
  const fetcher: typeof fetch = async () => {
    called = true;
    return new Response("{}", { status: 200 });
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(
    ["workflow", "AppCaddy", "caddy-2026-10-16", "--send", "--wait"],
    io.overrides,
  );

  expect(code).toBe(1);
  expect(called).toBe(false);
  expect(io.stderr.join("")).toMatch(/mutually exclusive/);
});

it.each([
  { operation: "status", options: [], body: {} },
  {
    operation: "prune",
    options: ["--generation", "0"],
    body: { generation: 0 },
  },
  {
    operation: "destroy",
    options: ["--generation", "23", "--confirm", "AppCaddy/child"],
    body: { generation: 23, confirm: "AppCaddy/child" },
  },
  {
    operation: "forget",
    options: [
      "File",
      "/srv/data",
      "--generation",
      "23",
      "--reason",
      "Retain manual artifact",
    ],
    body: {
      model: "File",
      key: "/srv/data",
      generation: 23,
      reason: "Retain manual artifact",
    },
  },
])(
  "workflow $operation calls the exact owner and prints JSON",
  async ({ operation, options, body }) => {
    const requests: RecordedRequest[] = [];
    const result = { generation: 23, pending: [] };
    const io = dependencies(async (input, init) => {
      requests.push({ input, init });
      return Response.json(result);
    });
    const code = await runLabCli(
      [
        "workflow",
        operation,
        "AppCaddy/child",
        ...options,
        "--ingress-url",
        "http://restate.test:8080",
      ],
      io.overrides,
    );

    expect(code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(String(requests[0]?.input)).toBe(
      `http://restate.test:8080/restate/call/WorkflowOwner/AppCaddy%2Fchild/${operation}`,
    );
    expect(requests[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual(body);
    expect(JSON.parse(io.stdout.join(""))).toEqual(result);
    expect(io.stderr).toEqual([]);
  },
);

it.each(["", " ", "-1", "1.5", "1e2", "0x10", "12x", "9007199254740992"])(
  "workflow prune rejects invalid generation %j without a request",
  async (generation) => {
    const fetcher = vi.fn<typeof fetch>();
    const io = dependencies(fetcher);
    const code = await runLabCli(
      ["workflow", "prune", "AppCaddy", "--generation", generation],
      io.overrides,
    );

    expect(code).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
    expect(io.stderr.join("")).toMatch(/nonnegative safe integer/);
  },
);

it.each([
  {
    args: ["prune", "AppCaddy"],
    error: /required option '--generation/,
  },
  {
    args: ["prune", "AppCaddy", "--generation", "1", "--input", "{}"],
    error: /Unknown option '--input'/,
  },
  {
    args: ["destroy", "AppCaddy", "--generation", "1"],
    error: /required option '--confirm/,
  },
  {
    args: ["destroy", "AppCaddy", "--generation", "1", "--confirm", "appcaddy"],
    error: /--confirm must exactly match the workflow name/,
  },
])("workflow rejects $args without a request", async ({ args, error }) => {
  const fetcher = vi.fn<typeof fetch>();
  const io = dependencies(fetcher);
  const code = await runLabCli(["workflow", ...args], io.overrides);

  expect(code).toBe(1);
  expect(fetcher).not.toHaveBeenCalled();
  expect(io.stderr.join("")).toMatch(error);
});

it("workflow prune reports a stale generation without fetching a new one", async () => {
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ message: "Stale generation" }, { status: 409 }),
  );
  const io = dependencies(fetcher);
  const code = await runLabCli(
    ["workflow", "prune", "AppCaddy", "--generation", "3"],
    io.overrides,
  );

  expect(code).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(io.stdout).toEqual([]);
  expect(io.stderr.join("")).toMatch(/HTTP 409.*Stale generation/);
});

it("runs safely quotes service filters and parses SQL rows", async ({
  expect,
}) => {
  let request: RecordedRequest | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    request = { input, init };
    return new Response(
      JSON.stringify({
        rows: [
          {
            id: "inv_123",
            target: "File//tmp/a/check",
            status: "running",
            created_at: "2026-10-16T12:00:00Z",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(
    ["runs", "--service", "File' OR '1'='1", "--limit", "10"],
    io.overrides,
  );

  expect(code).toBe(0);
  expect(String(request?.input)).toBe("http://127.0.0.1:9070/query");
  const query = JSON.parse(String(request?.init?.body)) as { query: string };
  expect(query.query).toMatch(/target_service_name = 'File'' OR ''1''=''1'/);
  expect(query.query).toMatch(/status <> 'completed'/);
  expect(io.stdout.join("")).toMatch(/inv_123\trunning\tFile\/\/tmp\/a\/check/);
  expect(io.stderr).toEqual([]);
});

it("status retrieves one invocation by its ID", async ({ expect }) => {
  let request: RecordedRequest | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    request = { input, init };
    return new Response(
      JSON.stringify({
        rows: [
          {
            id: "inv_123",
            target: "AppCaddy/caddy-run/run",
            status: "suspended",
            created_at: "2026-10-16T12:00:00Z",
            modified_at: "2026-10-16T12:05:00Z",
            completed_at: null,
            completion_result: null,
            last_failure: null,
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(["status", "inv_123"], io.overrides);

  expect(code).toBe(0);
  expect(String(request?.input)).toBe("http://127.0.0.1:9070/query");
  const query = JSON.parse(String(request?.init?.body)) as { query: string };
  expect(query.query).toMatch(/WHERE id = 'inv_123'/);
  expect(io.stdout.join("")).toMatch(/Status: suspended/);
  expect(io.stderr).toEqual([]);
});

it("invalid JSON input fails before contacting Restate", async ({ expect }) => {
  let called = false;
  const fetcher: typeof fetch = async () => {
    called = true;
    return new Response("{}", { status: 200 });
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(
    ["model", "File", "/tmp/file", "apply", "--input", "{broken"],
    io.overrides,
  );

  expect(code).toBe(1);
  expect(called).toBe(false);
  expect(io.stderr.join("")).toMatch(/--input is not valid JSON/);
});

it("unknown options are rejected before contacting Restate", async ({
  expect,
}) => {
  let called = false;
  const fetcher: typeof fetch = async () => {
    called = true;
    return new Response("{}", { status: 200 });
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(["runs", "--bogus"], io.overrides);

  expect(code).toBe(1);
  expect(called).toBe(false);
  expect(io.stderr.join("")).toMatch(/Unknown option/);
});

it("kill force-finalizes an invocation via the admin API", async ({
  expect,
}) => {
  const requests: RecordedRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    return new Response("", { status: 200 });
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(["kill", "inv_123"], io.overrides);

  expect(code).toBe(0);
  expect(String(requests[0]?.input)).toBe(
    "http://127.0.0.1:9070/invocations/inv_123/kill",
  );
  expect(requests[0]?.init?.method).toBe("PATCH");
  expect(requests[0]?.init?.body).toBeUndefined();
  expect(io.stderr).toEqual([]);
});

it("purge clears the journal of a killed invocation", async ({ expect }) => {
  const requests: RecordedRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    return new Response("", { status: 200 });
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(["purge", "inv_123"], io.overrides);

  expect(code).toBe(0);
  expect(String(requests[0]?.input)).toBe(
    "http://127.0.0.1:9070/invocations/inv_123/purge-journal",
  );
  expect(requests[0]?.init?.method).toBe("PATCH");
  expect(io.stderr).toEqual([]);
});

it("state wipe posts a targeted per-instance state reset", async ({
  expect,
}) => {
  const requests: RecordedRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    return new Response("", { status: 200 });
  };
  const io = dependencies(fetcher);

  const code = await runLabCli(
    ["state", "wipe", "File", "/etc/systemd/system/httpbin.container"],
    io.overrides,
  );

  expect(code).toBe(0);
  expect(String(requests[0]?.input)).toBe(
    "http://127.0.0.1:9070/services/File/state",
  );
  expect(requests[0]?.init?.method).toBe("POST");
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
    object_key: "/etc/systemd/system/httpbin.container",
    new_state: {},
  });
  expect(io.stderr).toEqual([]);
});

it("admin API errors surface the operation and HTTP status", async ({
  expect,
}) => {
  const fetcher: typeof fetch = async () =>
    new Response('{"message":"invocation not found"}', { status: 404 });
  const io = dependencies(fetcher);

  const code = await runLabCli(["kill", "inv_missing"], io.overrides);

  expect(code).toBe(1);
  expect(io.stderr.join("")).toMatch(
    /killing invocation 'inv_missing' failed: HTTP 404: invocation not found/,
  );
});

it.each<[string[], string]>([
  [["--help"], "Homelab Restate control CLI"],
  [["help", "state"], "Manage virtual-object state"],
  [["help", "state", "wipe"], "lab state wipe File"],
  [["workflow", "-h"], "--input-file"],
])("renders help for %j without dispatching", async (argv, text) => {
  const io = dependencies(async () => {
    throw new Error("help must not contact Restate");
  });
  expect(await runLabCli(argv, io.overrides)).toBe(0);
  expect(io.stdout.join("")).toContain(text);
  expect(io.stderr).toEqual([]);
});

it("accepts interleaved options and treats --help after -- as a literal key", async ({
  expect,
}) => {
  const requests: RecordedRequest[] = [];
  const io = dependencies(async (input, init) => {
    requests.push({ input, init });
    return new Response("{}");
  });
  const code = await runLabCli(
    ["workflow", "--input={}", "AppCaddy", "--wait", "--", "--help"],
    io.overrides,
  );
  expect(code).toBe(0);
  expect(requests).toHaveLength(1);
  expect(String(requests[0]?.input)).toContain("/call/AppCaddy/--help/run");
});

it.each<[string[], RegExp]>([
  [["state", "wipe", "File", "key", "extra"], /too many arguments/],
  [["state", "wipe", "File"], /missing required argument/],
  [["state", "wipe", "File", "key", "--bogus"], /Unknown option/],
  [["runs", "--limit"], /argument missing/],
  [["runs", "--limit=1001"], /1000/],
  [["runs", "--status=invalid"], /Allowed choices/],
])(
  "rejects malformed argv %j before contacting Restate",
  async (argv, error) => {
    let called = false;
    const io = dependencies(async () => {
      called = true;
      return new Response("{}");
    });
    expect(await runLabCli(argv, io.overrides)).toBe(1);
    expect(called).toBe(false);
    expect(io.stderr.join("")).toMatch(error);
  },
);
