// A single probe supervisor owns stdio children, HTTP clients and their timeouts.
// These operations do not mutate registrations or initiate interactive sign-in.
import { isOAuthExpiredError, isOAuthMode, oauthCredentialKey, oauthRuntimeConfig, OAUTH_EXPIRED_MESSAGE } from '../oauth-config.js'
import { readOAuthRecord, expireOAuthTokens, openOAuthRecordWriter } from '../oauth-store.js'

const MCP_STARTUP_TIMEOUT_MS = 180000
const MCP_TOOLS_TIMEOUT_MS = 60000
export const MCP_AUTH_TIMEOUT_MS = 8000
const STDERR_TAIL_BYTES = 8192

const ACTIVE_PLUGIN_PROBES = new Map()

function trackPluginProbe(pluginName, connectorName, run) {
  if (!pluginName) return run(undefined)
  const controller = new AbortController()
  let probes = ACTIVE_PLUGIN_PROBES.get(pluginName)
  if (!probes) {
    probes = new Set()
    ACTIVE_PLUGIN_PROBES.set(pluginName, probes)
  }
  const entry = { connectorName, controller, settled: null }
  entry.settled = (async () => run(controller.signal))().finally(() => {
    probes.delete(entry)
    if (probes.size === 0 && ACTIVE_PLUGIN_PROBES.get(pluginName) === probes) {
      ACTIVE_PLUGIN_PROBES.delete(pluginName)
    }
  })
  probes.add(entry)
  return entry.settled
}

export function cancelActivePluginProbes(pluginName, connectorName) {
  const probes = ACTIVE_PLUGIN_PROBES.get(pluginName)
  if (!probes || probes.size === 0) return []
  const batch = []
  for (const entry of probes) {
    if (!connectorName || entry.connectorName === connectorName) {
      entry.controller.abort()
      batch.push(entry.settled)
    }
  }
  return batch
}

export async function abortPluginConnectorProbes(pluginName, connectorName) {
  // Background warm-up probes spawn stdio processes whose cwd may be inside the
  // plugin directory; abort and await process exit before removing or replacing it.
  while (true) {
    const batch = cancelActivePluginProbes(pluginName, connectorName)
    if (batch.length === 0) break
    await Promise.allSettled(batch)
  }
}

export async function probeConnectorDefinition(pluginName, connectorName, definition, timeout) {
  return trackPluginProbe(pluginName, connectorName, (signal) => {
    if (definition.transport === 'stdio') {
      return definition.command
        ? queryStdioToolsList(definition.command, definition.args, definition.env, { cwd: definition.cwd, signal })
        : { tools: [], error: '未配置有效的 stdio 启动命令 (command)' }
    }
    if (!/^https?:\/\//i.test(definition.url || '')) return { tools: [], error: '缺少有效的服务 URL' }
    if (isOAuthMode(definition.oauth)) {
      return queryOAuthHttpToolsList(pluginName, connectorName, definition, timeout, signal)
    }
    return queryHttpToolsList(definition.url, definition.headers, timeout, signal)
  })
}

/** Use the same MCP transport as DSH, including Windows command shim resolution. */
export async function queryStdioToolsList(cmd, args, extraEnv = {}, options = {}) {
  const externalSignal = options?.signal
  if (externalSignal?.aborted) {
    return { tools: [], error: 'MCP 探测已取消' }
  }
  const [{ Client }, { StdioClientTransport }, { ErrorCode }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ])
  if (externalSignal?.aborted) return { tools: [], error: 'MCP 探测已取消' }
  // Windows treats env names case-insensitively. Normalize before merging so
  // an explicit Path/PATH overrides both the parent and the SDK default.
  const env = process.platform === 'win32'
    ? Object.fromEntries([...Object.entries(process.env), ...Object.entries(extraEnv)].map(([key, value]) => [key.toUpperCase(), value]))
    : { ...process.env, ...extraEnv }
  const transport = new StdioClientTransport({
    command: cmd,
    args: Array.isArray(args) ? args : [],
    env,
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    stderr: 'pipe',
  })
  const client = new Client({ name: 'universal-plugin-hub', version: '1.0.0' })
  // The SDK starts cleanup itself if initialization fails. Wait for the same
  // close operation in finally before returning the probe result.
  const close = transport.close.bind(transport)
  let closing
  transport.close = () => closing ??= close()

  let stderr = ''
  transport.stderr?.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES)
  })
  const onAbort = () => { void transport.close().catch(() => {}) }
  externalSignal?.addEventListener('abort', onAbort, { once: true })
  const combineSignal = (timeoutSignal) => (externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal)

  let phase = '启动'
  let timeout = MCP_STARTUP_TIMEOUT_MS
  let timeoutSignal = AbortSignal.timeout(timeout)
  let signal = combineSignal(timeoutSignal)
  try {
    await client.connect(transport, { timeout, signal })
    phase = '工具解析'
    timeout = MCP_TOOLS_TIMEOUT_MS
    timeoutSignal = AbortSignal.timeout(timeout)
    signal = combineSignal(timeoutSignal)
    return { tools: await listMcpTools(client, { timeout, signal }), error: null }
  } catch (error) {
    const message = error?.message || String(error)
    const detail = stderr.trim().split('\n').filter(Boolean).slice(-2).join(' ')
    const reason = externalSignal?.aborted
      ? 'MCP 探测已取消'
      : timeoutSignal.aborted || error?.code === ErrorCode.RequestTimeout
        ? `MCP ${phase}超时（${timeout / 1000} 秒）`
        : phase === '启动' ? `无法启动 ${cmd}: ${message}` : message
    return { tools: [], error: detail ? `${reason}：${detail}` : reason }
  } finally {
    externalSignal?.removeEventListener('abort', onAbort)
    await transport.close()
  }
}

