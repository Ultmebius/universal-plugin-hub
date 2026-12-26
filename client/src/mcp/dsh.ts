// Keep host data out of SESSION_STORE, userMcps, and the Hub's probe/credential paths.
const dshPackages: Record<string, string> = {
  '@deepseek-ai/dsh-feishu': '飞书', '@deepseek-ai/dsh-wecom': '企业微信',
  '@deepseek-ai/dsh-dingtalk': '钉钉', '@deepseek-ai/dsh-tencent-meeting': '腾讯会议',
  '@deepseek-ai/dsh-notion': 'Notion', '@deepseek-ai/dsh-tencent-docs': '腾讯文档',
  '@deepseek-ai/dsh-linear': 'Linear',
}

type DshBundle = { name: string, installed: boolean, enabled: boolean, readOnlyReason?:string, error?: unknown, meta?: {icon?:string}, rows?: { entryId?: string }[] }
type DshAuth = 'oauth' | 'token' | 'headers' | 'none'
type DshAccount = { key?: string, packageName?: string, display: { phase: string, failure?: unknown } }
type DshStatus = { name: string, configured: boolean, status: { state: string, toolCount?: number, reason?: string }, authorization?: { phase?: string } }
type DshServer = {
  id: string, name: string, state: 'on' | 'off' | 'failed', writable?: boolean, legacy?: boolean, inherited?: boolean,
  raw?: { transport?: string, url?: string, command?: string, authKind?: DshAuth, oauth?: unknown, headers?: Record<string,unknown>,
    args?: string[], cwd?:string, env?:Record<string,string> }
}
type DshTools = {tools:{name:string,description?:string}[], disabledTools:string[], canToggleTools?:boolean}
type DshDraftRow = {key:string,value:string,secret:boolean,ref?:string}
type DshDraft = {
  name:string, transport:'stdio'|'streamable-http', url:string, headers:DshDraftRow[],
  command:string, args:string[], env:DshDraftRow[], cwd:string, auth:'none'|'token'|'oauth',
  token:string, tokenRef?:string, clientId:string, scope:string
}
type DshList = { available: boolean, servers: DshServer[], revision: string, catalog?:(DshTools & {id:string,name:string})[] }
type DshSnapshot = {
  bundles: DshBundle[], accounts: DshAccount[], servers: DshServer[],
  statuses: DshStatus[], revision: string
}
type DshRow = {
  canEdit?:boolean, canRemove?:boolean, toolInfo?: DshTools, icon?: string,
  key: string, source: 'dsh-official' | 'dsh-custom', name: string,
  enabled: boolean, canToggle: boolean, canOpenSettings?: boolean, entryId?: string, packageName?: string,
  revision?: string, transport?: string, displayTarget?: string, fallbackWritable?: boolean,
  connectionState: string, authState?: string, authKind?: DshAuth, authReason?: string, toolCount?: number,
  readOnly?: 'unknown' | 'unavailable' | 'inherited' | 'overridden', legacy?:boolean
}

function dshAuthKind(raw:NonNullable<DshServer['raw']>):DshAuth {
  if (raw.oauth != null) return 'oauth'
  const headers = Object.entries(raw.headers || {})
  if (headers.some(([k,v]) => k.toLowerCase()==='authorization' && typeof v==='string' && /^Bearer\s/i.test(v))) return 'token'
  if (headers.length) return 'headers'
  // Only propagate the classification from a pre-sanitized fallback or stream.
  return raw.authKind==='oauth' || raw.authKind==='token' || raw.authKind==='headers' ? raw.authKind : 'none'
}

// Strip secrets immediately. A URL can contain a token in any of its path,
// query, credentials or fragment. No raw configuration enters the list.
function dshServerSummary({ id, name, state, raw, writable, legacy, inherited }: DshServer): DshServer {
  let safe: DshServer['raw']
  if (raw?.transport === 'stdio' && typeof raw.command === 'string') {
    // DSH stores arguments separately. Spaces belong to the executable name.
    // Match the host's win32.basename for drive-relative paths and trailing separators.
    const path = raw.command.trim().replace(/^[a-z]:/i, '').replace(/[\\/]+$/, '')
    safe = { transport: 'stdio', command: path.split(/[\\/]/).pop() }
  } else if (raw?.transport === 'streamable-http' && typeof raw.url === 'string') {
    try {
      const url = new URL(raw.url)
      if (/^https?:$/.test(url.protocol)) safe = { transport: 'streamable-http', url: url.origin, authKind: dshAuthKind(raw) }
    } catch { /* malformed rows stay visible */ }
  }
  return { id, name, state, raw: safe, writable: writable === true, legacy: legacy === true, inherited: inherited === true }
}

