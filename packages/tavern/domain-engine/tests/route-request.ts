import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'

/** 用未连接的套接字构造真实的请求流，按 UTF-8 字节数声明正文长度。 */
export function createRouteRequest(method: string, path: string, body?: unknown): IncomingMessage {
  const req = new IncomingMessage(new Socket())
  const data = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
  req.method = method
  req.url = path
  req.headers = { 'content-type': 'application/json', 'content-length': String(data.length) }
  if (data.length > 0) req.push(data)
  req.push(null)
  return req
}
