import { Readable } from 'node:stream';
import { createRequestHandler } from '../../src/server.js';

const nodeHandler = createRequestHandler();

export default async function netlifyApiHandler(request) {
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

    Promise.resolve(nodeHandler(req, res)).catch(reject);
  });
}

export const config = {
  path: '/api/*',
};