function dshCustomAuth(server:DshServer, current?:DshStatus, account?:DshAccount):Pick<DshRow,'authState'|'authReason'> {
  if (server.state !== 'on') return {}
  const live = current?.status
  const waiting = live?.state === 'waiting-authorization'
  const oauth = server.raw?.authKind === 'oauth'
  // Only an active OAuth row has a connector.account. An account is not
  // evidence that its row still uses OAuth after the configuration changed.
  if (!oauth && !(waiting && !server.raw)) return {}
  const phase = account?.display.phase
  if (phase === 'connecting' || (!phase && ['starting','waiting-browser','exchanging','committing'].includes(current?.authorization?.phase ?? ''))) {
    return {authState:'connecting'}
  }
  if (phase === 'checking' || phase === 'unavailable') return {authState:phase}
  if (waiting || phase === 'disconnected') {
    const reason = waiting && ['expired','binding','rejected','scope','missing'].includes(live.reason ?? '') ? live.reason : undefined
    return {authState:'disconnected', authReason:reason || (account?.display.failure ? 'failed' : undefined)}
  }
  return phase === 'connected' ? {authState:'connected'} : {}
}

function dshRows(snapshot: DshSnapshot): DshRow[] {
  const rows: DshRow[] = []
  const owned = new Set<string>()
  for (const bundle of snapshot.bundles) {
    if (!bundle.installed || !Object.hasOwn(dshPackages, bundle.name)) continue
    for (const row of bundle.rows || []) if (row.entryId) owned.add(row.entryId)
    const enabled = bundle.enabled
    const account = snapshot.accounts.find(a => a.packageName === bundle.name)
    const icon = bundle.meta?.icon
    rows.push({
      source: 'dsh-official', key: 'dsh-official:' + bundle.name, packageName: bundle.name,
      icon: typeof icon === 'string' && /^data:image\/[\w.+-]+;base64,/i.test(icon) ? icon : undefined,
      name: dshPackages[bundle.name], enabled, canToggle: !bundle.readOnlyReason,
      connectionState: !enabled ? 'disabled' : bundle.error ? 'failed' : 'enabled',
      authState: enabled ? account?.display.phase : undefined,
    })
  }
  const states = new Map(snapshot.statuses.filter(s => s.configured).map(s => [s.name, s]))
  const accounts = new Map(snapshot.accounts.filter(a => a.key && !a.packageName).map(a => [a.key,a]))
  for (const server of snapshot.servers) {
    if (owned.has(server.id)) continue
    const safe = dshServerSummary(server)
    const { id, name, state, raw, writable, legacy } = safe
    const current = state === 'on' ? states.get(name) : undefined
    const live = current?.status
    rows.push({
      source: 'dsh-custom', key: 'dsh-custom:' + id, name, entryId: id, revision: snapshot.revision,
      enabled: state !== 'off', canToggle: !!raw && !!snapshot.revision, fallbackWritable: writable,
      connectionState: state === 'off' ? 'disabled' : state === 'failed' ? 'failed' : live?.state ?? 'enabled',
      legacy, authKind: raw?.authKind,
      ...dshCustomAuth(safe, current, legacy ? undefined : accounts.get('mcp:'+name)),
      readOnly: !raw ? 'unknown' : safe.inherited ? 'inherited' : undefined,
      transport: raw && (raw.transport === 'stdio' ? 'stdio' : 'http'),
      displayTarget: raw?.url ?? raw?.command,
      toolCount: live?.state === 'connected' ? live.toolCount : undefined,
    })
  }
  return rows
}

