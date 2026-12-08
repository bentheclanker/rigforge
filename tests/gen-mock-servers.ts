// Real HTTP mock servers (node:http on 127.0.0.1, random ports) for Meshy, Tripo, Rodin and the local
// GPU protocol. No live calls: every request is recorded so tests can assert on what was sent.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { FetchLike } from "../electron/ai/provider";

export interface Recorded { method: string; path: string; headers: http.IncomingHttpHeaders; json?: any; form?: FormPart[]; raw: Buffer }
export interface FormPart { name: string; filename?: string; contentType?: string; data: Buffer; value?: string }
type Reply = { status?: number; json?: unknown; bytes?: Uint8Array; type?: string };
type Handler = (r: Recorded, m: RegExpMatchArray) => Reply | Promise<Reply>;

export const GLB = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]);

/** Minimal multipart/form-data parser (enough to check the providers' uploads). */
export function parseMultipart(body: Buffer, contentType: string): FormPart[] {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/);
  if (!m) throw new Error("no boundary");
  const boundary = Buffer.from(`--${m[1] || m[2]}`);
  const parts: FormPart[] = [];
  let pos = body.indexOf(boundary);
  while (pos >= 0) {
    const start = pos + boundary.length;
    if (body.slice(start, start + 2).toString() === "--") break;
    const next = body.indexOf(boundary, start);
    if (next < 0) break;
    const chunk = body.slice(start + 2, next - 2); // skip CRLF after boundary and before the next
    const sep = chunk.indexOf("\r\n\r\n");
    const head = chunk.slice(0, sep).toString();
    const data = chunk.slice(sep + 4);
    const name = head.match(/name="([^"]*)"/)?.[1] || "";
    const filename = head.match(/filename="([^"]*)"/)?.[1];
    const ct = head.match(/Content-Type:\s*([^\r\n]+)/i)?.[1];
    parts.push({ name, filename, contentType: ct, data, value: filename ? undefined : data.toString() });
    pos = next;
  }
  return parts;
}

export interface MockServer { url: string; calls: Recorded[]; close(): Promise<void> }

export async function startMock(routes: [method: string, path: RegExp, handler: Handler][]): Promise<MockServer> {
  const calls: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks);
      const rec: Recorded = { method: req.method || "GET", path: req.url || "/", headers: req.headers, raw };
      const ct = String(req.headers["content-type"] || "");
      try {
        if (ct.startsWith("application/json") && raw.length) rec.json = JSON.parse(raw.toString());
        if (ct.startsWith("multipart/form-data")) rec.form = parseMultipart(raw, ct);
      } catch (e) {
        res.writeHead(400).end(String(e));
        return;
      }
      calls.push(rec);
      for (const [method, re, handler] of routes) {
        const mm = rec.path.match(re);
        if (method === rec.method && mm) {
          const r = await handler(rec, mm);
          if (r.bytes) res.writeHead(r.status ?? 200, { "content-type": r.type || "application/octet-stream" }).end(Buffer.from(r.bytes));
          else res.writeHead(r.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(r.json ?? {}));
          return;
        }
      }
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: `unmocked ${rec.method} ${rec.path}` }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, calls, close: () => new Promise((r) => server.close(() => r())) };
}

/** The app's FetchLike on top of Node's fetch (same shape Electron's net.fetch provides). */
export const nodeFetch: FetchLike = async (url, init) => {
  const res = await fetch(url, { method: init?.method, headers: init?.headers, body: init?.body as any, signal: init?.signal });
  return {
    ok: res.ok,
    status: res.status,
    headers: { get: (n: string) => res.headers.get(n) },
    json: () => res.json(),
    text: () => res.text(),
    arrayBuffer: () => res.arrayBuffer(),
  };
};

/** Tiny valid PNG data URIs (1×1, different colours) labelled as views. */
export const PNG_RED = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
export const PNG_BLUE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const views = (...labels: string[]) => labels.map((view, i) => ({ dataUri: i % 2 ? PNG_BLUE : PNG_RED, view }));
