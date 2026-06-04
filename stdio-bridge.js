const http = require("http");
const { spawn } = require("child_process");

const ALLOWED_DIR = "/Users/emirhankayan/Documents";

const child = spawn("npx", [
  "-y", "@modelcontextprotocol/server-filesystem", ALLOWED_DIR
], { stdio: ["pipe", "pipe", "inherit"] });

let buffer = "";
const waiting = new Map();
let reqId = 0;

child.stdout.on("data", chunk => {
  buffer += chunk.toString();
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      const cb = waiting.get(msg.id);
      if (cb) { waiting.delete(msg.id); cb(msg); }
    } catch {}
  }
});

function callChild(body) {
  return new Promise((resolve, reject) => {
    const id = ++reqId;
    const msg = { ...body, id };
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify(msg) + "\n");
    setTimeout(() => { waiting.delete(id); reject(new Error("timeout")); }, 10000);
  });
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", c => body += c);
  req.on("end", async () => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const parsed = JSON.parse(body);
      const result = await callChild(parsed);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

server.listen(4000, () => console.log("[BRIDGE] Filesystem MCP bridge running on :4000"));
