import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { spawn } from "node:child_process";
import type { AgentRequest, AgentResult } from "../src/sdk/backend.ts";
import { createCodexBackend } from "../src/sdk/backends/codex.ts";
import {
  buildMcpOverrides,
  CODEX_MCP_LIST_TIMEOUT_MS,
  isolateCodexMcp,
  McpCallBackstop,
  parseMcpList,
  resolveBundledCodex,
  runCodexMcpList,
  tomlKey,
  withBundledPath,
  type CodexMcpDeps,
  type McpListCall,
} from "../src/sdk/backends/codexMcp.ts";
import { fakeCodexMcpDeps, FAKE_CODEX_PATH } from "./helpers/codexMcpFake.ts";

// A mocked SDK that captures CodexOptions + which thread call ran — never spawns codex, no model.
const cap = vi.hoisted(() => ({
  constructed: 0,
  codexOptions: undefined as any,
  started: 0,
  resumed: [] as string[],
  events: [] as any[],
  turn: { items: [] as any[], usage: { total_tokens: 3 }, finalResponse: "done" } as any,
}));
vi.mock("@openai/codex-sdk", () => {
  const thread = () => ({
    id: "thr-1",
    run: async () => cap.turn,
    runStreamed: async () => ({
      events: (async function* () {
        for (const e of cap.events) yield e;
      })(),
    }),
  });
  return {
    Codex: class {
      constructor(options: any) {
        cap.constructed++;
        cap.codexOptions = options;
      }
      startThread() {
        cap.started++;
        return thread();
      }
      resumeThread(id: string) {
        cap.resumed.push(id);
        return thread();
      }
    },
  };
});

beforeEach(() => {
  cap.constructed = 0;
  cap.codexOptions = undefined;
  cap.started = 0;
  cap.resumed = [];
  cap.events = [];
  cap.turn = { items: [], usage: { total_tokens: 3 }, finalResponse: "done" };
});

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function req(over: Partial<AgentRequest> = {}): AgentRequest {
  return {
    role: "evaluator",
    prompt: "p",
    systemPrompt: "s",
    model: "m",
    cwd: tmp("sparra-codexmcp-cwd-"),
    readOnly: true,
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp/fake-home", CODEX_HOME: "/tmp/fake-home/.codex", KEEP: "1" },
    traceDir: tmp("sparra-codexmcp-trace-"),
    traceSeq: 1,
    echoActivity: false,
    ...over,
  } as AgentRequest;
}

const SECRET_LISTING = JSON.stringify([
  {
    name: "shukka",
    enabled: true,
    transport: { type: "streamable_http", url: "http://127.0.0.1:7/SENTINEL_URL", headers: { Authorization: "Bearer SENTINEL_TOK" } },
  },
  { name: "dot.ted", enabled: true, transport: { type: "stdio", command: "x", env: { TOKEN: "SENTINEL_TOK" } } },
  { name: "off1", enabled: false, transport: { type: "stdio", command: "y" } },
]);

/** Lister that answers from the overrides it was given — an honest Codex. */
function honestLister(listing: string): CodexMcpDeps["listMcp"] {
  return async (call) => {
    const table = call.configOverrides.find((o) => o.startsWith("mcp_servers="));
    const entries = JSON.parse(listing) as { name: string; enabled: boolean }[];
    const out = entries.map((e) => ({ ...e, enabled: e.enabled && !(table && table.includes(`${tomlKey(e.name)}={enabled=false}`)) }));
    return { ok: true, stdout: JSON.stringify(out) };
  };
}

function noSecrets(r: AgentResult, extra: string[] = []): void {
  const blobs = [r.errors.join("\n"), r.resultText, JSON.stringify(cap.codexOptions?.configOverrides ?? []), fs.readFileSync(r.tracePath!, "utf8")];
  for (const s of ["SENTINEL_URL", "SENTINEL_TOK", ...extra]) for (const b of blobs) expect(b).not.toContain(s);
}

function expectNoSpend(r: AgentResult): void {
  expect(r.ok).toBe(false);
  expect(r.subtype).toBe("error_mcp_isolation");
  expect(r.limitHit).toBeUndefined();
  expect(r.errors).toHaveLength(1);
  expect(r.errors[0]!.startsWith("Codex MCP isolation:")).toBe(true);
  // The typed never-started signal: the backend's own error line, word for word, nothing else.
  expect(r.sessionNotStarted).toEqual({ kind: "mcp_isolation", reason: r.errors[0] });
  expect(r.emptyCompletion).toBeUndefined();
  expect(cap.constructed).toBe(0);
  expect(cap.started).toBe(0);
  expect(cap.resumed).toEqual([]);
}

