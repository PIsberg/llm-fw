import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { parentPort, workerData } from 'node:worker_threads'

/**
 * One request to llm-fw: to the gateway, or, with `tunnel`, through the
 * proxy to that host. As a worker thread (see clients.ts) this file sends
 * `workerData.clientRequest` and posts the answer, so it can read while the
 * main thread is busy.
 *
 * @param {{ port: number, path: string, method?: string, headers?: Record<string, string>, body?: string, tunnel?: { host: string, ca: string } }} request
 * @param {(res: http.IncomingMessage) => void} onResponse
 * @param {(err: Error) => void} onError
 */
export function open({ port, path, method = 'POST', headers = {}, body, tunnel }, onResponse, onError) {
  const send = (/** @type {http.RequestOptions} */ connection) => {
    const length = body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }
    const req = http.request({ path, method, headers: { ...length, ...headers }, ...connection }, onResponse)
    req.on('error', onError)
    req.end(body)
  }
  if (!tunnel) {
    send({ host: '127.0.0.1', port, agent: false })
    return
  }
  const socket = net.connect(port, '127.0.0.1', () => socket.write('CONNECT ' + tunnel.host + ':443 HTTP/1.1\r\nHost: ' + tunnel.host + ':443\r\n\r\n'))
  socket.on('error', onError)
  socket.once('data', () => {
    const secure = tls.connect({ socket, servername: tunnel.host, ca: [tunnel.ca] }, () => { send({ host: tunnel.host, createConnection: () => secure }) })
    secure.on('error', onError)
  })
}

if (parentPort && workerData?.clientRequest) {
  const fail = (/** @type {Error} */ err) => { throw err }
  open(workerData.clientRequest, res => {
    /** @type {Buffer[]} */
    const chunks = []
    res.on('data', chunk => chunks.push(chunk))
    res.on('end', () => parentPort?.postMessage({ status: res.statusCode, body: Buffer.concat(chunks), doneAt: Date.now() }))
  }, fail)
}
