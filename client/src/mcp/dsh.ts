// Keep host data out of SESSION_STORE, userMcps, and the Hub's probe/credential paths.
const dshPackages: Record<string, string> = {
  '@deepseek-ai/dsh-feishu': '飞书', '@deepseek-ai/dsh-wecom': '企业微信',
  '@deepseek-ai/dsh-dingtalk': '钉钉', '@deepseek-ai/dsh-tencent-meeting': '腾讯会议',
  '@deepseek-ai/dsh-notion': 'Notion', '@deepseek-ai/dsh-tencent-docs': '腾讯文档',
  '@deepseek-ai/dsh-linear': 'Linear',
}

type DshBundle = { name: string, installed: boolean, enabled: boolean, error?: unknown, rows?: { entryId?: string }[] }
type DshAccount = { packageName?: string, display: { phase: string } }
type DshStatus = { name: string, configured: boolean, status: { state: string, toolCount?: number } }
type DshServer = {
  id: string, name: string, state: 'on' | 'off' | 'failed', writable?: boolean, legacy?: boolean,
  raw?: { transport?: string, url?: string, command?: string }
}
type DshList = { available: boolean, servers: DshServer[], revision: string }
type DshSnapshot = {
  bundles: DshBundle[], accounts: DshAccount[], servers: DshServer[],
  statuses: DshStatus[], revision: string
}
type DshRow = {
  key: string, source: 'dsh-official' | 'dsh-custom', name: string,
  enabled: boolean, canToggle: boolean, canOpenSettings?: boolean, entryId?: string, packageName?: string,
  revision?: string, transport?: string, displayTarget?: string, fallbackWritable?: boolean,
  connectionState: string, authState?: string, toolCount?: number
}

// Strip secrets immediately. A URL can contain a token in any of its path,
// query, credentials or fragment. No raw configuration enters React state.
function dshServerSummary({ id, name, state, raw, writable, legacy }: DshServer): DshServer {
  let safe: DshServer['raw']
  if (raw?.transport === 'stdio' && typeof raw.command === 'string') {
    safe = { transport: 'stdio', command: raw.command.split(/[\\/]/).pop()?.split(/\s/)[0] }
  } else if (raw?.transport === 'streamable-http' && typeof raw.url === 'string') {
    try {
      const url = new URL(raw.url)
      if (/^https?:$/.test(url.protocol)) safe = { transport: 'streamable-http', url: url.origin }
    } catch { /* malformed rows stay visible */ }
  }
  return { id, name, state, raw: safe, writable: writable === true, legacy: legacy === true }
}

function dshRows(snapshot: DshSnapshot): DshRow[] {
  const rows: DshRow[] = []
  const owned = new Set<string>()
  for (const bundle of snapshot.bundles) {
    if (!bundle.installed || !Object.hasOwn(dshPackages, bundle.name)) continue
    for (const row of bundle.rows || []) if (row.entryId) owned.add(row.entryId)
    const enabled = bundle.enabled
    const account = snapshot.accounts.find(a => a.packageName === bundle.name)
    rows.push({
      source: 'dsh-official', key: 'dsh-official:' + bundle.name, packageName: bundle.name,
      name: dshPackages[bundle.name], enabled, canToggle: true,
      connectionState: !enabled ? 'disabled' : bundle.error ? 'failed' : 'enabled',
      authState: enabled ? account?.display.phase : undefined,
    })
  }
  const states = new Map(snapshot.statuses.filter(s => s.configured).map(s => [s.name, s.status]))
  for (const server of snapshot.servers) {
    if (owned.has(server.id)) continue
    const { id, name, state, raw, writable } = dshServerSummary(server)
    const live = state === 'on' ? states.get(name) : undefined
    rows.push({
      source: 'dsh-custom', key: 'dsh-custom:' + id, name, entryId: id, revision: snapshot.revision,
      enabled: state !== 'off', canToggle: !!raw && !!snapshot.revision, fallbackWritable: writable,
      connectionState: state === 'off' ? 'disabled' : state === 'failed' ? 'failed' : live?.state ?? 'enabled',
      authState: live?.state === 'waiting-authorization' ? 'disconnected' : undefined,
      transport: raw && (raw.transport === 'stdio' ? 'stdio' : 'http'),
      displayTarget: raw?.url ?? raw?.command,
      toolCount: live?.state === 'connected' ? live.toolCount : undefined,
    })
  }
  return rows
}

