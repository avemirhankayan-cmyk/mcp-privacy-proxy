# MCP Privacy Proxy

**Purpose limitation enforcement layer for MCP tool calls.**

Under GDPR Art. 4(2), *access* is processing — not just transmission. Every MCP tool call is a processing operation and requires a lawful basis within an authorized purpose. This proxy enforces that at the protocol level.

---

## Architecture

```
Claude (or any MCP client)
        ↓
  [mcp-privacy-proxy :3000]   ← intercepts every tools/call
        ↓ (on approval)
  [your real MCP server]
```

A lightweight approval UI runs on `:3001`. Every intercepted tool call is held until the user approves or denies it. Denials return a structured JSON-RPC error to the client. All decisions are logged.

---

## Quick Start

```bash
# Clone and install (no dependencies — pure Node.js)
git clone https://github.com/avemirhankayan-cmyk/mcp-privacy-proxy
cd mcp-privacy-proxy

# Point to your real MCP server
export MCP_TARGET=http://localhost:4000

# Start the proxy
node proxy/server.js
```

Then:
1. Point your MCP client at `http://localhost:3000` instead of your real server
2. Open `http://localhost:3001` in your browser
3. Every `tools/call` will pause for your approval before executing

---

## What Gets Intercepted

Only `tools/call` JSON-RPC methods are intercepted. All other MCP traffic (`tools/list`, `initialize`, etc.) is forwarded transparently.

For each intercepted call, the UI shows:
- **Tool name**
- **Human-readable data access summary** (what data will be read/written)
- **Raw parameters** (exact payload)
- **Legal note** referencing GDPR Art. 4(2) purpose limitation

---

## Approval Flow

```
Tool call arrives → Intercepted → Displayed in UI → 
  User approves → Forwarded to real MCP server → Response returned
  User denies  → JSON-RPC error returned to client
  30s timeout  → Automatic denial + log entry
```

---

## Audit Log

All decisions (approved, denied, timeout) are logged in memory with:
- Timestamp
- Tool name
- Parameters
- Decision
- Request ID

The last 500 entries are retained in memory. The UI displays the 40 most recent.

---

## Legal Framing

This tool operationalizes two core data protection principles:

1. **Purpose limitation** (GDPR Art. 5(1)(b)): Data may only be processed for specified, explicit, and legitimate purposes. The confirmation step forces the user to verify each tool call falls within the authorized purpose before execution.

2. **Access = processing** (GDPR Art. 4(2)): The definition of processing includes collection, recording, organization, structuring, storage, retrieval, consultation — "consultation" covers a read operation. The lawfulness requirement applies at access, not just at egress.

---

## Extending

**Add custom tool summaries** in `proxy/server.js` → `buildDataScopeSummary()`. The function maps tool names to human-readable descriptions of what data they access.

**Persist the audit log** by replacing the in-memory array with a SQLite write or a simple append to a JSONL file.

**Add MCP server authentication** by forwarding `Authorization` headers from the original request (already handled via `req.headers` passthrough).

---

## Roadmap

- [ ] Per-tool-type allow/deny rules (always allow `tools/list`, always deny `send_email`)
- [ ] Persistent audit log (SQLite)
- [ ] Slack/email notification on intercepted calls
- [ ] Purpose scope tagging (user defines authorized purposes per session)
- [ ] Export audit log as CSV for regulatory evidence

---

*Built as part of research into purpose limitation enforcement in agentic AI systems.*
*GitHub: github.com/avemirhankayan-cmyk*