async function listMcpTools(client, options) {
  const tools = []
  if (!client.getServerCapabilities()?.tools) return tools
  const cursors = new Set()
  let cursor
  do {
    const result = await client.listTools(cursor === undefined ? undefined : { cursor }, options)
    tools.push(...result.tools)
    cursor = result.nextCursor
    if (cursor === undefined) return tools
    if (cursors.has(cursor)) throw new Error('MCP 服务返回了重复的工具分页游标')
    cursors.add(cursor)
  } while (true)
}

async function connectHttpAndFetchTools(
  url,
  { headers, authProvider } = {},
  timeout = MCP_TOOLS_TIMEOUT_MS,
  externalSignal,
) {
  if (externalSignal?.aborted) return { tools: [], error: 'MCP 探测已取消' }
  // Keep a deadline across all list pages, independent of time spent connecting.
  const deadline = () => externalSignal ? AbortSignal.any([AbortSignal.timeout(timeout), externalSignal]) : AbortSignal.timeout(timeout)
  let signal = deadline()
  let stage = 'initialize'
  let authHint
  let transport
  let requestTimeoutCode
  try {
    const [{ Client }, { StreamableHTTPClientTransport }, { ErrorCode }] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
      import('@modelcontextprotocol/sdk/types.js'),
    ])
    requestTimeoutCode = ErrorCode.RequestTimeout
    signal.throwIfAborted()
    transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: headers || {} },
      ...(authProvider ? { authProvider } : {}),
      fetch: async (input, init) => {
        const response = await fetch(input, {
          ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        })
        if (!authProvider && init?.method === 'POST' && response.status === 401) {
          const challenge = response.headers.get('www-authenticate') || ''
          if (/^Bearer(?:\s|$)/i.test(challenge)) {
            authHint = /\bresource_metadata\s*=/i.test(challenge) ? 'auto_register' : 'bearer'
          }
        }
        return response
      },
    })
    const client = new Client({ name: 'universal-plugin-hub', version: '1.0.0' })
    await client.connect(transport, { timeout, signal })
    stage = 'tools/list'
    signal = deadline()
    const tools = await listMcpTools(client, { timeout, signal })
    return { tools, error: null, status: 200 }
  } catch (error) {
    const status = Number.isInteger(error?.code) && error.code >= 400 && error.code <= 599 ? error.code : undefined
    const timedOut = !externalSignal?.aborted && (signal.aborted || (requestTimeoutCode !== undefined && error?.code === requestTimeoutCode) || error?.name === 'TimeoutError')
    const authExpired = !!authProvider && !timedOut && !externalSignal?.aborted && (error?.oauthAuthRequired === true || isOAuthExpiredError(error))
    const message = externalSignal?.aborted
      ? 'MCP 探测已取消'
      : timedOut
        ? `MCP ${stage === 'initialize' ? '初始化' : '读取工具列表'}超时（${timeout / 1000} 秒）`
        : authExpired
          ? OAUTH_EXPIRED_MESSAGE
          : status === 401 || status === 403 ? `MCP 服务返回 HTTP ${status}，请检查 Headers 或 OAuth 授权`
            : status ? `MCP 服务返回 HTTP ${status}`
            : `连接或解析 MCP 工具失败：${error.message}`
    return { tools: [], error: message, status, stage, ...(timedOut && { timedOut }),
      ...(authHint && !timedOut && !externalSignal?.aborted && { authHint }), ...(authExpired && { authExpired }) }
  } finally {
    if (transport?.sessionId && !signal.aborted) await transport.terminateSession().catch(() => {})
    await transport?.close().catch(() => {})
  }
}

async function queryHttpToolsList(url, headers, timeout = MCP_TOOLS_TIMEOUT_MS, externalSignal) {
  return connectHttpAndFetchTools(url, { headers }, timeout, externalSignal)
}

