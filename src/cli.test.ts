import { it } from "vitest";
import { runLabCli } from "./cli.ts";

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