function groupMcpRows<T extends { name:string, transport?:string }, P extends { name:string, owner:string }>(
  native: DshRow[], hub: T[], plugins: P[], query: string, order:string[] = [],
) {
  const term = query.trim().toLowerCase()
  const matches = (...values: (string | undefined)[]) => !term || values.some(x => x?.toLowerCase().includes(term))
  const custom = native.filter(r => r.source === 'dsh-custom')
  const seen = new Set<string>(), collisions = new Set<string>()
  for (const row of [...hub, ...custom]) {
    const key = row.name.toLowerCase()
    if (seen.has(key)) collisions.add(key)
    seen.add(key)
  }
  const badge = (name:string, source:string) => collisions.has(name.toLowerCase()) ? source : ''
  // Neither old profile format records a creation date. Seed the common
  // order from the saved Hub list, then append newly observed identities.
  const rank = new Map(order.map((key,i)=>[key,i]))
  const servers = [
    ...hub.map(row => ({ native:false as const, key:'hub:'+row.name, row, badge:badge(row.name,'Hub') })),
    ...custom.map(row => ({ native:true as const, key:row.key, row, badge:badge(row.name,'DSH') })),
  ].sort((a,b)=>(rank.get(a.key) ?? order.length)-(rank.get(b.key) ?? order.length))
  return {
    order: servers.map(s=>s.key),
    official: native.filter(r => r.source === 'dsh-official' && matches(r.name, r.packageName)),
    servers: servers.filter(s => matches(s.row.name, s.row.transport, s.native ? s.row.displayTarget : undefined)),
    plugins: plugins.filter(row => matches(row.name, row.owner)),
  }
}

type DshReply<T> = { ok:true, value:T } | { ok:false, error?:{code?:string, message?:string} }
type DshChange = Promise<DshReply<{application?:string} | undefined>>
type DshProbe = {ok:true,toolNames:string[],truncated:boolean,closeConfirmed:boolean,cleanupError?:string}|{ok:false}
type DshStream<T> = AsyncIterable<{value:T, accept():void}> & { dispose():Promise<void>, restart():void }
type DshRemote = {
  pluginManager: {
    listBundles(o?:{names:string[]}):Promise<DshReply<DshBundle[]>>
    setBundleEnabled(name:string, enabled:boolean):DshChange
  }
  connectors: {
    watchServers(s:AbortSignal):unknown
    saveServer?(draft:DshDraft,revision:string,id:string):DshChange
    removeServer?(id:string,revision:string):DshChange
    setServerEnabled(id:string, enabled:boolean, revision:string):DshChange
  }
  mcpManager: { watch(s:AbortSignal):unknown, probe?(name:string,signal:AbortSignal):Promise<DshReply<DshProbe>> }
  connectorAccounts: { watch(s:AbortSignal):unknown }
  $on(event:string,fn:()=>void):()=>void
  $stream<T>(opts:{name:string,open:(s:AbortSignal)=>unknown,ended:()=>Error}):DshStream<T>
}
type DshContext = {
  remote:DshRemote
  reflect?: { namespace?: unknown, props?: Record<string, unknown> }
  pluginNavigation?: { openBundle?(packageName:string):void, openList?():void, openSection?(sectionId:string, entryId:string):void }
  on(event:string,fn:()=>void):()=>void
  inject(deps:string[], callback:(ctx:DshContext)=>void):{ dispose():void }
  effect(fn:()=>()=>void, label:string):void
}

// Probe which associated-service separator the host Cordis runtime uses:
// Cordis 4.2+/4.3+ uses ':' (and exposes reflect.namespace() + props.std),
// while Cordis 4.1 uses '.'. Always return the key for the requested `name`.
function remoteServiceKey(
  ctx: { reflect?: { namespace?: unknown, props?: Record<string, unknown> } } | null | undefined,
  name: string,
): string {
  try {
    const reflect = ctx?.reflect
    const props = reflect?.props
    if (props && typeof props === 'object') {
      if (Object.hasOwn(props, 'remote:' + name)) return 'remote:' + name
      if (Object.hasOwn(props, 'remote.' + name)) return 'remote.' + name
      for (const key of Object.keys(props)) {
        if (key.startsWith('remote:')) return 'remote:' + name
        if (key.startsWith('remote.')) return 'remote.' + name
      }
      // No remote* key declared yet: infer Cordis 4.3+ via `std` or `namespace()`,
      // otherwise treat a bare reflect.props object as Cordis 4.1.
      if (Object.hasOwn(props, 'std')) return 'remote:' + name
      if (typeof reflect?.namespace !== 'function') return 'remote.' + name
    }
  } catch { /* fall back to Cordis 4.3+ colon separator */ }
  return 'remote:' + name
}