function createNonInteractiveOAuthProvider(remote, recordState) {
  const persist = (mutator) => {
    const next = { ...recordState.record }
    if (!mutator(next)) return
    recordState.record = next
    recordState.writer?.write(next)
  }
  const hasSecret = Boolean(recordState.record?.customClient?.client_secret)
  const callback = recordState.record?.clientInformation?.redirect_uris?.[0]
    || `http://localhost:${Number(remote.oauth?.callbackPort) || 0}/callback`
  const clientMetadata = {
    client_name: 'DeepSeek Harness',
    client_uri: 'https://www.deepseek.com/harness/',
    redirect_uris: [callback],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: hasSecret ? 'client_secret_post' : 'none',
    ...(remote.oauth?.scope ? { scope: remote.oauth.scope } : {}),
  }
  const authError = () => Object.assign(new Error(OAUTH_EXPIRED_MESSAGE), { oauthAuthRequired: true })
  return {
    get redirectUrl() { return callback },
    get clientMetadata() { return clientMetadata },
    clientInformation() {
      const rec = recordState.record
      if (remote.oauth?.mode === 'custom') {
        const clientId = remote.oauth.clientId || rec?.customClient?.client_id
        if (!clientId) return undefined
        return rec?.clientInformation?.client_id === clientId
          ? { ...rec.clientInformation, ...rec.customClient, client_id: clientId }
          : { ...rec?.customClient, client_id: clientId }
      }
      return rec?.clientInformation
    },
    saveClientInformation(info) {
      if (JSON.stringify(recordState.record?.clientInformation) === JSON.stringify(info)) return
      persist((next) => { next.clientInformation = info; return true })
    },
    tokens() { return recordState.record?.tokens },
    saveTokens(tokens) {
      if (JSON.stringify(recordState.record?.tokens) === JSON.stringify(tokens)) return
      persist((next) => { next.tokens = tokens; return true })
    },
    codeVerifier() { return recordState.record?.codeVerifier || '' },
    saveCodeVerifier() {},
    discoveryState() { return recordState.record?.discovery },
    saveDiscoveryState(discovery) {
      if (JSON.stringify(recordState.record?.discovery) === JSON.stringify(discovery)) return
      persist((next) => { next.discovery = discovery; return true })
    },
    invalidateCredentials(scope) {
      if (scope === 'tokens') {
        expireOAuthTokens(remote.credentialKey, recordState.record.tokens, recordState.writer)
        recordState.record = { ...recordState.record, tokens: undefined }
        return
      }
      persist((next) => {
        let changed = false
        if (scope === 'all' && 'tokens' in next) { delete next.tokens; changed = true }
        if ((scope === 'all' || scope === 'client') && 'clientInformation' in next) { delete next.clientInformation; changed = true }
        if ((scope === 'all' || scope === 'client' || scope === 'discovery') && 'discovery' in next) { delete next.discovery; changed = true }
        if ((scope === 'all' || scope === 'verifier') && 'codeVerifier' in next) { delete next.codeVerifier; changed = true }
        return changed
      })
    },
    redirectToAuthorization() {
      // The SDK can fall back to interactive authorization after a temporary
      // failure at the token endpoint, even when the refresh token is valid.
      if (recordState.record.tokens?.refresh_token) throw new Error('OAuth 凭证刷新失败，请稍后重试。')
      throw authError()
    },
  }
}

async function queryOAuthHttpToolsList(pluginName, connectorName, definition, timeout = MCP_TOOLS_TIMEOUT_MS, externalSignal) {
  const { url, headers, oauth, oauthClientId, oauthCallbackPort, oauthScope } = definition
  const remote = oauthRuntimeConfig({
    url,
    headers,
    credentialKey: oauthCredentialKey(pluginName, connectorName, url, oauth),
    oauth: { mode: oauth, clientId: oauthClientId, callbackPort: Number(oauthCallbackPort) || null, scope: oauthScope },
  })
  const writer = openOAuthRecordWriter(remote.credentialKey)
  const initial = readOAuthRecord(remote.credentialKey)
  if (!writer || (!initial?.tokens?.access_token && !initial?.tokens?.refresh_token)) {
    writer?.close()
    return { tools: [], error: OAUTH_EXPIRED_MESSAGE, authExpired: true }
  }
  const recordState = { record: { ...initial }, writer }
  try {
    const result = await connectHttpAndFetchTools(
      remote.url,
      { headers: remote.headers, authProvider: createNonInteractiveOAuthProvider(remote, recordState) },
      timeout,
      externalSignal,
    )
    if (result.authExpired) {
      expireOAuthTokens(remote.credentialKey, recordState.record.tokens, writer)
      const { tokens } = readOAuthRecord(remote.credentialKey)
      if (tokens?.access_token || tokens?.refresh_token) return { tools: [], error: 'OAuth 凭证已更新，请重试连接。' }
    }
    return result
  } finally {
    writer.close()
  }
}