function groupMcpRows<T extends { name:string, transport?:string }, P extends { name:string, owner:string }>(
  native: DshRow[], hub: T[], plugins: P[], query: string,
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
  return {
    official: native.filter(r => r.source === 'dsh-official' && matches(r.name, r.packageName)),
    servers: [
      ...custom.filter(r => matches(r.name, r.displayTarget, r.transport)).map(row => ({ native:true as const, row, badge:badge(row.name,'DSH') })),
      ...hub.filter(r => matches(r.name, r.transport)).map(row => ({ native:false as const, row, badge:badge(row.name,'Hub') })),
    ],
    plugins: plugins.filter(row => matches(row.name, row.owner)),
  }
}

type DshReply<T> = { ok:true, value:T } | { ok:false, error?:{code?:string} }
type DshChange = Promise<DshReply<{application?:string} | undefined>>
type DshStream<T> = AsyncIterable<{value:T, accept():void}> & { dispose():Promise<void>, restart():void }
type DshRemote = {
  pluginManager: {
    listBundles(o?:{names:string[]}):Promise<DshReply<DshBundle[]>>
    setBundleEnabled(name:string, enabled:boolean):DshChange
  }
  connectors: {
    watchServers(s:AbortSignal):unknown
    setServerEnabled(id:string, enabled:boolean, revision:string):DshChange
  }
  mcpManager: { watch(s:AbortSignal):unknown }
  connectorAccounts: { watch(s:AbortSignal):unknown }
  $on(event:string,fn:()=>void):()=>void
  $stream<T>(opts:{name:string,open:(s:AbortSignal)=>unknown,ended:()=>Error}):DshStream<T>
}
type DshContext = {
  remote:DshRemote
  pluginNavigation?: { openBundle?(packageName:string):void, openList?():void }
  on(event:string,fn:()=>void):()=>void
  inject(deps:string[], callback:(ctx:DshContext)=>void):{ dispose():void }
  effect(fn:()=>()=>void, label:string):void
}

