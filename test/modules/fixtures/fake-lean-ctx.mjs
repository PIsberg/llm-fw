// Stands in for `lean-ctx proxy start --port=N` in test/modules/leanCtx.test.ts:
// answers /health and POST /v1/compress the way lean-ctx 3.11 does, and logs
// what it was started with and what it was sent to FAKE_LEAN_CTX_LOG, one
// JSON object per line.
//
// Compression: a message of more than four lines keeps its first two and
// gets lean-ctx's omission line plus the retrieve instruction lean-ctx
// appends to a lossy result. Text containing SLOW is answered after 1.5 s
// the first time it is seen. FAKE_LEAN_CTX_LISTEN_DELAY_MS holds off
// listening, like a lean-ctx that is slow to start. A port it cannot bind is
// logged as { listenError: code } and it exits 1, as lean-ctx does (#1013).
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'

const port = Number(process.argv.find(a => a.startsWith('--port='))?.slice(7))
const log = (entry) => appendFileSync(process.env.FAKE_LEAN_CTX_LOG, JSON.stringify(entry) + '\n')
log({ started: process.argv.slice(2), env: process.env })

const seen = new Set()
const compress = async (text) => {
  if (text.includes('SLOW') && !seen.has(text)) {
    seen.add(text)
    await new Promise(resolve => setTimeout(resolve, 1500))
  }
  const lines = text.split('\n')
  if (lines.length <= 4) return text
  return `${lines.slice(0, 2).join('\n')}\n[${lines.length - 2} lines omitted]\n` +
    '[lean-ctx CCR: full original elided to save tokens — call the retrieve tool with hash=0123456789abcdef01234567, or read /state/tee/proxy_0123456789abcdef.log locally]'
}

const server = createServer((req, res) => {
  if (req.url === '/health') return void res.end('ok')
  if (req.method !== 'POST' || req.url !== '/v1/compress') return void res.writeHead(404).end()
  if (req.headers.authorization !== `Bearer ${process.env.LEAN_CTX_PROXY_TOKEN}`) return void res.writeHead(401).end()
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', async () => {
    const { messages } = JSON.parse(body)
    for (const m of messages) {
      log({ compress: m.content, name: m.name })
      m.content = await compress(m.content)
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ messages, stats: {} }))
  })
})
server.once('error', (err) => { log({ listenError: err.code }); process.exit(1) })
setTimeout(() => server.listen(port, '127.0.0.1'), Number(process.env.FAKE_LEAN_CTX_LISTEN_DELAY_MS ?? 0))