// DSH 0.3 uses connectors/refused both for non-writes and for saved
// switches that need a restart. Match only the host's fixed diagnostics.
// Never forward arbitrary native errors, which may contain credentials.
function dshSwitchError(kind:string) {
  const message = kind==='changed' ? '配置已变更，请刷新后重试'
    : kind==='overridden' ? '此开关由 DSH 上层配置控制，请检查全局配置或命令行参数'
    : kind==='unavailable' ? 'DSH 缺少管理此服务所需的能力，请检查连接器设置'
    : kind==='unconfirmed' ? '暂时无法确认开关结果，请以 DSH 刷新后的状态为准'
    : kind==='cancelled' ? 'DSH 已取消本次操作'
    : 'DSH 未能切换此服务，请检查连接器设置'
  return Object.assign(new Error(message),{dshSwitch:kind})
}

// Optional remotes arrive and leave independently during reload. The stream
// consumer acknowledges only after the new snapshot has replaced the old one.
function connectDsh(ctx:DshContext, publish:(rows:DshRow[],ready:boolean,initialPending:boolean)=>void, fallback:()=>Promise<DshList>,
    writeFallback?:(id:string, enabled:boolean, revision:string)=>DshChange) {
  const state:DshSnapshot = { bundles:[], servers:[], statuses:[], accounts:[], revision:'' }
  const disposers:(()=>void)[] = []
  let manager:DshRemote['pluginManager'] | undefined
  let mcp:DshRemote['mcpManager'] | undefined
  const probes=new Map<string,AbortController>()
  // Some overlays are only observable after the native host refuses a switch.
  // Keep that exact state read-only until the owner changes or reconnects.
  const overridden=new Map<string,Pick<DshRow,'revision'|'enabled'|'fallbackWritable'>>()
  let navigation:DshContext['pluginNavigation']
  let edit:DshRemote['connectors'] | undefined
  // The remote already supplies the edit snapshot. Keep it private to the
  // live subscription. Never put it in row summaries, storage or tool caches.
  let editableServers:DshServer[]=[]
  const discovered=new Map<string,DshTools>()
  let serverStream:DshStream<DshList> | undefined
  let stopped=false, generation=0, readId=0
  let serversSettled=false, bundlesSettled=false, awaitingNative=false
  let pendingRead:ReturnType<typeof setTimeout> | undefined
  let current:DshRow[]=[]
  let localFallback:DshList={available:false,servers:[],revision:''}
  function notify() {
    if (stopped) return
    const fallbackView={...state, servers:localFallback.servers, revision:localFallback.revision}
    const useNative=!!edit
    const base=dshRows(useNative ? state : fallbackView)
    const nativeKeys=new Set(useNative ? base.map(row=>row.key) : [])
    const retained=useNative ? dshRows({...fallbackView,bundles:[],servers:localFallback.servers.filter(row=>row.legacy)})
      .filter(row=>!nativeKeys.has(row.key)) : []
    current=[...base,...retained]
    for (const [key,info] of discovered) {
      if (!current.some(r=>r.key===key && r.enabled && r.toolCount===info.tools.length)) discovered.delete(key)
    }
    for (const key of overridden.keys()) if (!current.some(row=>row.key===key)) overridden.delete(key)
    for (const row of current) {
      if (row.enabled) {
        const group=state.bundles.find(b=>b.name===row.packageName)
        const info=localFallback.catalog?.find(t=>group ? group.rows?.some(r=>r.entryId===t.id)
          : t.id===row.entryId && t.name===row.name)
        const cached=discovered.get(row.key)
        if (info?.tools.length && (row.toolCount==null || info.tools.length===row.toolCount)) row.toolInfo=info
        else if (cached) row.toolInfo={...cached,disabledTools:info?.disabledTools ?? [],canToggleTools:info?.canToggleTools}
      }
      if (row.packageName) {
        row.canToggle &&= !!manager?.setBundleEnabled
        row.canOpenSettings=!!navigation?.openBundle
      } else if (nativeKeys.has(row.key)) {
        const source=editableServers.find(s=>s.id===row.entryId)
        row.canOpenSettings=!!(edit && !row.legacy && row.entryId && (navigation?.openSection || navigation?.openList))
        row.canEdit=!!(source?.raw && row.revision && edit?.saveServer)
        row.canRemove=!!(row.canEdit && !source?.inherited && edit?.removeServer)
        row.canToggle &&= !!edit?.setServerEnabled
        row.fallbackWritable=false
      } else {
        row.canToggle &&= !!(row.fallbackWritable && writeFallback)
      }
      row.readOnly = row.canToggle ? undefined : row.readOnly ?? 'unavailable'
      const locked=overridden.get(row.key)
      if (locked && locked.revision===row.revision && locked.enabled===row.enabled && locked.fallbackWritable===row.fallbackWritable) {
        row.canToggle=false
        row.readOnly='overridden'
      } else if (locked) overridden.delete(row.key)
    }
    publish(current, !!edit || localFallback.available, !serversSettled || (!!manager && !bundlesSettled) || awaitingNative)
  }
  function receive(list:DshList) {
    if (list.revision!==state.revision) discovered.clear()
    editableServers=list.available ? list.servers : []
    state.servers=list.available ? list.servers.map(dshServerSummary) : []
    state.revision=list.available ? list.revision : ''
    notify()
  }
  async function readServers() {
    if (stopped) return
    const seq=++readId
    try {
      const list=await fallback()
      if (!stopped && seq===readId) {
        serversSettled=true
        localFallback=list.available ? {...list, servers:list.servers.map(dshServerSummary)} : {available:false,servers:[],revision:''}
        notify()
      }
    } catch {
      if (seq===readId) { serversSettled=true; localFallback={...localFallback,revision:''}; notify() }
    }
  }
  async function readBundles() {
    if (stopped || !manager) return
    const seq=++generation
    try {
      const service=manager
      let result
      try { result=await service.listBundles({names:Object.keys(dshPackages)}) } catch { /* older RPC signature */ }
      if (!result?.ok && !stopped && seq===generation) result=await service.listBundles()
      if (seq!==generation || stopped) return
      state.bundles=result?.ok ? result.value : []
    } catch {
      if (seq!==generation) return
      state.bundles=[]
    }
    bundlesSettled=true
    notify()
  }
  async function refresh() {
    await Promise.all([readServers(),readBundles()])
  }
  function bind(name:string, start:(scope:DshContext)=>()=>void) {
    const fiber=ctx.inject([remoteServiceKey(ctx, name), 'remote'],scope=>{
      if (!stopped) scope.effect(()=>start(scope),'universal-plugin-hub: '+name)
    })
    disposers.push(()=>fiber?.dispose?.())
  }
  bind('pluginManager',scope=>{
    manager=scope.remote.pluginManager
    // Optional dependencies may attach after the fallback has already
    // published. Signal the in-flight read before the first tab click.
    if (serversSettled && !bundlesSettled) notify()
    const off=scope.remote.$on('plugin-manager/changed',refresh)
    void refresh()
    return ()=>{ off(); manager=undefined; generation++; readId++; state.bundles=[]; notify(); if (!serversSettled) void readServers() }
  })
  // Older hosts may never provide the optional bundle manager.
  if (!manager) void readServers()
  function follow<T>(name:string,open:(r:DshRemote,s:AbortSignal)=>unknown,accept:(value:T)=>void,
      attach:(r:DshRemote,stream:DshStream<T>)=>void,clear:()=>void) {
    bind(name,scope=>{
      const r=scope.remote
      if (typeof r.$stream!=='function') return ()=>{}
      let closed=false, timer:ReturnType<typeof setTimeout> | undefined, delay=1000
      let stream:DshStream<T> | undefined
      async function run() {
        try {
          stream=r.$stream<T>({name, open: signal=>open(r,signal), ended:()=>new Error(name+' ended')})
          attach(r,stream)
          for await (const item of stream) {
            if (closed || stopped) return
            accept(item.value)
            item.accept()
            delay=1000
          }
        } catch { /* optional service was replaced, or connection interrupted */ }
        if (closed || stopped) return
        clear()
        void stream?.dispose()
        timer=setTimeout(run,delay)
        delay=Math.min(delay*2,30000)
      }
      void run()
      return ()=>{
        closed=true
        clearTimeout(timer)
        void stream?.dispose()
        clear()
      }
    })
  }
  let connectorRemote:DshRemote['connectors'] | undefined
  follow<DshList>('connectors',(r,s)=>r.connectors.watchServers(s),list=>{
    awaitingNative=false
    edit=list.available ? connectorRemote : undefined
    if (!edit) {
      editableServers=[]
      state.revision=''
      notify()
      void readServers()
      return
    }
    receive(list)
  },(r,stream)=>{
    connectorRemote=r.connectors
    serverStream=stream
    awaitingNative=true
    if (serversSettled) notify()
  },
    ()=>{ awaitingNative=false; connectorRemote=undefined; edit=undefined; editableServers=[]; serverStream=undefined; state.revision=''; notify(); void readServers() })
  follow<DshStatus[]>('mcpManager',(r,s)=>r.mcpManager.watch(s),list=>{
    state.statuses=list.map(({name,configured,status,authorization})=>({
      name,configured,
      status:{state:status.state,toolCount:status.toolCount,
        reason:status.state==='waiting-authorization' && ['missing','expired','binding','rejected','scope'].includes(status.reason ?? '') ? status.reason : undefined},
      authorization:authorization && ['starting','waiting-browser','exchanging','committing'].includes(authorization.phase ?? '')
        ? {phase:authorization.phase} : undefined,
    }))
    notify()
    // A Settings mutation on old DSH updates the manager stream, not the
    // plugin-manager event. Coalesce refreshes without polling in the background.
    if (!pendingRead) pendingRead=setTimeout(()=>{
      pendingRead=undefined
      void readServers()
    },80)
  },r=>{mcp=r.mcpManager},()=>{
    mcp=undefined
    for (const probe of probes.values()) probe.abort()
    probes.clear()
    state.statuses=[]
    notify()
  })
  follow<{accounts:DshAccount[]}>('connectorAccounts',(r,s)=>r.connectorAccounts.watch(s),list=>{
    state.accounts=list.accounts
      .filter(a=>['checking','connecting','connected','disconnected','unavailable'].includes(a.display?.phase))
      .map(({key,packageName,display})=>({key,packageName,display:{phase:display.phase,failure:!!display.failure}}))
    notify()
  },()=>{},()=>{ state.accounts=[]; notify() })
  const navigationFiber=ctx.inject(['pluginNavigation'], scope=>{
    if (!stopped) scope.effect(()=>{
      navigation=scope.pluginNavigation
      notify()
      return ()=>{ navigation=undefined; notify() }
    },'universal-plugin-hub: connector settings')
  })
  disposers.push(()=>navigationFiber?.dispose?.())
  disposers.push(ctx.on('connection/reset',()=>{ overridden.clear(); void refresh() }))

  async function toggle(row:DshRow, enabled:boolean) {
    const live=current.find(x=>x.key===row.key)
    const changed=()=>dshSwitchError('changed')
    if (stopped || !live?.canToggle || live.enabled!==row.enabled || live.revision!==row.revision
      || live.entryId!==row.entryId || live.fallbackWritable!==row.fallbackWritable || live.transport!==row.transport) throw changed()
    const locked=()=>{
      overridden.set(live.key,{revision:live.revision,enabled:live.enabled,fallbackWritable:live.fallbackWritable})
      notify()
      return dshSwitchError('overridden')
    }
    let result:Awaited<DshChange>
    try {
      if (live.packageName && manager) {
        result=await manager.setBundleEnabled(live.packageName,enabled)
      } else if (live.entryId && live.fallbackWritable && live.revision && writeFallback) {
        result=await writeFallback(live.entryId,enabled,live.revision)
      } else if (live.entryId && edit && live.revision) {
        result=await edit.setServerEnabled(live.entryId,enabled,live.revision)
      } else throw changed()
    } catch {
      // A lost response is not evidence that the operation failed. Reconcile
      // against the service, never replay the write or echo raw diagnostics.
      if (!stopped) {
        serverStream?.restart()
        void refresh()
      }
      throw dshSwitchError('unconfirmed')
    }
    if (!result.ok) {
      if (!stopped) {
        serverStream?.restart()
        void refresh()
      }
      const {code,message}=result.error ?? {}
      if (code==='connectors/conflict') throw changed()
      if (code==='connectors/refused') {
        if (message==='the switch is saved and takes effect after DSH restarts') return 'restart-required'
        if (message==='a home patch or command-line overlay decides whether this server is on') throw locked()
        if (message==='custom MCP servers need the profile configuration editor, the plugin manager, credentials, and the MCP manager') throw dshSwitchError('unavailable')
        if (message==='the server row is gone') throw changed()
      }
      if (code==='fallback/overridden') throw locked()
      if (code==='fallback/unavailable') throw dshSwitchError('unavailable')
      if (code==='fallback/unconfirmed') throw dshSwitchError('unconfirmed')
      throw dshSwitchError('failed')
    }
    const application=result.value?.application
    if (live.packageName || !edit || live.fallbackWritable) await refresh()
    if (application==='overridden') throw locked()
    if (application && application!=='applied' && application!=='restart-required') throw dshSwitchError(application)
    return application
  }
  // Never probe on mount/refresh. A DSH probe uses an independent temporary
  // connection; even explicit callers must confirm local commands first.
  async function probe(row:DshRow, confirmedLocal=false, listTools=false) {
    const service=mcp
    const fresh=()=>!stopped && service===mcp && current.some(x=>x.key===row.key && x.source==='dsh-custom'
      && x.revision===row.revision && x.name===row.name && x.transport===row.transport && !!x.transport && x.enabled
      && x.fallbackWritable===row.fallbackWritable && x.connectionState!=='failed' && x.connectionState!=='disabled')
      && state.statuses.some(s=>s.configured && s.name===row.name)
    if (!fresh() || !service?.probe || (row.transport==='stdio' && !confirmedLocal)) throw new Error('无法测试此 DSH 服务')
    const controller=new AbortController()
    probes.get(row.key)?.abort()
    probes.set(row.key,controller)
    try {
      const answer=await service.probe(row.name,controller.signal)
      if (!fresh() || controller.signal.aborted) throw new Error()
      if (!answer.ok || !answer.value.ok || !answer.value.closeConfirmed || answer.value.cleanupError!==undefined) throw new Error()
      if (listTools) {
        const tools=answer.value.toolNames.map(name=>({name}))
        if (answer.value.truncated || !current.some(r=>r.key===row.key && r.toolCount===tools.length)) throw new Error()
        discovered.set(row.key,{tools,disabledTools:[]})
        notify()
      }
      return {toolCount:answer.value.toolNames.length,truncated:answer.value.truncated}
    } catch {
      throw new Error('DSH 未完成连接测试，请在原生设置中确认')
    } finally {
      if (probes.get(row.key)===controller) probes.delete(row.key)
    }
  }
  function editor(row:DshRow) {
    const service=edit
    const {revision,entryId:id}=row
    const server=editableServers.find(s=>s.id===id)
    const valid=()=>!stopped && !!service && service===edit && row.canEdit && revision===state.revision
      && current.some(r=>r.key===row.key && r.canEdit && r.name===row.name)
    if (!valid() || !server?.raw || !id || !revision) throw dshSwitchError('changed')
    async function commit(draft?:DshDraft) {
      if (!valid() || (draft ? draft.name!==row.name : !row.canRemove)) throw dshSwitchError('changed')
      let reply
      try {
        reply=await (draft ? service!.saveServer!(draft,revision!,id!) : service!.removeServer!(id!,revision!))
      } catch {
        serverStream?.restart()
        throw new Error('无法确认保存结果，请刷新后检查 DSH 配置')
      }
      if (!reply.ok) {
        serverStream?.restart()
        if (reply.error?.code==='connectors/conflict') throw dshSwitchError('changed')
        throw new Error('DSH 未完成操作，请检查服务器配置和凭据')
      }
    }
    return {raw:server.raw,commit}
  }
  return {toggle, refresh, probe, editor, openSettings(row:DshRow, openServer?:(id:string,openList:()=>void)=>boolean) {
    const live=current.find(x=>x.key===row.key && x.name===row.name && x.canOpenSettings)
    if (stopped || !live) return false
    if (live.packageName && navigation?.openBundle) {
      navigation.openBundle(live.packageName)
      return true
    }
    if (live.entryId && navigation?.openSection) {
      navigation.openSection('connectors', 'server:' + live.entryId)
      return true
    }
    const nav=navigation
    return !!(live.entryId && nav?.openList && openServer?.(live.entryId,()=>nav.openList?.()))
  }, dispose(){
    stopped=true
    clearTimeout(pendingRead)
    for (const stop of disposers.reverse()) stop?.()
  }}
}
