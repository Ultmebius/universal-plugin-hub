// Compile-only assertions for the actual transport signature, never shipped.
async function assertHubContract(signal: AbortSignal) {
  const state = await api('/state', { signal })
  const first: string = state.plugins[0].name
  const list = await api('/mcps', { headers: { 'X-UPH-Mask-Bearer': '1' } })
  const enabled: boolean = list.mcps[0].enabled
  await api('/mcps/toggle', { method: 'POST', json: { name: first, enabled } })
  await api('/dsh-servers/toggle', { method: 'POST', json: { id: first, enabled, revision: 'current' } })
  await api('/plugins/install', { method: 'POST', json: { sourceId: 'test', pluginName: first } }, progress => {
    const percent: number | undefined = progress.percent
  })
  const uploaded = await api('/skills/import', { method: 'POST', json: { uploadId: 'staged', overwriteNames: ['foo'] } })
  const name: string = uploaded.skills[0].name
  const catalog = await api('/market?sourceId=local', { signal })
  const plugin: string = catalog.plugins[0].name
  // @ts-expect-error Each import must identify its source.
  await api('/skills/import', { method: 'POST', json: { overwrite: true } })
  // @ts-expect-error Native toggles must provide the host revision.
  await api('/dsh-servers/toggle', { method: 'POST', json: { id: first, enabled } })
  // @ts-expect-error The enable bit is not a string.
  await api('/mcps/toggle', { method: 'POST', json: { name: first, enabled: 'true' } })
  // @ts-expect-error GET cannot carry a mutation payload.
  await api('/state', { method: 'GET', json: { name: 'x' } })
  // @ts-expect-error The masked user list never contains the OAuth client secret.
  list.mcps[0].oauthClientSecret
}
