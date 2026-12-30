import { Readable } from 'node:stream';
import { createRequestHandler } from '../../src/server.js';

let nodeHandler = null;
function getHandler() {
  if (!nodeHandler) nodeHandler = createRequestHandler();
  return nodeHandler;
}

export default async function netlifyApiHandler(request) {
  try {
    const handler = getHandler();
    const url = new URL(request.url);
    const bodyBuf =
      request.method === 'GET' || request.method === 'HEAD'
        ? Buffer.alloc(0)
        : Buffer.from(await request.arrayBuffer());

    const req = Readable.from(bodyBuf.length > 0 ? [bodyBuf] : []);
    req.url = `${url.pathname}${url.search}`;
    req.method = request.method;
    req.headers = Object.fromEntries(request.headers.entries());

    let statusCode = 200;
    const headers = {};
    const chunks = [];

    return await new Promise((resolve, reject) => {
      const res = {
        statusCode: 200,
        setHeader(name, value) {
          headers[String(name).toLowerCase()] = value;
        },
        getHeader(name) {
          return headers[String(name).toLowerCase()];
        },
        writeHead(code, hdrs = {}) {
          statusCode = code;
          for (const [k, v] of Object.entries(hdrs)) {
            headers[String(k).toLowerCase()] = v;
          }
          return res;
        },
        write(chunk) {
          if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          return true;
        },
        end(chunk) {
          if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          const body = Buffer.concat(chunks);
          resolve(new Response(body, { status: statusCode, headers }));
        },
      };

      Promise.resolve(handler(req, res)).catch(reject);
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err?.message || String(err) }), {
      status: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
}

export const config = {
  path: '/api/*',
};
