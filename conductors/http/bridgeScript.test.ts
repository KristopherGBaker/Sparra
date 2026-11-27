/**
 * `conductors/http/bridgeScript.test.ts` — exercises `skills/sparra-bridge/scripts/bridge.sh` by
 * sourcing it under bash with a STUBBED `curl` that captures the request body / argv. No sockets, no
 * real bridge. Mirrors `packaging.test.ts`'s `spawnSync` discipline: if `bash`/`jq` aren't available
 * in the environment, the case is UN-RUN (returns), never a failure.
 *
 * The `conduct` / `resume` / `decide` subcommands went with `sparra conduct` (removed 2026-11-28):
 * they now hit the usage fallback (exit 2) and never call curl.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgeSh = path.resolve(here, "../../skills/sparra-bridge/scripts/bridge.sh");

/** Sourced-bash runner that returns the captured curl body + call flag by reading a temp file. */
function runBridgeCapture(snippet: string): { status: number; body: string; called: boolean; stderr: string } | null {
  const capture = path.join(process.env.TMPDIR ?? "/tmp", `bridge-curl-${process.pid}-${Math.random().toString(36).slice(2)}.out`);
  const script = `
set -u
export SPARRA_BRIDGE_URL="http://127.0.0.1:0"
export SPARRA_BRIDGE_TOKEN="tok"
CAP="${capture}"
: > "$CAP"
curl() {
  echo CALLED >> "$CAP"
  local prev=""
  for a in "$@"; do
    if [ "$prev" = "-d" ]; then printf 'BODY %s\\n' "$a" >> "$CAP"; fi
    prev="$a"
  done
  echo '{"jobId":"j"}'
  return 0
}
source "$BRIDGE_SH"
${snippet}
rc=$?
cat "$CAP"
rm -f "$CAP"
exit $rc
`;
  const res = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, BRIDGE_SH: bridgeSh } });
  if (res.error) return null; // no bash — UN-RUN
  const out = `${res.stdout ?? ""}`;
  const called = out.includes("CALLED");
  const bodyLine = out.split("\n").find((l) => l.startsWith("BODY "));
  const body = bodyLine ? bodyLine.slice("BODY ".length) : "";
  return { status: res.status ?? -1, body, called, stderr: `${res.stderr ?? ""}` };
}

function hasJq(): boolean {
  const r = spawnSync("jq", ["--version"], { encoding: "utf8" });
  return !r.error;
}

/** Sourced-bash runner that captures the FULL curl argv (one `ARG <a>` line per arg) so a GET
 *  subcommand's request path + auth header can be asserted (no `-d` body to inspect). */
function runBridgeArgs(snippet: string): { status: number; args: string[]; called: boolean } | null {
  const capture = path.join(process.env.TMPDIR ?? "/tmp", `bridge-args-${process.pid}-${Math.random().toString(36).slice(2)}.out`);
  const script = `
set -u
export SPARRA_BRIDGE_URL="http://127.0.0.1:0"
export SPARRA_BRIDGE_TOKEN="tok"
CAP="${capture}"
: > "$CAP"
curl() {
  echo CALLED >> "$CAP"
  for a in "$@"; do printf 'ARG %s\\n' "$a" >> "$CAP"; done
  echo '[]'
  return 0
}
source "$BRIDGE_SH"
${snippet}
rc=$?
cat "$CAP"
rm -f "$CAP"
exit $rc
`;
  const res = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, BRIDGE_SH: bridgeSh } });
  if (res.error) return null; // no bash — UN-RUN
  const out = `${res.stdout ?? ""}`;
  const called = out.includes("CALLED");
  const args = out
    .split("\n")
    .filter((l) => l.startsWith("ARG "))
    .map((l) => l.slice("ARG ".length));
  return { status: res.status ?? -1, args, called };
}

describe("bridge.sh — subcommands", () => {
  it("`bridge build <root> <extra-json>` merges {root} with the extra fields", () => {
    if (!hasJq()) return; // jq unavailable — UN-RUN
    const r = runBridgeCapture(`bridge build /tmp/root '{"budget":5}' >/dev/null`);
    if (r === null) return; // bash unavailable — UN-RUN
    expect(r.status).toBe(0);
    expect(r.called).toBe(true);
    expect(JSON.parse(r.body)).toEqual({ root: "/tmp/root", budget: 5 });
  });

  it("the removed conduct/resume/decide subcommands hit the usage fallback and never call curl", () => {
    for (const snippet of [`bridge conduct /tmp/root "go"`, `bridge resume /tmp/root run-42`, `bridge decide job-1 1 finalize`]) {
      const r = runBridgeCapture(`${snippet} 2>/dev/null`);
      if (r === null) return;
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
    }
  });

  it("`bridge help` no longer names conduct, resume or decide", () => {
    // `help` isn't a real subcommand → hits the usage fallback (printed to stderr, exit 2). No curl.
    const r = runBridgeCapture(`bridge help`);
    if (r === null) return;
    expect(r.called).toBe(false);
    expect(r.stderr).not.toMatch(/\b(conduct|resume|decide)\b/);
  });

  it("`bridge jobs` issues a Bearer-authenticated GET /jobs (path + auth header)", () => {
    const r = runBridgeArgs(`bridge jobs >/dev/null`);
    if (r === null) return; // bash unavailable — UN-RUN
    expect(r.status).toBe(0);
    expect(r.called).toBe(true);
    // The request targets GET /jobs (the listing), NOT /jobs/:id.
    expect(r.args).toContain("http://127.0.0.1:0/jobs");
    expect(r.args).not.toContain("http://127.0.0.1:0/jobs/");
    // and carries the shared Bearer token.
    expect(r.args).toContain("Authorization: Bearer tok");
    // GET, not POST (no -X POST in the argv).
    const xIdx = r.args.indexOf("-X");
    expect(xIdx).toBe(-1);
  });

  it("`bridge job <id>` still targets GET /jobs/:id (existing subcommand unaffected)", () => {
    const r = runBridgeArgs(`bridge job job-42 >/dev/null`);
    if (r === null) return;
    expect(r.status).toBe(0);
    expect(r.called).toBe(true);
    expect(r.args).toContain("http://127.0.0.1:0/jobs/job-42");
    expect(r.args).toContain("Authorization: Bearer tok");
  });

  it("`bridge jobs` is named in the usage/help output (discoverable)", () => {
    const r = runBridgeCapture(`bridge help`);
    if (r === null) return;
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/\bjobs\b\s+GET \/jobs/);
  });
});
