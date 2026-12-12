import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client/src/api.js', import.meta.url), 'utf8')
function transport(fetch) {
  const events = []
  const api = runInNewContext(source + '\napi', {
    fetch, Event, TextDecoder,
    document: { dispatchEvent(event) { events.push(event.type) } },
  })
  return { api, events }
}
const enc = new TextEncoder()
const ndjson = body => new Response(body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } })

test('typed JSON and legacy bodies share one transport, preserving headers, split UTF-8 and final frames', async () => {
  const request = []
  const bytes = enc.encode('{"type":"progress","detail":"安装"}\r\n{"type":"result","data":{"ok":true}}')
  const cut = bytes.indexOf(0xe5) + 1
  const stream = new ReadableStream({
    start(c) { c.enqueue(bytes.slice(0, cut)); c.enqueue(bytes.slice(cut)); c.close() },
  })
  const { api, events } = transport(async (url, init) => {
    request.push({ url, init })
    return request.length === 1 ? ndjson(stream) : Response.json({ ok: true })
  })
  const progress = []
  const payload = { uploadId: 'local' }
  const result = await api('/plugins/local/import', {
    method: 'POST', json: payload, headers: { 'X-Custom': 'yes' },
  }, frame => progress.push(frame.detail))
  assert.equal(result.ok, true)
  assert.equal(stream.locked, false)
  assert.deepEqual(progress, ['安装'])
  assert.equal(request[0].url, '/universal-plugin-hub/api/plugins/local/import')
  assert.equal(request[0].init.headers.Accept, 'application/x-ndjson')
  assert.equal(request[0].init.headers['X-Custom'], 'yes')
  assert.equal(request[0].init.body, JSON.stringify(payload))
  assert.equal('json' in request[0].init, false)
  await api('/mcps/verify', { method: 'POST', body: '{"name":"legacy"}' })
  assert.equal(request[1].init.body, '{"name":"legacy"}')
  assert.deepEqual(events, ['uph-mcp-branding-changed'])
})

test('status-only mutation acknowledgements remain compatible with older hosts', async () => {
  for (const response of [{ ok: true, status: 200 }, new Response(null, { status: 204 })]) {
    const { api, events } = transport(async () => response)
    const result = await api('/mcps/toggle', { method: 'POST', json: { name: 'test', enabled: false } })
    assert.equal(result.ok, true)
    assert.deepEqual(events, ['uph-mcp-branding-changed'])
  }
})

test('aborting a progress read cancels a pending stream, releases its lock and suppresses the remainder', async () => {
  const ctl = new AbortController()
  let cancelled = 0
  const stream = new ReadableStream({
    start(c) { c.enqueue(enc.encode('{"type":"progress","percent":3}\n')) },
    cancel() { cancelled++ },
  })
  const { api, events } = transport(async (url, { signal }) => {
    assert.equal(signal, ctl.signal)
    return ndjson(stream)
  })
  const progress = []
  const pending = api('/plugins/local/import', { method: 'POST', signal: ctl.signal }, frame => {
    progress.push(frame.percent)
    queueMicrotask(() => ctl.abort())
  })
  await assert.rejects(pending, err => err === ctl.signal.reason)
  assert.equal(cancelled, 1)
  assert.equal(stream.locked, false)
  assert.deepEqual(progress, [3])
  assert.deepEqual(events, [])
})

test('preflight and late JSON aborts never commit client-side ownership updates', async () => {
  const ctl = new AbortController()
  let calls = 0
  const { api, events } = transport(async () => {
    calls++
    return { ok: true, json: async () => { ctl.abort(); return { ok: true } } }
  })
  const save = () => api('/mcps', { method: 'POST', signal: ctl.signal })
  await assert.rejects(save, { name: 'AbortError' })
  await assert.rejects(save, { name: 'AbortError' })
  assert.equal(calls, 1)
  assert.deepEqual(events, [])
})

test('malformed data, interrupted progress and HTTP failures preserve useful statuses without leaking raw input', async () => {
  for (const [response, status, message] of [
    [new Response('do-not-log'), 502],
    [new Response('do-not-log', { status: 503 }), 503, 'HTTP 503'],
    [Response.json({ error: 'stale' }, { status: 409 }), 409, 'stale'],
    [ndjson('do-not-log\n'), 502],
    [ndjson('{"type":"result"}\n'), 502],
    [ndjson('{"type":"progress"}\n'), 502],
    [ndjson('{"type":"error","error":"gone","status":410}'), 410, 'gone'],
  ]) {
    const { api, events } = transport(async () => response)
    await assert.rejects(api('/plugins/local/import', { method: 'POST' }, () => {}), err => {
      assert.equal(err.status, status)
      assert.doesNotMatch(err.message, /do-not-log/)
      if (message) assert.equal(err.message, message)
      return true
    })
    assert.deepEqual(events, [])
    if (response.headers.get('content-type').includes('ndjson')) assert.equal(response.body.locked, false)
  }
})