// Optional remotes arrive and leave independently during reload. The stream
// consumer acknowledges only after the new snapshot has replaced the old one.
function connectDsh(ctx:DshContext, publish:(rows:DshRow[])=>void, fallback:()=>Promise<DshList>,
    writeFallback?:(id:string, enabled:boolean, revision:string)=>DshChange) {
  const state:DshSnapshot = { bundles:[], servers:[], statuses:[], accounts:[], revision:'' }
  const disposers:(()=>void)[] = []
  let manager:DshRemote['pluginManager'] | undefined
  let navigation:DshContext['pluginNavigation']
  let edit:DshRemote['connectors'] | undefined
  let serverStream:DshStream<DshList> | undefined
  let stopped=false, generation=0, readId=0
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
    for (const row of current) {
      if (row.packageName) {
        row.canToggle &&= !!manager?.setBundleEnabled
        row.canOpenSettings=!!(navigation?.openBundle || navigation?.openList)
      } else if (nativeKeys.has(row.key)) {
        row.canToggle &&= !!edit?.setServerEnabled
        row.fallbackWritable=false
      } else {
        row.canToggle &&= !!(row.fallbackWritable && writeFallback)
      }
    }
    publish(current)
  }
  function receive(list:DshList) {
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
        localFallback=list.available ? {...list, servers:list.servers.map(dshServerSummary)} : {available:false,servers:[],revision:''}
        notify()
      }
    } catch {
      if (seq===readId) { localFallback={...localFallback,revision:''}; notify() }
    }
  }
  async function refresh() {
    if (stopped || !manager) return
    const seq=++generation
    void readServers()
    try {
      const service=manager
      let result
      try { result=await service.listBundles({names:Object.keys(dshPackages)}) } catch { /* older RPC signature */ }
      if (!result?.ok && !stopped && seq===generation) result=await service.listBundles()
      if (!result) return
      if (seq!==generation || stopped) return
      state.bundles=result.ok ? result.value : []
    } catch {
      if (seq!==generation) return
      state.bundles=[]
    }
    notify()
  }
  function bind(name:string, start:(scope:DshContext)=>()=>void) {
    const fiber=ctx.inject(['remote.'+name, 'remote'],scope=>{
      if (!stopped) scope.effect(()=>start(scope),'universal-plugin-hub: '+name)
    })
    disposers.push(()=>fiber?.dispose?.())
  }
  bind('pluginManager',scope=>{
    manager=scope.remote.pluginManager
    const off=scope.remote.$on('plugin-manager/changed',refresh)
    void refresh()
    return ()=>{ off(); manager=undefined; generation++; readId++; state.bundles=[]; notify() }
  })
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
    edit=list.available ? connectorRemote : undefined
    if (!edit) {
      state.revision=''
      notify()
      void readServers()
      return
    }
    receive(list)
  },(r,stream)=>{ connectorRemote=r.connectors; serverStream=stream },
    ()=>{ connectorRemote=undefined; edit=undefined; serverStream=undefined; state.revision=''; notify(); void readServers() })
  follow<DshStatus[]>('mcpManager',(r,s)=>r.mcpManager.watch(s),list=>{
    state.statuses=list.map(({name,configured,status})=>({name,configured,status:{state:status.state,toolCount:status.toolCount}}))
    notify()
    // A Settings mutation on old DSH updates the manager stream, not the
    // plugin-manager event. Coalesce refreshes without polling in the background.
    if (!pendingRead) pendingRead=setTimeout(()=>{
      pendingRead=undefined
      void readServers()
    },80)
  },()=>{},()=>{ state.statuses=[]; notify() })
  follow<{accounts:DshAccount[]}>('connectorAccounts',(r,s)=>r.connectorAccounts.watch(s),list=>{
    state.accounts=list.accounts.map(({packageName,display})=>({packageName,display:{phase:display.phase}}))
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
  disposers.push(ctx.on('connection/reset',refresh))

  async function toggle(row:DshRow, enabled:boolean) {
    const live=current.find(x=>x.key===row.key)
    const changed=()=>new Error('配置已变更，请刷新后重试')
    if (stopped || !live?.canToggle || live.enabled!==row.enabled || live.revision!==row.revision) throw changed()
    let result:Awaited<DshChange>
    if (live.packageName && manager) {
      result=await manager.setBundleEnabled(live.packageName,enabled)
    } else if (live.entryId && live.fallbackWritable && live.revision && writeFallback) {
      result=await writeFallback(live.entryId,enabled,live.revision)
    } else if (live.entryId && edit && live.revision) {
      result=await edit.setServerEnabled(live.entryId,enabled,live.revision)
    } else throw changed()
    if (!result.ok) {
      serverStream?.restart()
      void refresh()
      if (result.error?.code==='connectors/conflict') throw changed()
      throw new Error('DSH 未能切换此服务，请检查连接器设置')
    }
    const application=result.value?.application
    if (live.packageName || !edit || live.fallbackWritable) await refresh()
    if (application && application!=='applied' && application!=='restart-required') throw changed()
    return application
  }
  return {toggle, refresh, openSettings(row:DshRow) {
    if (stopped || !row.packageName || !current.some(x=>x.key===row.key && x.canOpenSettings)) return
    if (navigation?.openBundle) navigation.openBundle(row.packageName)
    else navigation?.openList?.()
  }, dispose(){
    stopped=true
    clearTimeout(pendingRead)
    for (const stop of disposers.reverse()) stop?.()
  }}
}
