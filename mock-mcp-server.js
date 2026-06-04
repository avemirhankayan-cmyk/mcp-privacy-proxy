const http = require("http");

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const parsed = JSON.parse(body || "{}");
    let result;
    if (parsed.method === "tools/list") {
      result = { jsonrpc: "2.0", id: parsed.id, result: { tools: [
        { name: "web_search", description: "Search the web", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
        { name: "read_email", description: "Read emails", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
        { name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
      ]}};
    } else if (parsed.method === "tools/call") {
      result = { jsonrpc: "2.0", id: parsed.id, result: { content: [{ type: "text", text: `Mock result for: ${parsed.params?.name}` }] } };
    } else {
      result = { jsonrpc: "2.0", id: parsed.id, result: {} };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  });
});

server.listen(4000, () => console.log("[MOCK MCP] Running on :4000"));
