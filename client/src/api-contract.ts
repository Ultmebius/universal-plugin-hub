// Wire types for the Hub transport only. Native DSH streams are deliberately
// distinct: they own their revisions, raw configuration and authentication.
type HubMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
type HubPath<P extends string> = P extends `${infer Base}?${string}` ? Base : P
type HubCatalogPlugin = { name: string; sourceId?: string; displayName?: string; version?: string | null; [field: string]: unknown }
type HubPlugin = HubCatalogPlugin & { sourceId: string; enabled: boolean }
type HubSource = { id: string; name: string; url?: string; virtual?: boolean }
type HubSkill = { id: string; name: string; enabled: boolean }
type HubUpload = { uploadId: string } | { path: string } | { filename: string; data: string }
type HubImport = HubUpload & { overwrite?: boolean; sourceName?: string; target?: string }
type HubMcpConfig = {
  name: string
  previousName?: string
  transport: 'stdio' | 'http'
  command?: string | null
  args?: string[]
  cwd?: string | null
  env?: Record<string, string>
  url?: string | null
  keepBearer?: boolean
  headers?: Record<string, string>
  oauth?: 'none' | 'auto_register' | 'custom'
  oauthClientId?: string
  oauthClientSecret?: string
  oauthCallbackPort?: string | number | null
  oauthScope?: string
  enable?: boolean
}
interface HubRequestMap {
  '/plugins/install': { sourceId: string; pluginName: string }
  '/plugins/local/inspect': Exclude<HubUpload, { uploadId: string }>
  '/plugins/local/upload-cancel': { uploadId: string }
  '/plugins/local/import': HubImport
  '/marketplaces/import': HubImport
  '/skills/import': HubUpload & { overwrite?: boolean; overwriteNames?: string[] }
  '/sources': { name: string; url: string }
  '/sources/ensure': { url: string }
  '/mcps/oauth-status': { sessionId: string }
  '/mcps/reveal-bearer': { name: string; url: string }
  '/mcps': HubMcpConfig
  '/mcps/update': HubMcpConfig
  '/mcps/verify': HubMcpConfig
  '/mcps/toggle': { name: string; enabled: boolean }
  '/dsh-servers/toggle': { id: string; revision: string; enabled: boolean }
  '/dsh-servers/tools/toggle': { id: string; toolName: string; enabled: boolean }
  '/skills/toggle': { id: string; enabled: boolean }
  '/skills/uninstall': { name: string }
  '/sources/reorder': { sourceIds: string[] }
  '/market/refresh': { sourceId: string }
  '/updates': { reconnect?: boolean }
}
type HubPayload<P extends string> =
  P extends keyof HubRequestMap ? HubRequestMap[P] :
  P extends `/${string}/tools/toggle` ? { toolName: string; enabled: boolean } :
  P extends `/plugins/${string}/connectors/${string}/auth` | `/plugins/${string}/connectors/${string}/verify` ? HubMcpConfig :
  P extends `/plugins/${string}/toggle` ? { enabled: boolean } : Record<string, unknown>
type HubOptions<P extends string, M extends HubMethod> = Omit<RequestInit, 'method' | 'body' | 'headers'> & {
  method?: M
  headers?: Record<string, string>
} & (M extends 'GET' ? { body?: never; json?: never } :
  { body?: string; json?: never } | { json: HubPayload<HubPath<P>>; body?: never })

type HubResult = {
  ok?: boolean
  error?: string
  application?: 'unknown' | 'scheduled' | 'pending' | 'idle' | 'applied' | 'restart-required' | 'failed'
  applicationToken?: number
  applicationError?: string
  [field: string]: unknown
}
interface UpdateChecks {
  bootPending?: boolean
  instance: number
  revision: number
  entries: {sourceId:string; name:string; version?:string; sourceMissing?:boolean}[]
  refreshed: Record<string,number>
  unknown: {sourceId:string; name:string}[]
  failed: string[]
  checking: string[]
  retryAt: number | null
}
interface HubReads {
  '/state': { sources: HubSource[]; plugins: HubPlugin[]; updateChecks?: UpdateChecks }
  '/updates': UpdateChecks
  '/dsh-servers': DshList
  '/at-plugins': { plugins: HubCatalogPlugin[] }
  '/tool-call-icons': { groups: unknown[] }
  '/mcps': { mcps: (Omit<HubMcpConfig, 'oauthClientSecret' | 'keepBearer'> & { enabled: boolean; authExpired?: boolean; hasBearer?: boolean; bearerSize?: 1 | 2 | 3 | 4; oauthHasClientSecret?: boolean })[] }
  '/skills': { skills: HubSkill[] }
  '/skills/detail': { skill: HubSkill & { uploaded: boolean } }
  '/market': { plugins: HubCatalogPlugin[]; artworkPreview?: unknown }
  '/skills/resource': { content: string }
  '/apply-status': { token?: number; restartReason?: string }
}
interface HubWrites {
  '/plugins/install': { plugin?: HubPlugin; skills?: string[]; connectors?: string[]; subagents?: { name: string; description?: string }[]; lspServers?: string[] }
  '/plugins/local/inspect': { kind?: 'plugin' | 'skills' | 'marketplace' | 'claude' | 'codex'; uploadId?: string }
  '/plugins/local/import': { sourceId: 'local'; plugin: HubCatalogPlugin; plugins: HubCatalogPlugin[]; refreshed: string[] }
  '/marketplaces/import': { kind: 'marketplace'; sourceId: string; source?: HubSource; plugins: HubCatalogPlugin[] }
  '/skills/import': { kind: 'skills'; skills: { name: string }[] }
  '/skills/refresh': HubReads['/skills']
  '/sources/ensure': { sourceId: string; repoLabel: string; normalizedUrl: string; pluginCount: number; suggestedName: string }
  '/sources': { source: HubSource; plugins: HubCatalogPlugin[]; pluginCount: number }
  '/market/refresh': HubReads['/market'] & {updateChecks?: UpdateChecks}
  '/updates': UpdateChecks
  '/mcps/oauth-status': { cancelled: boolean }
  '/mcps/reveal-bearer': { token: string }
}
type HubData<P extends string, M extends HubMethod> =
  M extends 'GET'
    ? P extends keyof HubReads ? HubReads[P] :
      P extends `/${string}/tools` ? { tools: unknown[]; disabledTools?: string[]; cached?: boolean; stale?: boolean } : HubResult
    : P extends keyof HubWrites ? HubWrites[P] :
      P extends `/${string}/tools/toggle` ? { disabledTools?: string[] } : HubResult
type HubReply<P extends string, M extends HubMethod> = HubResult & HubData<HubPath<P>, M>
type HubProgress = { type: 'progress'; stage?: string; percent?: number; detail?: string }
type HubFrame = HubProgress | { type: 'result'; data: HubResult } | { type: 'error'; error?: string; status?: number }
