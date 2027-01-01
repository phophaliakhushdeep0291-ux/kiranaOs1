// A proxy between Prisma and PostgreSQL that counts what really crosses the connection:
// statements, rows and bytes. It can also ask for the plan of a matching statement: just before
// Prisma's own request it sends EXPLAIN (ANALYZE, BUFFERS) with the same statement and the same
// values on the same connection, and keeps the answer to itself.
//
// Used for counting only. Timed runs connect directly.
import net from "node:net";

const text = (buffer, start) => buffer.toString("utf8", start, buffer.indexOf(0, start));
const message = (type, ...parts) => {
  const body = Buffer.concat(parts); const head = Buffer.alloc(5);
  head.write(type); head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const zero = Buffer.alloc(2);

/** EXPLAIN for the statement `parse` prepared, with the values in `bind`, asking for text back. */
function explainMessages(parse, bind) {
  const values = 5 + Buffer.byteLength(text(bind, 5)) + 1 + Buffer.byteLength(parse.name) + 1;
  let at = values + 2 + 2 * bind.readInt16BE(values);
  const count = bind.readInt16BE(at); at += 2;
  for (let i = 0; i < count; i += 1) at += 4 + Math.max(0, bind.readInt32BE(at));
  return Buffer.concat([
    message("P", Buffer.from(`lc\0EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${parse.sql}\0`), parse.types),
    message("B", Buffer.from("\0lc\0"), bind.subarray(values, at), zero),
    message("E", Buffer.from("\0"), zero, zero), message("C", Buffer.from("Slc\0")), message("S"),
  ]);
}

export function statementKind(sql) {
  if (/^\s*(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION)/i.test(sql)) return "transaction";
  if (/^\s*SET CONSTRAINTS/i.test(sql)) return "syncNumbering";
  if (/^UPDATE "Shop" SET "updatedAt" = "updatedAt"/.test(sql)) return "shopLock";
  if (/"AccountingPeriod"/.test(sql)) return "periodChecks";
  if (/"ChartOfAccount"/.test(sql)) return "accounts";
  if (/"Journal(Entry|Line)"/.test(sql)) return "journal";
  if (/"FinancialLedger"/.test(sql)) return "ledgerRows";
  if (/^SELECT[^]*FROM "public"\."Shop"/.test(sql)) return "shopRead";
  return "other";
}

export async function startWireCounter({ host, port }) {
  const state = { log: null, explain: null, plans: [] };

  const server = net.createServer((client) => {
    const upstream = net.connect(port, host);
    client.setNoDelay(true); upstream.setNoDelay(true);
    const prepared = new Map(); const portals = new Map(); const running = [];
    let started = false; let fromClient = Buffer.alloc(0); let fromServer = Buffer.alloc(0); let hidden = false; let plan = "";

    const begin = (sql) => {
      const entry = { sql, kind: statementKind(sql), rows: 0, bytes: 0 };
      running.push(entry); state.log?.push(entry);
    };

    client.on("data", (chunk) => {
      fromClient = Buffer.concat([fromClient, chunk]);
      const out = [];
      while (true) {
        if (!started) {
          if (fromClient.length < 4 || fromClient.length < fromClient.readInt32BE(0)) break;
          const size = fromClient.readInt32BE(0);
          out.push(fromClient.subarray(0, size)); fromClient = fromClient.subarray(size); started = true;
          continue;
        }
        if (fromClient.length < 5) break;
        const size = 1 + fromClient.readInt32BE(1);
        if (fromClient.length < size) break;
        const sent = fromClient.subarray(0, size); fromClient = fromClient.subarray(size);
        const type = String.fromCharCode(sent[0]);
        if (type === "P") {
          const name = text(sent, 5); const at = 5 + Buffer.byteLength(name) + 1; const sql = text(sent, at);
          prepared.set(name, { name, sql, types: sent.subarray(at + Buffer.byteLength(sql) + 1) });
        } else if (type === "B") {
          const portal = text(sent, 5); const parse = prepared.get(text(sent, 5 + Buffer.byteLength(portal) + 1));
          portals.set(portal, parse.sql);
          // Prisma waits for each answer before it sends more, so the next answers are the plan's.
          if (state.explain?.test(parse.sql)) { hidden = true; out.push(explainMessages(parse, sent)); }
        } else if (type === "E") {
          begin(portals.get(text(sent, 5)) ?? "");
        } else if (type === "Q") {
          begin(text(sent, 5));
        }
        out.push(sent);
      }
      if (out.length) upstream.write(Buffer.concat(out));
    });

    upstream.on("data", (chunk) => {
      fromServer = Buffer.concat([fromServer, chunk]);
      const out = [];
      while (fromServer.length >= 5) {
        const size = 1 + fromServer.readInt32BE(1);
        if (fromServer.length < size) break;
        const type = String.fromCharCode(fromServer[0]);
        if (hidden) {
          if (type === "D") plan = fromServer.toString("utf8", 11, size); // int16 columns, int32 length, then the text
          if (type === "E") plan = "";
          if (type === "Z") { hidden = false; if (plan) state.plans.push({ sql: running.at(-1)?.sql, plan: JSON.parse(plan)[0] }); plan = ""; }
        } else {
          if (type === "D" && running[0]) { running[0].rows += 1; running[0].bytes += size; }
          else if (type === "C" || type === "E" || type === "s" || type === "I") running.shift();
          out.push(fromServer.subarray(0, size));
        }
        fromServer = fromServer.subarray(size);
      }
      if (out.length) client.write(Buffer.concat(out));
    });
    const close = () => { client.destroy(); upstream.destroy(); };
    for (const socket of [client, upstream]) { socket.on("close", close); socket.on("error", close); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: server.address().port,
    /** Runs `work` and returns its result with every statement it sent. */
    async record(work) {
      state.log = [];
      try { return { result: await work(), statements: state.log }; } finally { state.log = null; }
    },
    /** Position in the statements recorded so far, to cut one posting out of a whole request. */
    position: () => state.log?.length ?? 0,
    /** The plan of each statement that matches `pattern`, in the order they ran. */
    async explain(pattern, work) {
      state.explain = pattern; state.plans = [];
      try { await work(); return state.plans; } finally { state.explain = null; }
    },
    close: () => server.close(),
  };
}
