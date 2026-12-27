// A small relay between the application and PostgreSQL that counts SQL statements.
// It adds time to every statement, so it is never in the way of a timed run.
import net from "node:net";

const UNTYPED = new Set([80877103, 80877104]); // "may I use SSL / GSS?", asked before the start-up message

export async function startWireCounter({ host, port }) {
  const counts = new Map();
  let total = 0;
  const note = (sql) => {
    total += 1;
    const key = sql.replace(/\s+/g, " ").trim().slice(0, 300);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  const sockets = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect({ host, port });
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.setNoDelay(true);
      s.on("error", () => { client.destroy(); upstream.destroy(); });
      s.on("close", () => { sockets.delete(s); client.destroy(); upstream.destroy(); });
    }
    upstream.pipe(client);
    const statements = new Map();
    const portals = new Map();
    let buffer = Buffer.alloc(0);
    let started = false;
    client.on("data", (chunk) => {
      upstream.write(chunk);
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        const head = started ? 1 : 0;
        if (buffer.length < head + 4) return;
        const size = buffer.readInt32BE(head) + head;
        if (buffer.length < size) return;
        const body = buffer.subarray(head + 4, size);
        const type = started ? String.fromCharCode(buffer[0]) : "";
        if (!started) started = !UNTYPED.has(body.readInt32BE(0));
        else read(type, body);
        buffer = buffer.subarray(size);
      }
    });
    function read(type, body) {
      const text = (from) => { const end = body.indexOf(0, from); return [body.toString("utf8", from, end), end + 1]; };
      if (type === "Q") note(text(0)[0]);
      else if (type === "P") { const [name, next] = text(0); statements.set(name, text(next)[0]); }
      else if (type === "B") { const [portal, next] = text(0); portals.set(portal, text(next)[0]); }
      else if (type === "E") note(statements.get(portals.get(text(0)[0])) ?? "unknown");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    total: () => total,
    reset() { total = 0; counts.clear(); },
    byStatement: () => Object.fromEntries([...counts].sort((a, b) => b[1] - a[1])),
    async close() { for (const s of sockets) s.destroy(); await new Promise((resolve) => server.close(resolve)); },
  };
}
