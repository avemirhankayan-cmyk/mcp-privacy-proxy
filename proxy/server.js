/**
 * MCP Privacy Proxy
 * Purpose Limitation Enforcement Layer for MCP Tool Calls
 * 
 * Architecture:
 *   Claude → [this proxy :3000] → [real MCP server]
 * 
 * Every tool call is intercepted, logged, and held for
 * human approval before being forwarded.
 */

const http = require("http");
const https = require("https");
const url = require("url");
const crypto = require("crypto");
const fs = require("fs");

// ── Config ────────────────────────────────────────────────
const PROXY_PORT = 3000;
const UI_PORT = 3001;

// Set your real MCP server target here
const MCP_TARGET = process.env.MCP_TARGET || "http://localhost:4000";

// In-memory store for pending approvals
const pending = new Map();   // id → { resolve, reject, request }
const auditLog = [];

// ── Helpers ───────────────────────────────────────────────
function generateId() {
  return crypto.randomBytes(6).toString("hex");
}

function logAudit(entry) {
  const record = {
    timestamp: new Date().toISOString(),
    ...entry,
  };
  auditLog.push(record);
  // Keep last 500 entries in memory
  if (auditLog.length > 500) auditLog.shift();
  console.log(`[AUDIT] ${record.timestamp} | ${entry.decision?.toUpperCase() || "PENDING"} | ${entry.toolName} | ${entry.id}`);
}

function extractToolInfo(body) {
  try {
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    // MCP JSON-RPC format
    if (parsed.method === "tools/call") {
      return {
        toolName: parsed.params?.name || "unknown",
        parameters: parsed.params?.arguments || {},
        method: parsed.method,
        raw: parsed,
      };
    }
    // Also surface tools/list so user sees what's available
    return {
      toolName: parsed.method || "unknown",
      parameters: parsed.params || {},
      method: parsed.method,
      raw: parsed,
    };
  } catch {
    return { toolName: "unparseable", parameters: {}, method: null, raw: body };
  }
}

function buildDataScopeSummary(toolName, parameters) {
  // Human-readable summary of what data will be accessed
  const summaries = {
    "web_search": `Will search the web for: "${parameters.query || parameters.q || JSON.stringify(parameters)}"`,
    "read_file": `Will read file: ${parameters.path || parameters.file || "unknown path"}`,
    "write_file": `Will write to file: ${parameters.path || parameters.file || "unknown path"}`,
    "list_files": `Will list files in: ${parameters.path || parameters.directory || "."}`,
    "execute_code": `Will execute code: ${String(parameters.code || "").slice(0, 120)}...`,
    "send_email": `Will send email to: ${parameters.to || "unknown recipient"}`,
    "read_email": `Will access emails${parameters.query ? ` matching: "${parameters.query}"` : ""}`,
    "calendar_read": `Will read calendar events${parameters.timeMin ? ` from ${parameters.timeMin}` : ""}`,
    "database_query": `Will query database: ${String(parameters.query || "").slice(0, 120)}`,
  };
  return summaries[toolName] || `Will call "${toolName}" with: ${JSON.stringify(parameters).slice(0, 200)}`;
}

// ── Proxy Server ──────────────────────────────────────────
const proxyServer = http.createServer((req, res) => {
  let body = "";

  req.on("data", chunk => { body += chunk; });

  req.on("end", () => {
    const toolInfo = extractToolInfo(body);
    const isTriggerMethod = ["tools/call"].includes(toolInfo.method);

    // Only intercept actual tool calls; pass everything else through
    if (!isTriggerMethod) {
      return forward(req, body, res);
    }

    const id = generateId();
    const dataSummary = buildDataScopeSummary(toolInfo.toolName, toolInfo.parameters);

    logAudit({ id, toolName: toolInfo.toolName, parameters: toolInfo.parameters, dataSummary, decision: null });

    // Hold this request until approved/denied
    const timeout = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        logAudit({ id, toolName: toolInfo.toolName, parameters: toolInfo.parameters, dataSummary, decision: "timeout" });
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32600, message: "Tool call denied: approval timeout (30s)" },
          id: toolInfo.raw?.id || null,
        }));
      }
    }, 30000); // 30 second timeout

    pending.set(id, {
      resolve: () => {
        clearTimeout(timeout);
        pending.delete(id);
        logAudit({ id, toolName: toolInfo.toolName, parameters: toolInfo.parameters, dataSummary, decision: "approved" });
        forward(req, body, res);
      },
      reject: () => {
        clearTimeout(timeout);
        pending.delete(id);
        logAudit({ id, toolName: toolInfo.toolName, parameters: toolInfo.parameters, dataSummary, decision: "denied" });
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32600, message: "Tool call denied by user (purpose limitation enforcement)" },
          id: toolInfo.raw?.id || null,
        }));
      },
      info: { id, toolName: toolInfo.toolName, parameters: toolInfo.parameters, dataSummary, timestamp: new Date().toISOString() },
    });

    console.log(`[PROXY] Intercepted tool call: ${toolInfo.toolName} | id: ${id} | awaiting approval...`);
  });
});

function forward(req, body, res) {
  const target = url.parse(MCP_TARGET);
  const options = {
    hostname: target.hostname,
    port: target.port || (target.protocol === "https:" ? 443 : 80),
    path: req.url,
    method: req.method,
    headers: { ...req.headers, host: target.host },
  };

  const lib = target.protocol === "https:" ? https : http;
  const proxyReq = lib.request(options, proxyRes => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on("error", err => {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Proxy upstream error", detail: err.message }));
  });

  proxyReq.write(body);
  proxyReq.end();
}

// ── UI / Control API Server ───────────────────────────────
const uiServer = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);

  // CORS for local dev
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  // API: list pending
  if (parsed.pathname === "/api/pending" && req.method === "GET") {
    const list = Array.from(pending.values()).map(p => p.info);
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(list));
  }

  // API: approve
  if (parsed.pathname === "/api/approve" && req.method === "POST") {
    const id = parsed.query.id;
    if (pending.has(id)) {
      pending.get(id).resolve();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "approved", id }));
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Not found or already resolved" }));
  }

  // API: deny
  if (parsed.pathname === "/api/deny" && req.method === "POST") {
    const id = parsed.query.id;
    if (pending.has(id)) {
      pending.get(id).reject();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "denied", id }));
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Not found or already resolved" }));
  }

  // API: audit log
  if (parsed.pathname === "/api/audit" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify([...auditLog].reverse()));
  }

  // Serve UI
  if (parsed.pathname === "/" || parsed.pathname === "/index.html") {
    const uiPath = `${__dirname}/../ui/index.html`;
    if (fs.existsSync(uiPath)) {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end(fs.readFileSync(uiPath));
    }
  }

  res.writeHead(404);
  res.end("Not found");
});

// ── Start ─────────────────────────────────────────────────
proxyServer.listen(PROXY_PORT, () => {
  console.log(`\n╔══════════════════════════════════════════╗`);
  console.log(`║     MCP Privacy Proxy — Running          ║`);
  console.log(`╠══════════════════════════════════════════╣`);
  console.log(`║  Proxy:   http://localhost:${PROXY_PORT}           ║`);
  console.log(`║  UI:      http://localhost:${UI_PORT}           ║`);
  console.log(`║  Target:  ${MCP_TARGET.padEnd(30)} ║`);
  console.log(`╚══════════════════════════════════════════╝\n`);
  console.log(`Point your MCP client at http://localhost:${PROXY_PORT}`);
  console.log(`Open http://localhost:${UI_PORT} to approve/deny tool calls\n`);
});

uiServer.listen(UI_PORT);
