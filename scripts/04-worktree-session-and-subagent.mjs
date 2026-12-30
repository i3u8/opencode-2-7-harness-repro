import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const BINS = {
  "v2.6.7": path.join(ROOT, "tools/v2.6.7/opencode"),
  "v2.7.0": path.join(ROOT, "tools/v2.7.0/opencode"),
};

let nextToolCall = null;
let mainTurns = [];

const mockServer = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    const msgs = body.messages || [];
    const lastText = JSON.stringify(msgs[msgs.length - 1] || "");
    const isTitleReq = lastText.includes("Reply with only the title") || !(body.tools && body.tools.length > 0);
    const writeStream = (delta, finish) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const id = "chatcmpl-mock-" + Date.now();
      res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created: 1700000000, model: "mock-model", choices: [{ index: 0, delta, finish_reason: null }] }) + "\n\n");
      res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created: 1700000000, model: "mock-model", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) + "\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    };
    if (isTitleReq) return writeStream({ role: "assistant", content: "Test Session" }, "stop");
    mainTurns.push({ tools: (body.tools || []).map((t) => t.function?.name || t.name), messages: msgs });
    if (mainTurns.length === 1 && nextToolCall) {
      return writeStream({
        role: "assistant",
        tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: { name: nextToolCall.name, arguments: JSON.stringify(nextToolCall.args) } }],
      }, "tool_calls");
    }
    return writeStream({ role: "assistant", content: "MOCK_DONE" }, "stop");
  });
});

await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
const mockPort = mockServer.address().port;

async function runCase({ ver, caseName, agent = "build", rootConfig = {}, toolCall = null }) {
  mainTurns = [];
  nextToolCall = toolCall;
  const base = path.join(ROOT, "tmp-hard", `${ver}-${caseName}`);
  fs.rmSync(base, { recursive: true, force: true });
  for (const sub of ["home", "config/opencode", "data", "state", "cache", "work"]) {
    fs.mkdirSync(path.join(base, sub), { recursive: true });
  }
  const cfg = {
    providers: {
      mock: {
        name: "Mock OpenAI",
        package: "@ai-sdk/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: "dummy-default-key" },
        models: { "mock-model": { name: "Mock Model", capabilities: { tools: true } } },
      },
    },
    model: "mock/mock-model",
    ...rootConfig,
  };
  fs.writeFileSync(path.join(base, "config/opencode/opencode.json"), JSON.stringify(cfg, null, 2));
  const env = {
    ...process.env,
    HOME: path.join(base, "home"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_STATE_HOME: path.join(base, "state"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  const args = ["run", "--standalone", "--format", "json", "-m", "mock/mock-model", "--agent", agent, "--auto", "run test"];
  const proc = await new Promise((resolve) => {
    const child = spawn(BINS[ver], args, { cwd: path.join(base, "work"), env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => { child.kill("SIGKILL"); resolve({ status: -1, stdout, stderr }); }, 20000);
    child.on("close", (code) => { clearTimeout(t); resolve({ status: code, stdout, stderr }); });
  });
  let toolResult = null;
  if (mainTurns[1]) {
    const tm = mainTurns[1].messages.find((m) => m.role === "tool");
    if (tm) toolResult = typeof tm.content === "string" ? tm.content : JSON.stringify(tm.content);
  }
  return { tools: mainTurns[0]?.tools || [], toolResult: toolResult ? toolResult.slice(0, 800) : null };
}

const results = { worktreeEditDeny: {}, sessionCreateExtDir: {} };

for (const ver of ["v2.6.7", "v2.7.0"]) {
  // 1. Custom agent with execute: deny AND edit: deny -> check if opencode_worktree_create is exposed
  const wt = await runCase({
    ver, caseName: "wt-edit-deny", agent: "readonly",
    rootConfig: {
      agents: {
        readonly: {
          mode: "primary",
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "execute", resource: "*", effect: "deny" },
            { action: "edit", resource: "*", effect: "deny" },
          ],
        },
      },
    },
  });
  results.worktreeEditDeny[ver] = {
    hasWorktreeCreate: wt.tools.includes("opencode_worktree_create"),
    hasWorktreeRemove: wt.tools.includes("opencode_worktree_remove"),
    hasWorktreeList: wt.tools.includes("opencode_worktree_list"),
  };

  // 2. opencode_session_create({ directory: "/tmp" }) under external_directory: deny
  const sc = await runCase({
    ver, caseName: "sess-extdir", agent: "noexec",
    rootConfig: {
      agents: {
        noexec: {
          mode: "primary",
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "execute", resource: "*", effect: "deny" },
            { action: "external_directory", resource: "*", effect: "deny" },
          ],
        },
      },
    },
    toolCall: { name: "opencode_session_create", args: { directory: "/tmp", title: "ext-test" } },
  });
  results.sessionCreateExtDir[ver] = sc.toolResult;
}

fs.writeFileSync(path.join(ROOT, "results/04-hardening.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
mockServer.close();
