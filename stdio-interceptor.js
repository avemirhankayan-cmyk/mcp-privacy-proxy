#!/usr/bin/env node

const { spawn } = require("child_process");
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");

const UI_PORT = 3001;
const APPROVAL_TIMEOUT = 60000;

const pending = new Map();
const auditLog = [];

function generateId() { return crypto.randomBytes(6).toString("hex"); }
function log(msg) { fs.appendFileSync("/tmp/mcp-interceptor.log", `${new Date().toISOString()} ${msg}\n`); }

function buildDataScopeSummary(toolName, parameters) {
  const summaries = {
    "read_file": `Will read file: ${parameters.path}`,
    "write_file": `Will write to file: ${parameters.path}`,
    "list_directory": `Will list directory: ${parameters.path}`,
    "create_directory": `Will create directory: ${parameters.path}`,
    "delete_file": `Will DELETE file: ${parameters.path}`,
    "move_file": `Will move: ${parameters.source} → ${parameters.destination}`,
    "search_files": `Will search in: ${parameters.path} for "${parameters.pattern}"`,
    "get_file_info": `Will get metadata for: ${parameters.path}`,
  };
  return summaries[toolName] || `Will call "${toolName}" with: ${JSON.stringify(parameters).slice(0, 200)}`;
}

// Pass ALL args from Claude Desktop straight to the real MCP server
const args = ["-y", "@modelcontextprotocol/server-filesystem", ...process.argv.slice(2)];

// If no args passed, default to home directory
if (process.argv.slice(2).length === 0) {
  args.push("/Users/emirhankayan");
}

log(`[START] Spawning filesystem MCP with args: ${JSON.stringify(args)}`);

const realMCP = spawn("npx", args, { stdio: ["pipe", "pipe", "pipe"] });
realMCP.stderr.on("data", d => log(`[MCP STDERR] ${d.toString().trim()}`));
realMCP.on("exit", code => { log(`[MCP] exited ${code}`); process.exit(code || 0); });

let fromClaudeBuffer = "";
let fromMCPBuffer = "";

process.stdin.on("data", chunk => {
  fromClaudeBuffer += chunk.toString();
  const lines = fromClaudeBuffer.split("\n");
  fromClaudeBuffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    try { handleFromClaude(JSON.parse(line)); } catch (e) { log(`[PARSE ERROR] ${e.message}`); }
  }
});

realMCP.stdout.on("data", chunk => {
  fromMCPBuffer += chunk.toString();
  const lines = fromMCPBuffer.split("\n");
  fromMCPBuffer = lines.pop();
  for (const line of lines) { if (line.trim()) process.stdout.write(line + "\n"); }
});

function sendToClaude(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }
function sendToMCP(msg) { realMCP.stdin.write(JSON.stringify(msg) + "\n"); }

function handleFromClaude(msg) {
  log(`[FROM CLAUDE] method:${msg.method || "response"} id:${msg.id}`);
  if (msg.method === "tools/call") { interceptToolCall(msg); } else { sendToMCP(msg); }
}

function interceptToolCall(msg) {
  const id = generateId();
  const toolName = msg.params?.name || "unknown";
  const parameters = msg.params?.arguments || {};
  const dataSummary = buildDataScopeSummary(toolName, parameters);
  log(`[INTERCEPT] ${toolName} | id:${id}`);

  const auditEntry = { id, toolName, parameters, dataSummary, timestamp: new Date().toISOString(), decision: null };
  auditLog.unshift(auditEntry);
  if (auditLog.length > 200) auditLog.pop();

  const timeout = setTimeout(() => {
    if (pending.has(id)) {
      pending.delete(id);
      auditEntry.decision = "timeout";
      sendToClaude({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Tool call denied: approval timeout (60s)" } });
    }
  }, APPROVAL_TIMEOUT);

  pending.set(id, {
    approve: () => { clearTimeout(timeout); pending.delete(id); auditEntry.decision = "approved"; log(`[APPROVED] ${toolName}`); sendToMCP(msg); },
    deny: () => { clearTimeout(timeout); pending.delete(id); auditEntry.decision = "denied"; log(`[DENIED] ${toolName}`); sendToClaude({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Tool call denied by user (purpose limitation — GDPR Art. 4(2))" } }); },
    info: { id, toolName, parameters, dataSummary, timestamp: auditEntry.timestamp }
  });
}

const uiServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${UI_PORT}`);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  if (url.pathname === "/api/pending" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(Array.from(pending.values()).map(p => p.info)));
  }
  if (url.pathname === "/api/approve" && req.method === "POST") {
    const id = url.searchParams.get("id");
    if (pending.has(id)) { pending.get(id).approve(); res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ status: "approved", id })); }
    res.writeHead(404); return res.end(JSON.stringify({ error: "Not found" }));
  }
  if (url.pathname === "/api/deny" && req.method === "POST") {
    const id = url.searchParams.get("id");
    if (pending.has(id)) { pending.get(id).deny(); res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ status: "denied", id })); }
    res.writeHead(404); return res.end(JSON.stringify({ error: "Not found" }));
  }
  if (url.pathname === "/api/audit" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(auditLog));
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    const uiPath = `${__dirname}/ui/index.html`;
    if (fs.existsSync(uiPath)) { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(fs.readFileSync(uiPath)); }
  }
  res.writeHead(404); res.end("Not found");
});

uiServer.listen(UI_PORT, () => log(`[UI] Running on :${UI_PORT}`));
uiServer.on("error", err => { if (err.code === "EADDRINUSE") log(`[UI] Port ${UI_PORT} in use — skipped`); });

process.on("exit", () => realMCP.kill());
process.on("SIGTERM", () => { realMCP.kill(); process.exit(0); });
process.on("SIGINT", () => { realMCP.kill(); process.exit(0); });