/** A spawn seam whose child behaves per `script`; records argv/options and kill calls. */
function fakeSpawn(
  script: (child: any) => void,
  rec: { cmd?: string; args?: string[]; opts?: any; killed: string[] } = { killed: [] }
): typeof spawn & { rec: typeof rec } {
  const fn = ((cmd: string, args: string[], opts: any) => {
    rec.cmd = cmd;
    rec.args = args;
    rec.opts = opts;
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (sig: string) => {
      rec.killed.push(sig);
      return true;
    };
    queueMicrotask(() => script(child));
    return child;
  }) as unknown as typeof spawn & { rec: typeof rec };
  fn.rec = rec;
  return fn;
}

describe("overrides built from the session's listing (assertions 1, 5)", () => {
  it("disables exactly the enabled servers with ONE inline table; plugins + apps off; thread starts", async () => {
    const deps = fakeCodexMcpDeps({ listMcp: honestLister(SECRET_LISTING) });
    const r = await createCodexBackend(deps).runTask(req());
    expect(r.ok).toBe(true);
    expect(cap.started).toBe(1);
    const o: string[] = cap.codexOptions.configOverrides;
    expect(o).toContain("features.plugins=false");
    expect(o).toContain("features.apps=false");
    const tables = o.filter((s) => s.startsWith("mcp_servers"));
    expect(tables).toEqual(['mcp_servers={shukka={enabled=false},"dot.ted"={enabled=false}}']);
    expect(o.join(" ")).not.toContain("off1");
    expect(cap.codexOptions.config).toBeUndefined(); // raw strings only, never flattened dotted keys
    noSecrets(r);
  });

  it("nothing enabled → no mcp_servers override, only the two features", async () => {
    const deps = fakeCodexMcpDeps({
      listMcp: async () => ({ ok: true, stdout: JSON.stringify([{ name: "off1", enabled: false }]) }),
    });
    const r = await createCodexBackend(deps).runTask(req());
    expect(r.ok).toBe(true);
    expect(cap.codexOptions.configOverrides).toEqual(["features.plugins=false", "features.apps=false"]);
  });

  it("pure: names quoted only when not bare; escapes quotes/backslashes/control chars", () => {
    expect(tomlKey("a-b_9")).toBe("a-b_9");
    expect(tomlKey("dot.ted")).toBe('"dot.ted"');
    expect(tomlKey('q"b\\s\n')).toBe('"q\\"b\\\\s\\u000a"');
    expect(buildMcpOverrides([{ name: "x", enabled: true }, { name: "x", enabled: true }, { name: "y", enabled: false }])).toEqual([
      "features.plugins=false",
      "features.apps=false",
      "mcp_servers={x={enabled=false}}",
    ]);
  });
});

