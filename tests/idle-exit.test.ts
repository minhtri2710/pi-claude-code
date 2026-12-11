import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const FAKE_CLAUDE = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
writeFileSync(process.env.FAKE_CLAUDE_PID_FILE, String(process.pid));
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const events = [
    {type: "message_start", message: {id: "m_idle", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
    {type: "content_block_delta", index: 0, delta: {type: "text_delta", text: "ok"}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "end_turn"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  const message = {id: "m_idle", role: "assistant", content: [{type: "text", text: "ok"}], stop_reason: "end_turn", usage};
  console.log(JSON.stringify({type: "assistant", message}));
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage}));
}
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

test("an idle retained Claude process does not keep Pi alive and dies with it", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-idle-"));
  const executable = join(root, "fake-claude.mjs");
  const pidFile = join(root, "claude.pid");
  const workerTmp = join(root, "tmp");
  const script = join(root, "run.ts");
  await writeFile(executable, FAKE_CLAUDE, "utf8");
  await chmod(executable, 0o755);
  // Leaves the session's process retained and never closes it, as pi -p does.
  await writeFile(
    script,
    `import { mkdirSync } from "node:fs";
import { cachedClaudeProcessCount, runClaudeRequest } from ${JSON.stringify(new URL("../src/claude-cli.ts", import.meta.url).href)};
mkdirSync(process.env.TMPDIR!, { recursive: true });
const output = await runClaudeRequest({
  model: "claude-opus-5-5",
  systemPrompt: "system",
  frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
  manifest: [],
  extraBody: {},
  env: { PI_CLAUDE_CODE_COMMAND: ${JSON.stringify(executable)}, FAKE_CLAUDE_PID_FILE: ${JSON.stringify(pidFile)} },
  timeoutMs: 5_000,
  sessionId: "idle-session",
} as never);
if (output.message.content[0]?.type !== "text" || cachedClaudeProcessCount() !== 1) throw new Error("not retained");
`,
    "utf8",
  );

  try {
    const started = Date.now();
    const child = spawn(process.execPath, ["--experimental-transform-types", script], {
      env: { ...process.env, TMPDIR: workerTmp },
      stdio: ["ignore", "inherit", "inherit"],
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Pi stayed alive while the retained Claude process sat idle"));
      }, 10_000);
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 10_000);

    const pid = Number(await readFile(pidFile, "utf8"));
    const deadline = Date.now() + 2_000;
    while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alive(pid), false, "retained Claude process outlived Pi");
    assert.deepEqual(
      (await readdir(workerTmp)).filter((name) => name.startsWith("pi-claude-code-")),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
