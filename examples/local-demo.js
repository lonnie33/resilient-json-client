import { createServer } from "node:http";
import { once } from "node:events";
import { getJson } from "../src/index.js";

let attempts = 0;
const server = createServer((_request, response) => {
  attempts++;
  response.writeHead(attempts < 3 ? 503 : 200, { "content-type": "application/json" });
  response.end(JSON.stringify(attempts < 3 ? { error: "temporarily busy" } : { status: "ready" }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const data = await getJson(`http://127.0.0.1:${server.address().port}/`, { baseDelayMs: 10 });
  console.log(JSON.stringify({ attempts, data }, null, 2));
} finally {
  server.closeAllConnections();
  server.close();
}