describe("first listing: argv, cwd, env, binary (assertion 2)", () => {
  it("lists with plugins/apps off, from req.cwd, with req.env's homes, using the binary Codex gets", async () => {
    const deps = fakeCodexMcpDeps();
    const rq = req();
    await createCodexBackend(deps).runTask(rq);
    const first = deps.calls[0]!;
    expect(first.configOverrides).toEqual(["features.plugins=false", "features.apps=false"]);
    expect(first.cwd).toBe(rq.cwd);
    expect(first.env.CODEX_HOME).toBe("/tmp/fake-home/.codex");
    expect(first.env.HOME).toBe("/tmp/fake-home");
    expect(first.executablePath).toBe(FAKE_CODEX_PATH);
    expect(cap.codexOptions.codexPathOverride).toBe(first.executablePath);
    // No bundled dirs → the session env is exactly today's (req.env passed through).
    expect(cap.codexOptions.env).toBe(rq.env);
    expect(first.env.PATH).toBe("/usr/bin:/bin");
  });

  it("bundled PATH dirs go in front for the session AND the listing; req.env/process.env untouched", async () => {
    const deps = fakeCodexMcpDeps({ resolveCodex: () => ({ executablePath: "/b/codex", pathDirs: ["/b/codex-path"] }) });
    const rq = req();
    const before = { ...rq.env };
    await createCodexBackend(deps).runTask(rq);
    expect(cap.codexOptions.env.PATH).toBe("/b/codex-path:/usr/bin:/bin");
    expect(cap.codexOptions.env.KEEP).toBe("1");
    expect(deps.calls[0]!.env.PATH).toBe("/b/codex-path:/usr/bin:/bin");
    expect(rq.env).toEqual(before);

    const procPath = process.env.PATH;
    await createCodexBackend(deps).runTask(req({ env: undefined }));
    expect(process.env.PATH).toBe(procPath);
    expect(cap.codexOptions.env.PATH).toBe(`/b/codex-path:${procPath}`);
  });

  it("withBundledPath (pure): de-dups, handles empty PATH and win32 Path keys", () => {
    expect(withBundledPath({ PATH: "/x:/b:/y" }, ["/b"], "darwin").PATH).toBe("/b:/x:/y");
    expect(withBundledPath({}, ["/b"], "linux").PATH).toBe("/b");
    expect(withBundledPath({ Path: "C:\\w", PATH: "C:\\z" }, ["C:\\b"], "win32")).toEqual({ Path: "C:\\b;C:\\w" });
    expect(withBundledPath({ PATH: "/x" }, [], "darwin")).toEqual({ PATH: "/x" });
  });

  it("the real lister: argv array, no shell, cwd/env passed, stdout returned", async () => {
    const sp = fakeSpawn((c) => {
      c.stdout.emit("data", Buffer.from("[]"));
      c.emit("close", 0, null);
    });
    const call: McpListCall = { executablePath: "/b/codex", configOverrides: ["features.plugins=false", "features.apps=false"], env: { A: "1" }, cwd: "/w", timeoutMs: 1000 };
    expect(await runCodexMcpList(call, sp)).toEqual({ ok: true, stdout: "[]" });
    expect(sp.rec.cmd).toBe("/b/codex");
    expect(sp.rec.args).toEqual(["-c", "features.plugins=false", "-c", "features.apps=false", "mcp", "list", "--json"]);
    expect(sp.rec.opts.shell).toBe(false);
    expect(sp.rec.opts.cwd).toBe("/w");
    expect(sp.rec.opts.env).toEqual({ A: "1" });
    expect(CODEX_MCP_LIST_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });
});

describe("verification listing (assertion 3)", () => {
  it("carries every final override; a Codex that ignores them fails isolation naming the server", async () => {
    const deps = fakeCodexMcpDeps({ listMcp: async () => ({ ok: true, stdout: SECRET_LISTING }) });
    const r = await createCodexBackend(deps).runTask(req());
    expect(deps.calls).toHaveLength(2);
    expect(deps.calls[1]!.configOverrides).toEqual(buildMcpOverrides(parseMcpList(SECRET_LISTING).ok ? (parseMcpList(SECRET_LISTING) as any).servers : []));
    expect(deps.calls[1]!.configOverrides).toContain('mcp_servers={shukka={enabled=false},"dot.ted"={enabled=false}}');
    expectNoSpend(r);
    expect(r.errors[0]).toContain("shukka");
    expect(r.errors[0]).toContain("still enabled");
    noSecrets(r);
    // The listing's transport detail never reaches the result — nor its new signal.
    expect(JSON.stringify(r)).not.toContain("SENTINEL_URL");
    expect(JSON.stringify(r.sessionNotStarted)).not.toContain("transport");
  });
});

describe("abort during MCP isolation (ri-refused assertion 5)", () => {
  /** A real `runCodexMcpList` over a fake spawn: listing #`hangAt` never exits; earlier ones return "[]". */
  function abortable(hangAt: number) {
    const rec = { spawns: 0, killed: [] as string[] };
    const spawnFn = ((cmd: string, args: string[], opts: any) => {
      rec.spawns++;
      const n = rec.spawns;
      const child = fakeSpawn((c) => {
        if (n === hangAt) return; // hangs until killed
        c.stdout.emit("data", Buffer.from("[]"));
        c.emit("close", 0, null);
      }, { killed: rec.killed });
      return (child as any)(cmd, args, opts);
    }) as unknown as typeof spawn;
    const deps = fakeCodexMcpDeps({ listMcp: (call) => runCodexMcpList(call, spawnFn), listTimeoutMs: 60_000 });
    return { rec, deps };
  }

  function expectAborted(r: AgentResult): void {
    expect(r.subtype).toBe("aborted");
    expect(r.ok).toBe(false);
    expect(r.sessionNotStarted).toBeUndefined();
    expect(r.limitHit).toBeUndefined();
    expect(r.errors.some((e) => e.startsWith("Codex MCP isolation:"))).toBe(false);
    expect(cap.constructed).toBe(0);
    expect(cap.started).toBe(0);
  }

  it.each([1, 2])("abort while listing #%i runs: the child is SIGKILLed, no further listing, result aborted", async (hangAt) => {
    const { rec, deps } = abortable(hangAt);
    const ac = new AbortController();
    const pending = createCodexBackend(deps).runTask(req({ abortController: ac }));
    await vi.waitFor(() => expect(rec.spawns).toBe(hangAt));
    ac.abort();
    const r = await pending;
    expect(rec.killed).toEqual(["SIGKILL"]);
    expect(rec.spawns).toBe(hangAt);
    expect(deps.calls).toHaveLength(hangAt);
    expectAborted(r);
  });

  it("an already-aborted signal spawns nothing, even when resolveCodex() would throw", async () => {
    const { rec } = abortable(0);
    const deps = fakeCodexMcpDeps({
      resolveCodex: () => {
        throw new Error("no codex binary");
      },
    });
    const ac = new AbortController();
    ac.abort();
    const r = await createCodexBackend(deps).runTask(req({ abortController: ac }));
    expect(deps.calls).toHaveLength(0);
    expect(rec.spawns).toBe(0);
    expectAborted(r);
    // Direct: the real lister given an aborted signal never calls spawn.
    let spawned = 0;
    const out = await runCodexMcpList({ executablePath: "/x", configOverrides: [], env: {}, cwd: "/", timeoutMs: 100, signal: ac.signal }, (() => {
      spawned++;
      return {} as never;
    }) as unknown as typeof spawn);
    expect(spawned).toBe(0);
    expect(out).toMatchObject({ ok: false, aborted: true });
  });

  it("no abort listener is left on the signal after a normal listing", async () => {
    const ac = new AbortController();
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const add = ac.signal.addEventListener.bind(ac.signal);
    const remove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((type: string, fn: any, o?: any) => {
      if (type === "abort") added.push(fn);
      add(type, fn, o);
    }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((type: string, fn: any, o?: any) => {
      if (type === "abort") removed.push(fn);
      remove(type, fn, o);
    }) as typeof ac.signal.removeEventListener;
    const sp = fakeSpawn((c) => {
      c.stdout.emit("data", Buffer.from("[]"));
      c.emit("close", 0, null);
    });
    const out = await runCodexMcpList({ executablePath: "/b/codex", configOverrides: [], env: {}, cwd: "/w", timeoutMs: 1000, signal: ac.signal }, sp);
    expect(out).toEqual({ ok: true, stdout: "[]" });
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
  });
});

describe("every failure mode stops before spend (assertions 4, 5)", () => {
  const viaSpawn = (script: (c: any) => void, timeoutMs = 5000) =>
    fakeCodexMcpDeps({ listMcp: (call) => runCodexMcpList(call, fakeSpawn(script)), listTimeoutMs: timeoutMs });

  const cases: [string, CodexMcpDeps, RegExp][] = [
    [
      "unresolvable binary",
      fakeCodexMcpDeps({
        resolveCodex: () => {
          throw new Error("no codex binary");
        },
      }),
      /cannot resolve the codex binary/,
    ],
    ["spawn error", viaSpawn((c) => c.emit("error", Object.assign(new Error("x"), { code: "ENOENT" }))), /could not spawn.*ENOENT/],
    [
      "nonzero exit (stderr withheld)",
      viaSpawn((c) => {
        c.stderr.emit("data", Buffer.from("boom SENTINEL_STDERR"));
        c.stdout.emit("data", Buffer.from("SENTINEL_STDOUT"));
        c.emit("close", 1, null);
      }),
      /exited with code 1/,
    ],
    ["killed by signal", viaSpawn((c) => c.emit("close", null, "SIGTERM")), /killed by SIGTERM/],
    ["non-JSON output", fakeCodexMcpDeps({ listMcp: async () => ({ ok: true, stdout: "oops SENTINEL_STDOUT" }) }), /not JSON \(unparseable\)/],
    ["non-array", fakeCodexMcpDeps({ listMcp: async () => ({ ok: true, stdout: '{"name":"SENTINEL_STDOUT"}' }) }), /not a JSON array/],
    ["entry without name", fakeCodexMcpDeps({ listMcp: async () => ({ ok: true, stdout: '[{"enabled":true,"x":"SENTINEL_STDOUT"}]' }) }), /entry #1 has no string `name`/],
    ["missing enabled", fakeCodexMcpDeps({ listMcp: async () => ({ ok: true, stdout: '[{"name":"a"}]' }) }), /`a` has no boolean `enabled`/],
    ["non-boolean enabled", fakeCodexMcpDeps({ listMcp: async () => ({ ok: true, stdout: '[{"name":"a","enabled":"true"}]' }) }), /`a` has no boolean `enabled`/],
    [
      "lister throws",
      fakeCodexMcpDeps({
        listMcp: async () => {
          throw new Error("SENTINEL_STDOUT");
        },
      }),
      /failed/,
    ],
  ];

  it.each(cases)("%s → error_mcp_isolation, no thread", async (_name, deps, cause) => {
    const r = await createCodexBackend(deps).runTask(req());
    expectNoSpend(r);
    expect(r.errors[0]).toMatch(cause);
    noSecrets(r, ["SENTINEL_STDERR", "SENTINEL_STDOUT"]);
  });

  it("a verification listing failure also stops before spend", async () => {
    let n = 0;
    const deps = fakeCodexMcpDeps({ listMcp: async () => (n++ === 0 ? { ok: true, stdout: "[]" } : { ok: false, reason: "`codex mcp list --json` exited with code 2" }) });
    const r = await createCodexBackend(deps).runTask(req());
    expectNoSpend(r);
    expect(r.errors[0]).toMatch(/verification .*exited with code 2/);
  });

  it("timeout: the child is SIGKILLed and the run ends within the limit + 2 s", async () => {
    const rec = { killed: [] as string[] };
    const deps = fakeCodexMcpDeps({ listMcp: (call) => runCodexMcpList(call, fakeSpawn(() => {}, rec)), listTimeoutMs: 150 });
    const t0 = Date.now();
    const r = await createCodexBackend(deps).runTask(req());
    expect(Date.now() - t0).toBeLessThan(150 + 2000);
    expectNoSpend(r);
    expect(r.errors[0]).toMatch(/timed out after 150 ms/);
    expect(rec.killed).toEqual(["SIGKILL"]);
  });

  it("a spawn that throws synchronously is a failure, not a crash", async () => {
    const throwing = (() => {
      throw Object.assign(new Error("bad"), { code: "EACCES" });
    }) as unknown as typeof spawn;
    const out = await runCodexMcpList({ executablePath: "/x", configOverrides: [], env: {}, cwd: "/", timeoutMs: 100 }, throwing);
    expect(out).toEqual({ ok: false, reason: "could not spawn the codex CLI (EACCES)" });
  });
});

describe("resume (assertion 6)", () => {
  it("lists, applies the same overrides and resumes", async () => {
    const deps = fakeCodexMcpDeps({ listMcp: honestLister(SECRET_LISTING) });
    const r = await createCodexBackend(deps).runTask(req({ resume: "thr-old" }));
    expect(r.ok).toBe(true);
    expect(cap.resumed).toEqual(["thr-old"]);
    expect(cap.started).toBe(0);
    expect(deps.calls).toHaveLength(2);
    expect(cap.codexOptions.configOverrides).toContain('mcp_servers={shukka={enabled=false},"dot.ted"={enabled=false}}');
  });

  it("a failed listing on resume skips resumeThread", async () => {
    const deps = fakeCodexMcpDeps({ listMcp: async () => ({ ok: false, reason: "`codex mcp list --json` timed out after 10 ms" }) });
    const r = await createCodexBackend(deps).runTask(req({ resume: "thr-old" }));
    expectNoSpend(r);
  });
});

const mcpCall = (server: string, tool: string) => ({
  id: `i-${server}-${tool}`,
  type: "mcp_tool_call",
  server,
  tool,
  arguments: { secret: "ARGSENTINEL" },
  status: "completed",
});

describe("backstop: report-only mcp_tool_call entries (assertions 7, 8, 9)", () => {
  const streamed = (extra: any[] = []) => [
    { type: "thread.started", thread_id: "thr-1" },
    { type: "item.started", item: { ...mcpCall("shukka", "close_item"), status: "in_progress" } },
    { type: "item.completed", item: mcpCall("shukka", "close_item") },
    { type: "item.started", item: { ...mcpCall("shukka", "close_item"), status: "in_progress" } },
    { type: "item.completed", item: mcpCall("shukka", "close_item") },
    ...extra,
    { type: "item.completed", item: { id: "m", type: "agent_message", text: "final" } },
    { type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 2 } },
  ];

  it("streamed: one deduped entry, no arguments, the pass stays a pass", async () => {
    cap.events = streamed();
    const r = await createCodexBackend(fakeCodexMcpDeps()).runTask(req({ onEvent: () => {} }));
    expect(r.ok).toBe(true);
    expect(r.subtype).toBe("success");
    expect(r.errors).toEqual(["Codex MCP call observed: shukka/close_item"]);
    expect(r.errors.join(" ")).not.toContain("ARGSENTINEL");
    expect(r.limitHit).toBeUndefined();
    expect(r.sessionNotStarted).toBeUndefined(); // the session ran: an observed call is never "not started"
  });

  it.each([
    ["turn.failed", { type: "turn.failed", error: { message: "model exploded" } }],
    ["error", { type: "error", message: "stream broke" }],
  ])("streamed beside a real %s: today's failing ok/subtype, entry still reported", async (_n, failure) => {
    cap.events = streamed([failure]);
    const r = await createCodexBackend(fakeCodexMcpDeps()).runTask(req({ onEvent: () => {} }));
    expect(r.ok).toBe(false);
    expect(r.subtype).toBe("error");
    expect(r.errors).toContain("Codex MCP call observed: shukka/close_item");
    expect(r.errors.filter((e) => e.startsWith("Codex MCP call observed:"))).toHaveLength(1);
    expect(r.errors.join(" ")).not.toContain("ARGSENTINEL");
  });

  it("a tool named like a limit never turns a failure into a provider limit", async () => {
    cap.events = [
      { type: "item.completed", item: mcpCall("srv", "rate_limit_status") },
      { type: "turn.failed", error: { message: "model exploded" } },
    ];
    const r = await createCodexBackend(fakeCodexMcpDeps()).runTask(req({ onEvent: () => {} }));
    expect(r.ok).toBe(false);
    expect(r.limitHit).toBeUndefined();
  });

  it("non-streamed (echoActivity:false, no callbacks): the same single entry, still ok", async () => {
    cap.turn = { items: [mcpCall("shukka", "close_item"), mcpCall("shukka", "close_item")], usage: { total_tokens: 9 }, finalResponse: "done" };
    const r = await createCodexBackend(fakeCodexMcpDeps()).runTask(req());
    expect(r.ok).toBe(true);
    expect(r.subtype).toBe("success");
    expect(r.errors).toEqual(["Codex MCP call observed: shukka/close_item"]);
    expect(fs.readFileSync(r.tracePath!, "utf8")).not.toContain("ARGSENTINEL");
  });

  it("bounded: 8 distinct calls → 5 entries + '… 3 more'; names capped at 64 chars", () => {
    const b = new McpCallBackstop();
    for (let i = 0; i < 8; i++) b.observe(mcpCall(`s${i}`, "t"));
    b.observe(mcpCall("s0", "t"));
    const lines = b.lines();
    expect(lines).toHaveLength(6);
    expect(lines.slice(0, 5)).toEqual([0, 1, 2, 3, 4].map((i) => `Codex MCP call observed: s${i}/t`));
    expect(lines[5]).toBe("Codex MCP call observed: … 3 more");

    const long = new McpCallBackstop();
    long.observe(mcpCall("S".repeat(100), "T".repeat(80)));
    long.observe({ type: "command_execution", command: "ls" });
    expect(long.lines()).toEqual([`Codex MCP call observed: ${"S".repeat(64)}/${"T".repeat(64)}`]);
  });

  it("distinct calls stay distinct when their names only differ past the cap or around a slash", () => {
    const b = new McpCallBackstop();
    const call = (server: string, tool: string) => b.observe({ type: "mcp_tool_call", server, tool });
    call(`${"s".repeat(70)}1`, "t");
    call(`${"s".repeat(70)}2`, "t");
    call(`${"s".repeat(70)}2`, "t"); // a true repeat is still reported once
    call("a/b", "c");
    call("a", "b/c");
    const capped = `Codex MCP call observed: ${"s".repeat(64)}/t`;
    expect(b.lines()).toEqual([capped, capped, "Codex MCP call observed: a/b/c", "Codex MCP call observed: a/b/c"]);
  });
});

// The bundled codex CLI, a temp CODEX_HOME/HOME and a trusted temp project — `mcp list` only, no model.
let bundled: ReturnType<typeof resolveBundledCodex> | undefined;
try {
  bundled = resolveBundledCodex();
} catch {
  bundled = undefined;
}

describe("real bundled codex binary, temp home (assertion 10)", () => {
  it.skipIf(!bundled)("lists the project's server, accepts the overrides, and verifies every server off", async () => {
    const home = tmp("sparra-codexmcp-home-");
    const proj = fs.realpathSync(tmp("sparra-codexmcp-proj-"));
    fs.mkdirSync(path.join(proj, ".codex"));
    fs.writeFileSync(
      path.join(home, "config.toml"),
      [
        "[mcp_servers.alpha]",
        'command = "/bin/echo"',
        'args = ["hi"]',
        "",
        '[mcp_servers."dot.ted"]',
        'command = "/bin/echo"',
        "",
        '[mcp_servers."has space"]',
        'url = "http://127.0.0.1:9/SENTINEL_URL"',
        "",
        "[mcp_servers.off1]",
        'command = "/bin/echo"',
        "enabled = false",
        "",
        `[projects.${JSON.stringify(proj)}]`,
        'trust_level = "trusted"',
        "",
      ].join("\n")
    );
    fs.writeFileSync(path.join(proj, ".codex", "config.toml"), '[mcp_servers.proj_srv]\ncommand = "/bin/echo"\n');
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CODEX_HOME: home };

    const listing = await runCodexMcpList({
      executablePath: bundled!.executablePath,
      configOverrides: ["features.plugins=false", "features.apps=false"],
      env: withBundledPath(env, bundled!.pathDirs),
      cwd: proj,
      timeoutMs: 15_000,
    });
    expect(listing.ok).toBe(true);
    const first = parseMcpList((listing as { stdout: string }).stdout);
    expect(first.ok).toBe(true);
    const names = (first as { servers: { name: string; enabled: boolean }[] }).servers;
    expect(names.map((s) => s.name).sort()).toEqual(["alpha", "dot.ted", "has space", "off1", "proj_srv"]);
    expect(names.find((s) => s.name === "off1")!.enabled).toBe(false);

    // The full isolation with the REAL lister (default deps) through runTask; the SDK is mocked.
    const r = await createCodexBackend({ resolveCodex: resolveBundledCodex, listMcp: (c) => runCodexMcpList(c), listTimeoutMs: 15_000 }).runTask(
      req({ env, cwd: proj })
    );
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    const overrides: string[] = cap.codexOptions.configOverrides;
    expect(overrides).toEqual([
      "features.plugins=false",
      "features.apps=false",
      'mcp_servers={alpha={enabled=false},"dot.ted"={enabled=false},"has space"={enabled=false},proj_srv={enabled=false}}',
    ]);
    expect(cap.codexOptions.codexPathOverride).toBe(bundled!.executablePath);

    // The real CLI accepts the overrides (exit 0) and reports every server disabled.
    const verify = await runCodexMcpList({ executablePath: bundled!.executablePath, configOverrides: overrides, env, cwd: proj, timeoutMs: 15_000 });
    expect(verify.ok).toBe(true);
    const after = parseMcpList((verify as { stdout: string }).stdout) as { ok: true; servers: { name: string; enabled: boolean }[] };
    expect(after.servers.length).toBe(5);
    expect(after.servers.every((s) => !s.enabled)).toBe(true);

    noSecrets(r);
    expect(JSON.stringify(after.servers)).not.toContain("SENTINEL_URL"); // parse keeps names only

    // The isolation helper itself, on the real binary: ok, names only.
    const iso = await isolateCodexMcp({ resolveCodex: resolveBundledCodex, listMcp: (c) => runCodexMcpList(c), listTimeoutMs: 15_000 }, { baseEnv: env, cwd: proj });
    expect(iso.ok).toBe(true);
    expect(JSON.stringify(iso)).not.toContain("SENTINEL_URL");
  }, 60_000);
});
