import assert from "node:assert/strict";
import test from "node:test";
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

test("model invocation encodes path keys and sends the supplied JSON", async () => {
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

  assert.equal(code, 0);
  assert.equal(
    String(requests[0]?.input),
    "http://restate.test:8080/restate/call/File/%2Fetc%2Fsystemd%2Fsystem%2Fhttpbin.container/refresh",
  );
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), input);
  assert.deepEqual(JSON.parse(io.stdout.join("")), { converged: true });
  assert.deepEqual(io.stderr, []);
});

test("workflow runs are sent asynchronously unless --wait is requested", async () => {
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

  assert.equal(code, 0);
  assert.equal(
    String(requests[0]?.input),
    "http://127.0.0.1:8080/restate/send/AppCaddy/caddy-2026-10-16/run",
  );
  assert.deepEqual(JSON.parse(io.stdout.join("")), {
    invocationId: "inv_123",
    status: "Accepted",
  });
});

test("runs safely quotes service filters and parses SQL rows", async () => {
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

  assert.equal(code, 0);
  assert.equal(String(request?.input), "http://127.0.0.1:9070/query");
  const query = JSON.parse(String(request?.init?.body)) as { query: string };
  assert.match(query.query, /target_service_name = 'File'' OR ''1''=''1'/);
  assert.match(query.query, /status <> 'completed'/);
  assert.match(io.stdout.join(""), /inv_123\trunning\tFile\/\/tmp\/a\/check/);
  assert.deepEqual(io.stderr, []);
});

test("status retrieves one invocation by its ID", async () => {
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

  assert.equal(code, 0);
  assert.equal(String(request?.input), "http://127.0.0.1:9070/query");
  const query = JSON.parse(String(request?.init?.body)) as { query: string };
  assert.match(query.query, /WHERE id = 'inv_123'/);
  assert.match(io.stdout.join(""), /Status: suspended/);
  assert.deepEqual(io.stderr, []);
});
test("invalid JSON input fails before contacting Restate", async () => {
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

  assert.equal(code, 1);
  assert.equal(called, false);
  assert.match(io.stderr.join(""), /--input is not valid JSON/);
});
