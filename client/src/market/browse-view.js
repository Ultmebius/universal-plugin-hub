	function BrowseView({
		ctx,
		view,
		setView,
		state,
		setState,
		refreshState,
		loadMarketSource,
		refreshMarketSource,
		patchPluginInState,
		showToast,
		openManage,
		onInstalled,
		isDark,
		query,
		setQuery,
		sortBy,
		setSortBy,
		activeSourceId,
		setActiveSourceId,
		rows,
		setRows,
		addedGitSourceIds,
	}) {
		const [installedFilterSources, setInstalledFilterSourcesRaw] = useState(() => SESSION_STORE.installedFilterSources);
		const [showingUpdates, setShowingUpdates] = useState(() => SESSION_STORE.showingUpdates);
		const [seenPluginUpdates, setSeenPluginUpdates] = useState(() => SESSION_STORE.seenPluginUpdates);
		const availableUpdates = useMemo(() => getAvailablePluginUpdates(state.sources, state.plugins, rows), [state.sources, state.plugins, rows]);
		const totalUpdates = availableUpdates.size;
		const hasNewUpdates = Array.from(availableUpdates.values()).some(({ key, version }) => compareSemver(version, seenPluginUpdates.get(key)) > 0);
		const filter = showingUpdates
			? (totalUpdates && activeSourceId !== "skills-local" ? "updates" : "all")
			: (installedFilterSources.has(activeSourceId) ? "installed" : "all");
		const filterLabel = { all: "全部插件", installed: "已安装", updates: "可更新" }[filter];
		const setInstalledFilterSources = useCallback((sourceIds) => {
			SESSION_STORE.installedFilterSources = sourceIds;
			setInstalledFilterSourcesRaw(sourceIds);
		}, []);
		const filterButtonRef = useRef(null);
		const [openTopMenu, setOpenTopMenu] = useState(null);
		const showFilter = openTopMenu === "filter";
		const showSort = openTopMenu === "sort";
		const showAddMenu = openTopMenu === "add";
		const [busy, setBusy] = useState(null);
		const [isRefreshing, setIsRefreshing] = useState(false);
		const [updatingPlugins, setUpdatingPlugins] = useState(() => new Set());
		const updatingPluginsRef = useRef(new Set());
		const [skillBusy, setSkillBusy] = useState(null);
		const [loadingSourceId, setLoadingSourceId] = useState(null);
		const skillsLoadFailed = useSkillsCatalog(state.sources.some(source => source.id === "skills-local"), setRows);
		useWarmSkillIcons(rows?.["skills-local"], isDark);
		const [addDialog, setAddDialog] = useState(false);
		const addDialogBusyRef = useRef(false);
		useEffect(() => {
			if (!addDialog) addDialogBusyRef.current = false;
		}, [addDialog]);
		const localSource = state.sources.find((s) => s.id === "local");
		const hasLocalPlugins = typeof localSource?.pluginCount === "number" ? localSource.pluginCount > 0 : (rows?.local?.length || 0) > 0;
		const ensureActiveSource = useCallback((sources) => {
			const currentView = SESSION_STORE.view;
			if (currentView.type === "mcp" || currentView.returnView?.type === "mcp") return;
			const visibleSources = sources.filter((s) => s.id !== "local" || hasLocalPlugins);
			const selectedId = SESSION_STORE.activeSourceId;
			if (visibleSources.some((s) => s.id === selectedId)) return;
			const nextSourceId = visibleSources[0]?.id || "";
			if (nextSourceId !== selectedId) setActiveSourceId(nextSourceId);
		}, [hasLocalPlugins, setActiveSourceId]);
		useSafeLayoutEffect(() => { ensureActiveSource(state.sources); }, [state.sources, ensureActiveSource]);
		const [mcpDialog, setMcpDialog] = useState(false);
		const [mcps, setMcps] = useState(() => SESSION_STORE.mcps || []);
		const mcpsOpen = view.type === "mcp";
		const isMcpTab = mcpsOpen || view.returnView?.type === "mcp";
		const [editMcp, setEditMcp] = useState(null);
		// Plugin name when the editor was opened from a plugin-provided server;
		// null means the editor targets a user-added MCP.
		const [editMcpOwner, setEditMcpOwner] = useState(null);
		// MCP page: per-server tool lists (keyed by "name::connector" for user
		// servers and "<plugin>::<connector>" for plugin-provided ones) plus the
		// shared hover popover state.
		const [globalToolData, setGlobalToolData] = useState(() => {
			// Seed from the shared cache so a second visit shows counts instantly.
			const initial = {};
			for (const [key, v] of Object.entries(GLOBAL_MCP_TOOLS_CACHE)) {
				initial[key] = { loading: false, error: null, tools: v.tools || [], disabledTools: v.disabledTools || [] };
			}
			return initial;
		});
		const [globalExpanded, setGlobalExpanded] = useState(() => SESSION_STORE.mcpView.expandedServers);
		const [globalHoveredTool, closeGlobalHover, globalHover] = useHoverPreview();
		useEffect(() => { closeGlobalHover(); }, [mcpsOpen, view?.type, closeGlobalHover]);

		const browseUnmountedRef = useRef(false);
		const bgRefreshQueueRef = useRef(null);
		useEffect(() => {
			browseUnmountedRef.current = false;
			return () => {
				browseUnmountedRef.current = true;
				bgRefreshQueueRef.current?.dispose();
			};
		}, []);

		const refreshMcps = useCallback(async () => {
			try {
				const res = await api("/mcps");
				SESSION_STORE.mcps = res.mcps || [];
				if (!browseUnmountedRef.current) setMcps(SESSION_STORE.mcps);
				return SESSION_STORE.mcps;
			} catch {
				return null;
			}
		}, []);

		useEffect(() => {
			refreshMcps();
		}, [refreshMcps]);

		// MCP servers contributed by installed plugins, flattened for the MCP
		// page's "来自插件" group. `owner` is the plugin name used by the
		// connector APIs; `user-mcp` is the pseudo-owner for user-added servers.
		const pluginMcpRows = useMemo(() => (state.plugins || []).flatMap((rec) =>
			(Array.isArray(rec.connectors) ? rec.connectors : []).map((c) => {
				const obj = typeof c === "object" && c ? c : { name: String(c) };
				return {
					owner: rec.name,
					record: rec,
					name: obj.name,
					type: obj.type || (obj.url ? "http" : "stdio"),
					connected: obj.connected === true,
					// Full declaration, so the gear can open the same editor the
					// user-added servers use, pre-filled.
					conn: obj,
				};
			}).filter((c) => typeof c.name === "string" && c.name.trim())
		), [state.plugins]);
		const dsh = useDshConnectors(ctx, showToast);
		const [mcpQuery, setMcpQuery] = useState("");
		const groups = useMemo(() => groupMcpRows(dsh.rows, mcps, pluginMcpRows, mcpQuery),
			[dsh.rows, mcps, pluginMcpRows, mcpQuery]);
		const hasMcps = dsh.rows.length > 0 || mcps.some((m) => m?.name) || pluginMcpRows.length > 0;
		const showMcpTab = hasMcps || isMcpTab;

		const loadGlobalTools = useCallback((owner, connectorName, forceFresh = false, options = {}) => (
			runMcpToolsLoad({
				owner,
				connectorName,
				forceFresh,
				options,
				setData: setGlobalToolData,
				stateKey: `${owner}::${connectorName}`,
			})
		), []);

		const enqueueBgGlobalRefresh = useCallback((owner, connectorName) => {
			if (browseUnmountedRef.current) return;
			const key = `${owner}::${connectorName}`;
			if (!bgRefreshQueueRef.current) bgRefreshQueueRef.current = createMcpRefreshQueue(MCP_TOOLS_BG_CONCURRENCY);
			bgRefreshQueueRef.current.enqueue(key, () => {
				if (browseUnmountedRef.current) return;
				return loadGlobalTools(owner, connectorName, true, { background: true });
			});
		}, [loadGlobalTools]);

		const autoLoadGlobalTools = useCallback((owner, connectorName) => {
			const key = `${owner}::${connectorName}`;
			const forceStdio = typeof consumeStdioForceRefresh === "function" && consumeStdioForceRefresh(key);
			const cached = GLOBAL_MCP_TOOLS_CACHE[key];
			const hasCached = Array.isArray(cached?.tools);
			if (forceStdio) {
				if (hasCached) enqueueBgGlobalRefresh(owner, connectorName);
				else void loadGlobalTools(owner, connectorName, true);
				return;
			}
			if (!hasCached) {
				void loadGlobalTools(owner, connectorName, false).then((res) => {
					if (res?.ok && res.cached && typeof isMcpRefreshDue === "function" && isMcpRefreshDue(key)) {
						enqueueBgGlobalRefresh(owner, connectorName);
					}
				});
				return;
			}
			if (typeof isMcpRefreshDue === "function" && isMcpRefreshDue(key)) {
				enqueueBgGlobalRefresh(owner, connectorName);
				return;
			}
			void loadGlobalTools(owner, connectorName, false);
		}, [enqueueBgGlobalRefresh, loadGlobalTools]);

		const mcpsRef = useRef(mcps);
		mcpsRef.current = mcps;
		const pluginMcpRowsRef = useRef(pluginMcpRows);
		pluginMcpRowsRef.current = pluginMcpRows;

		const scheduleDueGlobalMcpRefreshes = useCallback((overrideMcps) => {
			const userList = Array.isArray(overrideMcps) ? overrideMcps : mcpsRef.current;
			for (const row of (pluginMcpRowsRef.current || [])) {
				if (!row?.name || row.record?.enabled === false || row.conn?.enabled !== true || (row.conn?.pending && row.conn?.connected !== true)) continue;
				const key = `${row.owner}::${row.name}`;
				if (Array.isArray(GLOBAL_MCP_TOOLS_CACHE[key]?.tools) && isMcpRefreshDue(key)) {
					enqueueBgGlobalRefresh(row.owner, row.name);
				}
			}
			for (const row of (userList || [])) {
				if (!row?.name || row.enabled !== true) continue;
				const key = `user-mcp::${row.name}`;
				if (Array.isArray(GLOBAL_MCP_TOOLS_CACHE[key]?.tools) && isMcpRefreshDue(key)) {
					enqueueBgGlobalRefresh("user-mcp", row.name);
				}
			}
		}, [enqueueBgGlobalRefresh]);

		useEffect(() => {
			if (!mcpsOpen) return;
			setGlobalToolData((prev) => {
				let next = prev;
				for (const [key, cached] of Object.entries(GLOBAL_MCP_TOOLS_CACHE)) {
					if (!cached || !Array.isArray(cached.tools)) continue;
					const cur = prev[key];
					if (cur && cur.loading) continue;
					if (cur && cur.tools === cached.tools && cur.disabledTools === cached.disabledTools) continue;
					if (next === prev) next = { ...prev };
					next[key] = { loading: false, error: null, warning: null, tools: cached.tools, disabledTools: cached.disabledTools || [] };
				}
				return next;
			});
			scheduleDueGlobalMcpRefreshes();
		}, [mcpsOpen, scheduleDueGlobalMcpRefreshes]);

			useAutoMcpTools([
				...pluginMcpRows.map(row => ({ owner: row.owner, name: row.name, connected: row.conn.enabled === true && !(row.conn.pending && row.conn.connected !== true), revision: JSON.stringify([row.record.installedAt, row.conn]) })),
				...mcps.map(row => ({ owner: "user-mcp", name: row.name, connected: row.enabled === true, revision: JSON.stringify(row) })),
			], autoLoadGlobalTools);

		const toggleGlobalExpand = useCallback((owner, connectorName) => {
			const key = `${owner}::${connectorName}`;
			const expanded = new Set(SESSION_STORE.mcpView.expandedServers);
			if (!expanded.delete(key)) expanded.add(key);
			SESSION_STORE.mcpView.expandedServers = expanded;
			setGlobalExpanded(expanded);
		}, []);

		const toggleGlobalTool = useCallback(async (owner, connectorName, toolName) => {
			const key = `${owner}::${connectorName}`;
			const cached = GLOBAL_MCP_TOOLS_CACHE[key] || {};
			const currTools = globalToolData[key]?.tools || cached.tools || [];
			const currDisabled = globalToolData[key]?.disabledTools || cached.disabledTools || [];
			const willBeEnabled = currDisabled.includes(toolName);
			const nextDisabled = willBeEnabled
				? currDisabled.filter((t) => t !== toolName)
				: Array.from(new Set([...currDisabled, toolName]));

			saveMcpToolsCache(key, { tools: currTools, disabledTools: nextDisabled });
			setGlobalToolData((prev) => ({
				...prev,
				[key]: { ...(prev[key] || {}), tools: prev[key]?.tools || currTools, disabledTools: nextDisabled },
			}));

			try {
				const url = owner === "user-mcp"
					? `/mcps/${encodeURIComponent(connectorName)}/tools/toggle`
					: `/plugins/${encodeURIComponent(owner)}/connectors/${encodeURIComponent(connectorName)}/tools/toggle`;
				const res = await api(url, { method: "POST", body: JSON.stringify({ toolName, enabled: willBeEnabled }) });
				if (res && Array.isArray(res.disabledTools)) {
					saveMcpToolsCache(key, { tools: currTools, disabledTools: res.disabledTools });
					setGlobalToolData((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), disabledTools: res.disabledTools } }));
				}
			} catch (e) {
				showToast("操作失败", cleanError(e), { restart: false });
				loadGlobalTools(owner, connectorName);
			}
		}, [globalToolData, loadGlobalTools, showToast]);

		const [pendingMcpToggles, setPendingMcpToggles] = useState({});
		const [optimisticMcp, setOptimisticMcp] = useState({});
		const renderMcpServerRow = (opts) => {
			const { owner, name, transport, connected, canEdit, record, first, conn, plugin: ownerPlugin } = opts;
			const key = `${owner}::${name}`;
			const info = globalToolData[key];
			const authExpired = (canEdit ? opts.row?.authExpired : conn?.authExpired) || info?.authExpired === true;
			const serverEnabled = canEdit ? connected : conn?.enabled === true;
			const enabled = !authExpired && (Object.prototype.hasOwnProperty.call(optimisticMcp, key) ? optimisticMcp[key] : serverEnabled);
			const toggling = pendingMcpToggles[key] === true;
			const isExpanded = globalExpanded.has(key);
			const toolsList = info?.tools || [];
			const disabledTools = info?.disabledTools || [];

			const onToggleServer = async () => {
				if (toggling) return;
				if (authExpired) return onGear(true);
				const nextEnabled = !serverEnabled;
				setOptimisticMcp(prev => ({ ...prev, [key]: nextEnabled }));
				setPendingMcpToggles(prev => ({ ...prev, [key]: true }));
				try {
					const url = canEdit
						? "/mcps/toggle"
						: `/plugins/${encodeURIComponent(owner)}/connectors/${encodeURIComponent(name)}/toggle`;
					const payload = canEdit ? { name, enabled: nextEnabled } : { enabled: nextEnabled };
					const res = await api(url, { method: "POST", body: JSON.stringify(payload) });
					if (res && res.ok === false) {
						setOptimisticMcp(prev => { const n = { ...prev }; delete n[key]; return n; });
						if (res.authExpired) {
							onGear(true);
							await (canEdit ? refreshMcps() : refreshState());
							return;
						}
						showToast("操作失败", res.error || "请稍后重试", { restart: false });
						return;
					}
					if (nextEnabled) {
						if (String(transport || "stdio").toLowerCase() === "stdio") {
							clearMcpRefreshCooldown(key);
							queueStdioForceRefresh(key);
						} else {
							markMcpRefreshCooldown(key);
						}
					} else {
						bumpMcpToolsSeq(key);
					}
					if (canEdit) await refreshMcps();
					else if (res?.plugin && patchPluginInState) {
						patchPluginInState(res.plugin);
						void refreshState();
					} else {
						await refreshState();
					}
				} catch (err) {
					setOptimisticMcp(prev => { const n = { ...prev }; delete n[key]; return n; });
					showToast("操作失败", cleanError(err), { restart: false });
				} finally {
					setOptimisticMcp(prev => { const n = { ...prev }; delete n[key]; return n; });
					setPendingMcpToggles(prev => ({ ...prev, [key]: false }));
				}
			};

			// Both kinds open the editor directly; plugin-owned connectors save
			// through the connector auth route instead of the user-MCP route.
			const onGear = (expired = authExpired) => {
				const auth = expired ? { authExpired: true, oauthAuthenticated: false } : {};
				if (canEdit) {
					setEditMcp({ ...opts.row, ...auth });
					setEditMcpOwner(null);
				} else {
					setEditMcp({ ...conn, ...auth, name, transport: transport || "stdio" });
					setEditMcpOwner(owner);
				}
				setMcpDialog(true);
			};

			// Blank area of a plugin row opens the plugin's connectors page.
			// Buttons inside the row keep their own handlers.
			const onRowClick = canEdit ? undefined : (e) => {
				if (e.target.closest("button, .cpm-mcp-tools-panel")) return;
				if (record) openManage(record, view, "connectors");
			};

			return h("div", {
				key,
				onClick: onRowClick,
				style: {
					display: "flex", flexDirection: "column", padding: "12px 18px",
					borderTop: first ? "none" : "1px solid var(--cpm-border)",
					cursor: canEdit ? undefined : "pointer",
				},
			},
				h("div", { style: { display: "flex", alignItems: "center", gap: 10 } },
					// Outside the wrapping label group on purpose: inside it the extra
					// 32px (24px box + 8px gap) tips "N tools enabled" onto a second
					// line in a narrow pane, which grows the row and makes the whole
					// left side look top-aligned. As a sibling it is centered by the
					// row exactly like the gear and the switch.
					ownerPlugin && h("span", {
						className: "cpm-connector-owner-icon",
						title: ownerPlugin.displayName || ownerPlugin.name || owner,
					}, h(PluginIcon, { plugin: ownerPlugin, isDark, eager: true, preferPreview: true })),
					// Baseline alignment, not center: the name is 14px/600 while the
					// pill and the tool count are 11–11.5px, and centering each box
					// leaves the smaller text sitting a couple of pixels high — the
					// name reads as sagging below its own labels. One shared text
					// baseline fixes all three at once. `align-items: center` still
					// centers the icon and the right-hand buttons on the row.
					h("div", { style: { flex: 1, minWidth: 0, display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" } },
						h("span", { style: { fontSize: 14, fontWeight: 600, color: "var(--cpm-text)" } }, name),
						opts.badge && h("span", { className: "cpm-badge" }, opts.badge),
						// inline-flex so the pill's text baseline is the one that aligns,
						// instead of the padded box being pushed around as a block.
						h("span", { style: { display: "inline-flex", alignItems: "center", fontSize: 11, lineHeight: "16px", padding: "2px 8px", borderRadius: 6, background: "var(--cpm-pill-bg)", color: "var(--cpm-text)", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", flexShrink: 0 } }, transport === "stdio" ? "stdio" : "http"),
						authExpired && h("span", { className: "cpm-mcp-auth-expired" }, "凭证已过期"),
							enabled && h(McpDiscoveryStatus, { info, expanded: isExpanded,
								onExpand: () => toggleGlobalExpand(owner, name), onRetry: () => loadGlobalTools(owner, name, true) }),
					),
					h("button", {
						type: "button",
						className: "cpm-icon-btn",
						title: "编辑 MCP 配置",
						style: { width: 30, height: 30, borderRadius: 10 },
						onClick: () => onGear(),
					}, h(IconSettings, { size: 15 })),
					h("button", {
						type: "button",
						className: "cpm-toggle" + (enabled ? " on" : ""),
						"aria-label": authExpired ? `重新登录 ${name}` : (enabled ? "停用" : "启用"),
						"aria-haspopup": authExpired ? "dialog" : undefined,
						"aria-busy": toggling,
						disabled: toggling,
						onClick: onToggleServer,
					}),
				),
						isExpanded && enabled && info && !info.loading && !info.error && h(McpToolsPanel, {
					loading: info?.loading,
					error: info?.error,
					tools: toolsList,
					disabledTools,
						onRetry: () => loadGlobalTools(owner, name, true),
					onHoverTool: (tool, rect, anchor, pointer, keyboard) => globalHover.enter({ owner, connectorName: name, tool, rect }, anchor, pointer, keyboard),
					onHoverEnd: (anchor) => globalHover.leave(anchor),
					onToggleTool: (toolName) => toggleGlobalTool(owner, name, toolName),
				}),
			);
		};

		const [confirmRemoveSource, setConfirmRemoveSource] = useState(null);
		const [installFor, setInstallFor] = useState(null);
		const installDialogBusyRef = useRef(false);
		useEffect(() => {
			if (!installFor) installDialogBusyRef.current = false;
		}, [installFor]);
		const installingNamesRef = useRef(new Set());
		const [installingNames, setInstallingNames] = useState(() => new Set());
		const isPluginInstalling = (name) => installingNames.has(String(name || "").toLowerCase());
		const [hoveredPreview, closePluginHover, pluginHover] = useHoverPreview(240);
		const installedByName = useMemo(() => new Map(state.plugins.map(plugin => [plugin.name, plugin])), [state.plugins]);
		const resolveMarketplaceIcon = useMemo(() => createMarketplaceIconResolver(installedByName, state.sources), [installedByName, state.sources]);
		const gridRef = useRef(null);
		const mcpGridRef = useRef(null);
		const detailContainerRef = useRef(null);
		const tabsRef = useRef(null);
		const tabRefs = useRef({});
		const [tabsMaskClass, setTabsMaskClass] = useState("");
		const [gridMaskClass, setGridMaskClass] = useState("");
		// Detail View Data Fetching & LRU Cache
		const [detail, setDetail] = useState(null);
		const detailCacheRef = useRef({});
		const detailEpochRef = useRef({});
		const invalidateSourceDetailCache = useCallback((sourceId) => {
			if (!sourceId) return;
			detailEpochRef.current[sourceId] = (detailEpochRef.current[sourceId] || 0) + 1;
			if (detailCacheRef.current) {
				const prefix = `${sourceId}:`;
				for (const k of Object.keys(detailCacheRef.current)) {
					if (k.startsWith(prefix)) delete detailCacheRef.current[k];
				}
			}
		}, []);
		const omitSourceKey = (prev, removedId) => {
			if (!prev || typeof prev !== "object") return prev;
			const next = { ...prev };
			delete next[removedId];
			return next;
		};
		const stripDeletedSource = (prev, removedId) => {
			if (!prev || typeof prev !== "object") return prev;
			const next = { ...prev };
			if (Array.isArray(prev.sources)) {
				next.sources = prev.sources.filter((s) => s && s.id !== removedId);
			}
			if (Array.isArray(prev.tabOrder)) {
				next.tabOrder = prev.tabOrder.filter((id) => id !== removedId);
			}
			return next;
		};
		const syncCachedStore = (storeKey, storageKey, fallbackValue, transform) => {
			let base = SESSION_STORE[storeKey];
			if (!base || typeof base !== "object") {
				try {
					const raw = localStorage.getItem(storageKey);
					base = raw ? JSON.parse(raw) : null;
				} catch {
					base = null;
				}
			}
			if ((!base || typeof base !== "object") && fallbackValue && typeof fallbackValue === "object") {
				base = fallbackValue;
			}
			if (!base || typeof base !== "object") return;
			const next = transform(base);
			SESSION_STORE[storeKey] = next;
			try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
		};

		const prefetchDetail = useCallback((sourceId, pluginName) => {
				if (!sourceId || !pluginName || sourceId === "skills-local") return;
			const cacheKey = `${sourceId}:${pluginName}`;
			if (!detailCacheRef.current[cacheKey]) {
				const epoch = detailEpochRef.current[sourceId] || 0;
				api("/plugins/" + encodeURIComponent(sourceId) + "/" + encodeURIComponent(pluginName))
					.then((body) => {
						if ((detailEpochRef.current[sourceId] || 0) !== epoch) return;
						if (body && body.plugin) {
							detailCacheRef.current[cacheKey] = body.plugin;
						}
					})
					.catch(() => {});
			}
		}, []);

		const updateGridMask = useCallback(() => {
			const el = mcpGridRef.current || gridRef.current;
			if (!el) return;
			const maxScroll = el.scrollHeight - el.clientHeight;
			setGridMaskClass(maxScroll > 4 && el.scrollTop < maxScroll - 4 ? " mask-bottom" : "");
		}, []);

		const scrollContentToTop = useCallback(() => {
			if (gridRef.current && gridRef.current.scrollTop > 0) {
				smoothScrollToTop(gridRef.current, 280, updateGridMask);
			}
			if (detailContainerRef.current && detailContainerRef.current.scrollTop > 0) {
				smoothScrollToTop(detailContainerRef.current, 280);
			}
		}, [updateGridMask]);

		const selectPluginFilter = useCallback((next, restoreFocus = true) => {
			setOpenTopMenu(null);
			if (restoreFocus) filterButtonRef.current?.focus?.();
			if (next === "all" && !showingUpdates && !installedFilterSources.has(activeSourceId)) return;
			const scrollTops = SESSION_STORE.scrollTops ||= {};
			if (next === "all") {
				for (const sourceId of installedFilterSources) delete scrollTops[sourceId];
				setInstalledFilterSources(new Set());
			} else if (next === "installed") {
				setInstalledFilterSources(new Set(installedFilterSources).add(activeSourceId));
			} else if (hasNewUpdates) {
				const seen = new Map(seenPluginUpdates);
				for (const { key, version } of availableUpdates.values()) {
					if (compareSemver(version, seen.get(key)) > 0) seen.set(key, version);
				}
				SESSION_STORE.seenPluginUpdates = seen;
				setSeenPluginUpdates(seen);
				try { localStorage.setItem(STORAGE_KEY_SEEN_UPDATES, JSON.stringify([...seen])); } catch {}
			}
			SESSION_STORE.showingUpdates = next === "updates";
			setShowingUpdates(SESSION_STORE.showingUpdates);
			scrollTops[activeSourceId] = 0;
			scrollContentToTop();
		}, [showingUpdates, installedFilterSources, activeSourceId, setInstalledFilterSources, hasNewUpdates, availableUpdates, seenPluginUpdates, scrollContentToTop]);

		useEffect(() => {
			if (showingUpdates && totalUpdates === 0) selectPluginFilter("all", false);
		}, [showingUpdates, totalUpdates, selectPluginFilter]);

		// Measure the committed rows before paint, including navigation back to
		// a remounted grid. A timer/rAF here exposes the previous view's mask.
		useSafeLayoutEffect(() => { updateGridMask(); });
		useEffect(() => {
			updateGridMask();
			const el = gridRef.current;
			const observer = el && typeof ResizeObserver === "function" ? new ResizeObserver(updateGridMask) : null;
			if (observer) { observer.observe(el); Array.from(el.children).forEach(child => observer.observe(child)); }
			window.addEventListener("resize", updateGridMask);
			return () => {
				observer?.disconnect();
				window.removeEventListener("resize", updateGridMask);
			};
		}, [activeSourceId, rows, filter, query, view?.type, mcpsOpen, updateGridMask]);

		const isScrollingRef = useRef(false);
		const lastCatalogScrollRef = useRef(0);
		const scrollTimerRef = useRef(null);
		const pendingHoverRef = useRef(null);

		const triggerPendingHover = useCallback(() => {
			if (!pendingHoverRef.current || !gridRef.current) return;
			const { plugin, el } = pendingHoverRef.current;
			if (el && document.body.contains(el)) {
				const rect = el.getBoundingClientRect();
				const gridRect = gridRef.current.getBoundingClientRect();
				if (rect.bottom >= gridRect.top + 8 && rect.top <= gridRect.bottom - 8) {
					pluginHover.enter({ plugin, rect, gridRect }, el, pendingHoverRef.current.point);
					if (!installedByName.has(plugin.name)) prefetchDetail(plugin.sourceId || activeSourceId, plugin.name);
				}
			}
		}, [activeSourceId, installedByName, prefetchDetail, pluginHover]);

		const handleCardMouseEnter = useCallback((p, el, point) => {
			pendingHoverRef.current = { plugin: p, el, point };
			if (isScrollingRef.current) {
				return;
			}
			triggerPendingHover();
		}, [triggerPendingHover]);

		const handleCardMouseLeave = useCallback((p) => {
			if (pendingHoverRef.current && (!p || pendingHoverRef.current.plugin.id === p.id)) {
				pendingHoverRef.current = null;
			}
			pluginHover.leave();
		}, [pluginHover]);

		const updateTabsMask = useCallback(() => {
			const el = tabsRef.current;
			if (!el) return;
			const { scrollLeft, scrollWidth, clientWidth } = el;
			const maxScroll = scrollWidth - clientWidth;
			if (maxScroll <= 2) {
				setTabsMaskClass("");
				return;
			}
			const canScrollLeft = scrollLeft > 2;
			const canScrollRight = scrollLeft < maxScroll - 2;

			if (canScrollLeft && canScrollRight) {
				setTabsMaskClass(" mask-both");
			} else if (canScrollRight) {
				setTabsMaskClass(" mask-right");
			} else if (canScrollLeft) {
				setTabsMaskClass(" mask-left");
			} else {
				setTabsMaskClass("");
			}
		}, []);

		// Native wheel listener for smooth horizontal tab scrolling with passive: false
		useEffect(() => {
			const el = tabsRef.current;
			if (!el) return;

			const handleWheel = (e) => {
				const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
				if (Math.abs(delta) < 0.1) return;

				const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
				if (maxLeft <= 0) return;

				e.preventDefault();
				e.stopPropagation();

				if (hoveredPreview) closePluginHover();

				const baseLeft = (currentTabAnim && currentTabTarget !== null) ? currentTabTarget : el.scrollLeft;
				const targetLeft = Math.max(0, Math.min(maxLeft, baseLeft + delta));
				smoothScrollTabsTo(el, targetLeft, 180, updateTabsMask);
			};

			el.addEventListener("wheel", handleWheel, { passive: false });
			return () => {
				el.removeEventListener("wheel", handleWheel);
			};
		}, [hoveredPreview, updateTabsMask, state.sources]);

		useEffect(() => {
			closePluginHover();
		}, [activeSourceId, view?.type]);

		const activeTabId = isMcpTab ? "__mcps" : activeSourceId;
		const prevTabIdRef = useRef(activeTabId);
		const pendingRevealTabRef = useRef(null);
		const didRestoreTabScrollRef = useRef(false);
		const tabsScrollLeftRef = useRef(typeof SESSION_STORE.tabsScrollLeft === "number" ? SESSION_STORE.tabsScrollLeft : 0);

		const scrollActiveTabIntoView = useCallback((tabId, animated = true) => {
			const container = tabsRef.current;
			const tabEl = tabRefs.current[tabId];
			if (!container || !tabEl) return;

			const baseScroll = (currentTabAnim && currentTabTarget !== null) ? currentTabTarget : container.scrollLeft;
			const targetScroll = computeTabRevealScrollLeft(container, tabEl, baseScroll);
			if (targetScroll === null) return;

			if (Math.abs(targetScroll - container.scrollLeft) > 1) {
				if (animated) {
					smoothScrollTabsTo(container, targetScroll, 280, updateTabsMask);
				} else {
					if (currentTabAnim) {
						cancelAnimationFrame(currentTabAnim);
						currentTabAnim = null;
					}
					currentTabTarget = null;
					container.scrollLeft = targetScroll;
					tabsScrollLeftRef.current = targetScroll;
					if (didRestoreTabScrollRef.current) SESSION_STORE.tabsScrollLeft = targetScroll;
					updateTabsMask();
				}
			} else {
				updateTabsMask();
			}
		}, [updateTabsMask]);

		const restoreOrRevealTabScroll = useCallback(() => {
			const container = tabsRef.current;
			if (!container) return;
			if (didRestoreTabScrollRef.current) {
				if (pendingRevealTabRef.current && tabRefs.current[pendingRevealTabRef.current]) {
					const pendingId = pendingRevealTabRef.current;
					pendingRevealTabRef.current = null;
					scrollActiveTabIntoView(pendingId, true);
				}
				updateTabsMask();
				return;
			}
			// Wait until the tab strip has a measurable box before locking in initial scroll.
			if (container.clientWidth <= 0) return;
			currentTabTarget = null;
			const saved = SESSION_STORE.tabsScrollLeft;
			if (typeof saved === "number") {
				if (container.scrollWidth > container.clientWidth || state.sources.length > 0 || showMcpTab) {
					const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
					const restored = Math.max(0, Math.min(maxScroll, saved));
					container.scrollLeft = restored;
					tabsScrollLeftRef.current = restored;
					didRestoreTabScrollRef.current = true;
					updateTabsMask();
				}
				return;
			}
			if (tabRefs.current[activeTabId]) {
				didRestoreTabScrollRef.current = true;
				scrollActiveTabIntoView(activeTabId, false);
				tabsScrollLeftRef.current = container.scrollLeft;
				SESSION_STORE.tabsScrollLeft = container.scrollLeft;
				return;
			}
			updateTabsMask();
		}, [activeTabId, state.sources.length, showMcpTab, scrollActiveTabIntoView, updateTabsMask]);

		useSafeLayoutEffect(() => {
			updateTabsMask();
			const el = tabsRef.current;
			const onTabsResize = () => {
				if (!didRestoreTabScrollRef.current) restoreOrRevealTabScroll();
				else updateTabsMask();
			};
			const observer = el && typeof ResizeObserver === "function" ? new ResizeObserver(onTabsResize) : null;
			if (observer) observer.observe(el);
			window.addEventListener("resize", onTabsResize);
			return () => {
				observer?.disconnect();
				window.removeEventListener("resize", onTabsResize);
			};
		}, [updateTabsMask, restoreOrRevealTabScroll, state.sources, showMcpTab, activeTabId, view?.type]);

		useSafeLayoutEffect(() => {
			if (view?.type === "browse" || !view?.type) {
				updateTabsMask();
			}
		}, [view?.type, updateTabsMask]);

		useEffect(() => {
			if (prevTabIdRef.current !== activeTabId) {
				prevTabIdRef.current = activeTabId;
				if (tabRefs.current[activeTabId]) {
					pendingRevealTabRef.current = null;
					scrollActiveTabIntoView(activeTabId, true);
				} else {
					pendingRevealTabRef.current = activeTabId;
				}
			}
		}, [activeTabId, scrollActiveTabIntoView]);

		// Restore or initially reveal the active tab once on mount, and never
		// clobber the user's current tab scroll when `state.sources` refreshes
		// (e.g. entering ManagePage or background polling).
		useSafeLayoutEffect(() => {
			restoreOrRevealTabScroll();
		}, [restoreOrRevealTabScroll, state.sources]);

		useEffect(() => {
			const el = tabsRef.current;
			if (!el) return;
			const handler = () => {
				tabsScrollLeftRef.current = el.scrollLeft;
				if (didRestoreTabScrollRef.current) SESSION_STORE.tabsScrollLeft = el.scrollLeft;
			};
			el.addEventListener("scroll", handler, { passive: true });
			return () => el.removeEventListener("scroll", handler);
		}, []);

		useEffect(() => {
			return () => {
				if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
				if (!SESSION_STORE.panelUnmounting && didRestoreTabScrollRef.current) {
					const final = (currentTabAnim && currentTabTarget !== null)
						? currentTabTarget
						: tabsScrollLeftRef.current;
					SESSION_STORE.tabsScrollLeft = final;
				}
				if (currentTabAnim) {
					cancelAnimationFrame(currentTabAnim);
					currentTabAnim = null;
					currentTabTarget = null;
				}
			};
		}, []);

		// ────────────────────────────── Tab Long-Press Drag Reorder ──────────────────────────────
		const [dragState, setDragState] = useState(null);

		// Re-assert the mask whenever the drag state re-renders the tab bar.
		// The mask class now lives in React state, so it survives the className
		// swap to `is-dragging-mode` — imperative classList edits were being
		// wiped by React's className diff on every dragState change.
		// (`dragState` must be declared above this hook, not before updateTabsMask.)
		useSafeLayoutEffect(() => {
			updateTabsMask();
		}, [dragState?.active, updateTabsMask]);

		const dragLiveRef = useRef({
			active: false,
			isSnapping: false,
			sourceId: null,
			sourceName: "",
			fromIndex: -1,
			toIndex: -1,
			startX: 0,
			startY: 0,
			startScrollLeft: 0,
			lastClientX: 0,
			startOverlayX: 0,
			startOverlayY: 0,
			pointerOffsetX: 0,
			currentOverlayX: 0,
			currentOverlayY: 0,
			pointerId: null,
			baseSlots: [],
			draggedWidth: 0,
			draggedHeight: 0,
			slotSize: 0,
			scrollSpeed: 0,
			containerRect: null,
		});
		const longPressTimerRef = useRef(null);
		const autoScrollRafRef = useRef(null);
		const isLongPressTriggeredRef = useRef(false);
		const snapTimerRef = useRef(null);
		const snapFinishRef = useRef(null);
		const dragOverlayRef = useRef(null);

		const stopAutoScroll = useCallback(() => {
			if (autoScrollRafRef.current) {
				cancelAnimationFrame(autoScrollRafRef.current);
				autoScrollRafRef.current = null;
			}
		}, []);

		const updateDragPosition = useCallback((clientX) => {
			if (!dragLiveRef.current.active || dragLiveRef.current.isSnapping) return;
			const container = tabsRef.current;
			if (!container) return;

			const { pointerOffsetX, startOverlayY, fromIndex, baseSlots, draggedWidth } = dragLiveRef.current;
			const overlayX = clientX - pointerOffsetX;
			dragLiveRef.current.currentOverlayX = overlayX;

			const cRect = container.getBoundingClientRect();
			const curScroll = container.scrollLeft;

			// Visual center of dragged tab in container scroll content coordinate
			const contentCenter = (overlayX + (draggedWidth / 2)) - cRect.left + curScroll;
			let newIdx = fromIndex;
			let nearestDistance = Infinity;
			// Each candidate is where THIS tab's center would land after reordering,
			// not the original occupant's center. This keeps every insertion slot
			// reachable even when a short tab sits between two much wider tabs.
			// Frozen geometry also prevents animated neighbors feeding back on hit tests.
			for (const slot of baseSlots) {
				if (!slot) continue;
				const left = slot.offsetLeft + (slot.index > fromIndex ? slot.width - draggedWidth : 0);
				const distance = Math.abs(contentCenter - (left + draggedWidth / 2));
				if (distance < nearestDistance) {
					nearestDistance = distance;
					newIdx = slot.index;
				}
			}
			if (dragOverlayRef.current) {
				dragOverlayRef.current.style.transform = `translate3d(${overlayX}px, ${startOverlayY - 4}px, 0) scale(1.04)`;
			}
			// Pointer tracking stays off React's render path. Only crossing an
			// insertion boundary needs to render a new surrounding-tab preview.
			if (newIdx === dragLiveRef.current.toIndex) return;
			dragLiveRef.current.toIndex = newIdx;
			setDragState((prev) => prev ? {
				...prev,
				toIndex: newIdx,
				overlayX,
				overlayY: startOverlayY,
			} : null);
		}, []);

		const startAutoScroll = useCallback(() => {
			if (autoScrollRafRef.current) return;
			const step = () => {
				const container = tabsRef.current;
				const speed = dragLiveRef.current.scrollSpeed;
				if (!container || !dragLiveRef.current.active || dragLiveRef.current.isSnapping || Math.abs(speed) < 0.1) {
					autoScrollRafRef.current = null;
					return;
				}
				container.scrollLeft += speed;
				updateTabsMask();

				updateDragPosition(dragLiveRef.current.lastClientX);

				autoScrollRafRef.current = requestAnimationFrame(step);
			};
			autoScrollRafRef.current = requestAnimationFrame(step);
		}, [updateTabsMask, updateDragPosition]);

		const cancelOrResetDrag = useCallback(() => {
			if (longPressTimerRef.current) {
				clearTimeout(longPressTimerRef.current);
				longPressTimerRef.current = null;
			}
			stopAutoScroll();
			if (dragLiveRef.current.isSnapping && snapFinishRef.current) {
				snapFinishRef.current();
				return;
			}
			if (snapTimerRef.current) {
				clearTimeout(snapTimerRef.current);
				snapTimerRef.current = null;
			}
			snapFinishRef.current = null;

			const { pointerId } = dragLiveRef.current;
			const wasActive = dragLiveRef.current.active;
			dragLiveRef.current.active = false;
			dragLiveRef.current.isSnapping = false;
			dragLiveRef.current.pointerId = null;
			if (wasActive || pointerId !== null) {
				if (pointerId !== null) {
					try {
						const el = tabRefs.current[dragLiveRef.current.sourceId];
						if (el && typeof el.releasePointerCapture === "function") {
							el.releasePointerCapture(pointerId);
						}
					} catch {}
				}

				dragLiveRef.current.startX = 0;
				dragLiveRef.current.startY = 0;
				isLongPressTriggeredRef.current = false;
				setDragState(null);
				updateTabsMask();
			}
		}, [stopAutoScroll, updateTabsMask]);

		const handleTabPointerDown = useCallback((e, s, idx) => {
			if (e.button !== 0 || e.isPrimary === false) return;
			if (e.target && e.target.closest && e.target.closest(".cpm-tab-del-zone")) return;
			if (dragLiveRef.current.active || dragState) {
				cancelOrResetDrag();
			}
			if (!state.sources.some((item) => item.id !== s.id && tabRefs.current[item.id]?.isConnected)) return;

			const pointerId = e.pointerId;
			const clientX = e.clientX;
			const clientY = e.clientY;
			const targetEl = e.currentTarget;

			isLongPressTriggeredRef.current = false;
			if (snapTimerRef.current) {
				clearTimeout(snapTimerRef.current);
				snapTimerRef.current = null;
			}

			// Immediately initialize start coordinates and reset active state for clean subsequent drags
			dragLiveRef.current.startX = clientX;
			dragLiveRef.current.startY = clientY;
			dragLiveRef.current.lastClientX = clientX;
			dragLiveRef.current.pointerId = pointerId;
			dragLiveRef.current.sourceId = s.id;
			dragLiveRef.current.active = false;
			dragLiveRef.current.isSnapping = false;
			try { targetEl.setPointerCapture(pointerId); } catch {}

			if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
			longPressTimerRef.current = setTimeout(() => {
				longPressTimerRef.current = null;
				const cont = tabsRef.current;
				if (!cont || !targetEl.isConnected) return;
				if (currentTabAnim) cancelAnimationFrame(currentTabAnim);
				currentTabAnim = null;
				currentTabTarget = null;
				isLongPressTriggeredRef.current = true;
				if (targetEl && typeof targetEl.setPointerCapture === "function") {
					try { targetEl.setPointerCapture(pointerId); } catch {}
				}
				const cRect = cont.getBoundingClientRect();
				const tRect = targetEl.getBoundingClientRect();
				const curScroll = cont.scrollLeft;

				// Use one scroll-content coordinate system; offsetLeft may refer to
				// an ancestor outside this scroller. Hidden sources have no slot.
				const baseSlots = state.sources.map((item, mIdx) => {
					const el = tabRefs.current[item.id];
					if (!el || !el.isConnected || !el.getClientRects().length) return null;
					const rect = el.getBoundingClientRect();
					return {
						id: item.id,
						index: mIdx,
						offsetLeft: rect.left - cRect.left + curScroll,
						width: rect.width,
						height: rect.height || 30,
					};
				});

				const draggedSlot = baseSlots[idx];
				if (!draggedSlot) return;

				const startOverlayX = tRect.left;
				const startOverlayY = tRect.top;
				const pointerOffsetX = clientX - startOverlayX;
				const draggedWidth = draggedSlot.width;
				const draggedHeight = draggedSlot.height;
				const slotSize = draggedWidth + (parseFloat(getComputedStyle(cont).columnGap) || 0);

				dragLiveRef.current = {
					active: true,
					isSnapping: false,
					sourceId: s.id,
					sourceName: s.name,
					fromIndex: idx,
					toIndex: idx,
					startX: clientX,
					startY: clientY,
					startScrollLeft: curScroll,
					lastClientX: clientX,
					startOverlayX,
					startOverlayY,
					pointerOffsetX,
					currentOverlayX: startOverlayX,
					currentOverlayY: startOverlayY,
					pointerId,
					baseSlots,
					draggedWidth,
					draggedHeight,
					slotSize,
					scrollSpeed: 0,
					containerRect: cRect,
				};

				setDragState({
					active: true,
					isSnapping: false,
					sourceId: s.id,
					sourceName: s.name,
					fromIndex: idx,
					toIndex: idx,
					overlayX: startOverlayX,
					overlayY: startOverlayY,
					width: draggedWidth,
					height: draggedHeight,
					snapTargetX: startOverlayX,
					snapTargetY: startOverlayY,
				});
			}, 200);
		}, [state.sources, cancelOrResetDrag, dragState]);

		const handleTabPointerMove = useCallback((e) => {
			if (e.pointerId !== dragLiveRef.current.pointerId) return;
			if (longPressTimerRef.current && !dragLiveRef.current.active) {
				if (Math.hypot(e.clientX - dragLiveRef.current.startX, e.clientY - dragLiveRef.current.startY) > 8) {
					clearTimeout(longPressTimerRef.current);
					longPressTimerRef.current = null;
				}
				return;
			}
			if (!dragLiveRef.current.active || dragLiveRef.current.isSnapping) return;

			e.preventDefault();
			dragLiveRef.current.lastClientX = e.clientX;
			updateDragPosition(e.clientX);

			// Edge Auto-Scroll
			const cRect = dragLiveRef.current.containerRect;
			if (cRect) {
				if (e.clientX < cRect.left + 30) {
					dragLiveRef.current.scrollSpeed = -Math.min(10, Math.max(2, (cRect.left + 30 - e.clientX) * 0.3));
					startAutoScroll();
				} else if (e.clientX > cRect.right - 30) {
					dragLiveRef.current.scrollSpeed = Math.min(10, Math.max(2, (e.clientX - (cRect.right - 30)) * 0.3));
					startAutoScroll();
				} else {
					dragLiveRef.current.scrollSpeed = 0;
					stopAutoScroll();
				}
			}
		}, [startAutoScroll, stopAutoScroll, updateDragPosition]);

		const tabSelection = useRef(null);
		useSafeLayoutEffect(() => () => tabSelection.current?.abort(), [isDark, query, sortBy, filter]);
		const prepareMarketTab = useCallback((sourceId, catalog, signal) => {
			const pinned = SESSION_STORE.browseSortSnapshots[sourceId];
			const pinnedOrder = pinned?.filter === "all" && pinned.query === query && pinned.sortBy === sortBy;
			const installed = new Set(state.plugins.filter(plugin => plugin.sourceId !== sourceId || !pinnedOrder
				|| pinned.names.has(plugin.name)).map(plugin => plugin.name));
			const ranked = rankMarketRows(catalog, query, sortBy, plugin => installed.has(plugin.name));
			const screen = marketScreenRows(ranked, SESSION_STORE.scrollTops[sourceId]);
			return prepareCatalogScreen(sourceId, screen.map(resolveMarketplaceIcon), isDark, signal);
		}, [query, sortBy, state.plugins, resolveMarketplaceIcon, isDark]);
		const selectSourceTab = useCallback(async (sourceId) => {
			tabSelection.current?.abort();
			if (isMcpTab || sourceId !== activeSourceId) {
				const fromView = SESSION_STORE.view;
				if (sourceId !== "skills-local" && typeof Image === "function"
					&& !showingUpdates && !installedFilterSources.has(sourceId)) {
					const controller = new AbortController();
					tabSelection.current = controller;
					const before = SESSION_STORE.rows?.[sourceId];
					const epoch = detailEpochRef.current[sourceId] || 0;
					const isCurrent = () => tabSelection.current === controller
						&& (!controller.signal.aborted || controller.signal.reason?.name === "TimeoutError")
						&& SESSION_STORE.view === fromView
						&& (detailEpochRef.current[sourceId] || 0) === epoch
						&& SESSION_STORE.state.sources.some(source => source.id === sourceId);
					try {
						let catalog = before;
						await withCatalogPreparation(async signal => {
							if (!Array.isArray(catalog)) {
								const body = await loadMarketSource(sourceId, signal);
								if (!isCurrent()) return;
								if (!Array.isArray(body?.plugins)) throw new Error("未收到插件列表");
								rememberCatalogArtworkPreview(sourceId, body.artworkPreview);
								catalog = body.plugins;
							}
							if (isCurrent()) await prepareMarketTab(sourceId, catalog, signal);
						}, controller);
						if (!isCurrent()) return;
						if (catalog !== before && SESSION_STORE.rows?.[sourceId] === before) {
							(SESSION_STORE.checkedCatalogs ||= new Set()).add(sourceId);
							setRows(previous => previous?.[sourceId] === before ? { ...previous, [sourceId]: catalog } : previous);
						}
					} catch (error) {
						if (isCurrent()) showToast("加载失败", error.message, { restart: false });
						return;
					} finally {
						if (tabSelection.current === controller) tabSelection.current = null;
					}
				}
				if (gridRef.current && view.type === "browse") {
					SESSION_STORE.scrollTops[activeSourceId] = gridRef.current.scrollTop;
				}
				setActiveSourceId(sourceId);
				return;
			}
			scrollActiveTabIntoView(sourceId, true);
			SESSION_STORE.scrollTops[sourceId] = 0;
			scrollContentToTop();
		}, [isMcpTab, activeSourceId, view.type, setActiveSourceId, scrollActiveTabIntoView, scrollContentToTop,
			showingUpdates, installedFilterSources, loadMarketSource, setRows, prepareMarketTab, showToast]);

		const handleTabPointerUp = useCallback((e, s) => {
			if (dragLiveRef.current.isSnapping) return;
			if (dragLiveRef.current.pointerId !== null && e?.pointerId !== dragLiveRef.current.pointerId) return;
			if (longPressTimerRef.current) {
				clearTimeout(longPressTimerRef.current);
				longPressTimerRef.current = null;
			}
			stopAutoScroll();

			const wasActive = dragLiveRef.current.active;
			if (wasActive && Number.isFinite(e?.clientX)) updateDragPosition(e.clientX);
			const { fromIndex, toIndex, pointerId, baseSlots, draggedWidth } = dragLiveRef.current;
			// Mark the handoff before releasing capture: lostpointercapture is a
			// cancellation only while tracking, never during the settle animation.
			if (wasActive) dragLiveRef.current.isSnapping = true;

			if (e && e.currentTarget && typeof e.currentTarget.releasePointerCapture === "function" && pointerId !== null) {
				try { e.currentTarget.releasePointerCapture(pointerId); } catch {}
			}

			if (wasActive) {
				const container = tabsRef.current;
				const cRect = container ? container.getBoundingClientRect() : { left: 0, top: 0 };
				const curScroll = container ? container.scrollLeft : 0;

				let snapX = dragLiveRef.current.currentOverlayX;
				let snapY = dragLiveRef.current.startOverlayY;

				if (baseSlots && baseSlots[toIndex]) {
					const targetSlot = baseSlots[toIndex];
					if (toIndex > fromIndex) {
						snapX = cRect.left + (targetSlot.offsetLeft - curScroll) + targetSlot.width - draggedWidth;
					} else {
						snapX = cRect.left + (targetSlot.offsetLeft - curScroll);
					}
				}

				setDragState((prev) => prev ? {
					...prev,
					isSnapping: true,
					snapTargetX: snapX,
					snapTargetY: snapY,
				} : null);

				snapFinishRef.current = () => {
					if (!dragLiveRef.current.isSnapping) return;
					clearTimeout(snapTimerRef.current);
					snapFinishRef.current = null;
					const currentSources = SESSION_STORE.state?.sources || state.sources;
					const currentFrom = currentSources.findIndex((item) => item.id === baseSlots[fromIndex]?.id);
					const currentTo = currentSources.findIndex((item) => item.id === baseSlots[toIndex]?.id);
					if (currentFrom !== currentTo && currentFrom >= 0 && currentTo >= 0) {
						const scrollEl = tabsRef.current;
						if (scrollEl && typeof scrollEl.scrollLeft === "number") {
							if (typeof tabsScrollLeftRef === "object" && tabsScrollLeftRef) tabsScrollLeftRef.current = scrollEl.scrollLeft;
							SESSION_STORE.tabsScrollLeft = scrollEl.scrollLeft;
						}
						const newSources = [...currentSources];
						const [moved] = newSources.splice(currentFrom, 1);
						newSources.splice(currentTo, 0, moved);
						setState((prev) => ({ ...prev, sources: newSources }));
						SESSION_STORE.state = { ...(SESSION_STORE.state || {}), sources: newSources };
						try {
							localStorage.setItem(STORAGE_KEY_STATE, JSON.stringify(SESSION_STORE.state));
						} catch {}
						api("/sources/reorder", {
							method: "POST",
							body: JSON.stringify({ sourceIds: newSources.map((item) => item.id) }),
						}).catch(() => {});
						showToast("标签排序已更新", `已将「${moved.name}」移至第 ${currentTo + 1} 位`, { restart: false });
					}
					dragLiveRef.current.active = false;
					dragLiveRef.current.isSnapping = false;
					dragLiveRef.current.pointerId = null;
					dragLiveRef.current.startX = 0;
					dragLiveRef.current.startY = 0;
					isLongPressTriggeredRef.current = false;
					setDragState(null);
					snapTimerRef.current = null;
					updateTabsMask();
				};
				// transitionend is the normal completion path; the timer handles
				// interrupted transitions and reduced-motion (which has no event).
				const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
				snapTimerRef.current = setTimeout(() => snapFinishRef.current?.(), reducedMotion ? 0 : 320);
				return;
			}

			if (!isLongPressTriggeredRef.current && s) selectSourceTab(s.id);
		}, [state.sources, selectSourceTab, setState, showToast, stopAutoScroll, updateTabsMask, updateDragPosition]);

		useEffect(() => {
			const handleWindowBlurOrCancel = () => {
				cancelOrResetDrag();
			};

			const handleGlobalPointerUp = (e) => {
				if ((dragLiveRef.current.active || longPressTimerRef.current) && !dragLiveRef.current.isSnapping) {
					handleTabPointerUp(e, null);
				}
			};

			window.addEventListener("blur", handleWindowBlurOrCancel);
			window.addEventListener("pointerup", handleGlobalPointerUp);
			window.addEventListener("pointercancel", handleWindowBlurOrCancel);
			document.addEventListener("visibilitychange", handleWindowBlurOrCancel);

			return () => {
				window.removeEventListener("blur", handleWindowBlurOrCancel);
				window.removeEventListener("pointerup", handleGlobalPointerUp);
				window.removeEventListener("pointercancel", handleWindowBlurOrCancel);
				document.removeEventListener("visibilitychange", handleWindowBlurOrCancel);
				if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
				if (autoScrollRafRef.current) cancelAnimationFrame(autoScrollRafRef.current);
			};
		}, [cancelOrResetDrag, handleTabPointerUp]);
		useEffect(() => () => {
			clearTimeout(snapTimerRef.current);
			snapFinishRef.current = null;
		}, []);

		const cleanError = (err) => {
			if (!err) return "操作失败";
			let msg = String(err.message || err).replace(/^Error:\s*/i, "").trim();
			if (msg.length > 50) msg = msg.slice(0, 48) + "…";
			return msg;
		};

		// MCP is a separate surface; keep the source's list/detail view intact
		// underneath it so returning to that source resumes the same page.
		const isBrowse = mcpsOpen || !view || view.type === "browse";
		const isSourceBrowse = isBrowse && !mcpsOpen;

		// Per-source Scroll restoration and wheel scroll suppression
		const onGridWheel = useCallback(() => {
			pluginHover.suspend();
			isScrollingRef.current = true;
			if (hoveredPreview) closePluginHover();

			if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
			scrollTimerRef.current = setTimeout(() => {
				isScrollingRef.current = false;
				if (pendingHoverRef.current) {
					triggerPendingHover();
				}
			}, 180);
		}, [hoveredPreview, triggerPendingHover]);

		const onGridScroll = useCallback((e) => {
			lastCatalogScrollRef.current = Date.now();
			pluginHover.suspend();
			isScrollingRef.current = true;
			if (hoveredPreview) closePluginHover();

			if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
			scrollTimerRef.current = setTimeout(() => {
				isScrollingRef.current = false;
				if (pendingHoverRef.current) {
					triggerPendingHover();
				}
			}, 180);

			updateGridMask();
			const waitingForCatalog = filter === "all" && pendingScrollTopRef.current?.type === "restore" && !Array.isArray(rows?.[activeSourceId]);
			if (e && e.target && isBrowse && !waitingForCatalog) {
				const top = e.target.scrollTop;
				if (!SESSION_STORE.scrollTops) SESSION_STORE.scrollTops = {};
				SESSION_STORE.scrollTops[activeSourceId] = top;
			}
		}, [isBrowse, activeSourceId, filter, rows, hoveredPreview, updateGridMask, triggerPendingHover]);

		// Per-source scroll state.
		//
		// `pendingScrollTopRef` is the single source of truth for what the
		// grid should be scrolled to after the next commit:
		//   - { type: "restore" } — active source changed: back to the saved
		//     scrollTop for the source the user switched to.
		//   - { type: "reset", filter } — the current source switched
		//     between 全部插件 and 已安装: back to 0.
		//   - null               — nothing pending: installs, detail view
		//     open/close, plain re-renders leave scroll alone.
		//
		// The change detection uses dedicated last-* refs, NOT the pending
		// value: after the apply-step clears pending back to null, a fresh
		// unrelated re-render (e.g. the refreshState that follows an install)
		// must NOT re-detect "filter changed". Only genuine user-driven
		// changes set a new pending intent.
		//
		// Ref-based, so the apply-step only tracks the visible source surface
		// and source identity. The restore therefore never
		// fires spuriously on unrelated re-renders and never gets clobbered by
		// onGridScroll overwriting the store with a stale value.
		const pendingScrollTopRef = useRef(null);
		const lastActiveSourceRef = useRef(activeSourceId);
		const lastFilterRef = useRef(filter);
		const lastQueryRef = useRef(query);
		const prevIsBrowseRef = useRef(isSourceBrowse);
		const firstBrowseRenderRef = useRef(true);

		if (lastActiveSourceRef.current !== activeSourceId) {
			lastActiveSourceRef.current = activeSourceId;
			pendingScrollTopRef.current = { type: "restore" };
		}
		if (filter !== lastFilterRef.current) {
			lastFilterRef.current = filter;
			// A tab switch can change the remembered filter for the newly
			// active source. That must NOT win over the restore intent that
			// was just set above — switching tabs should put you back where
			// you left that source, not at the top. So only set reset when
			// there is no restore already pending for this commit.
			if (pendingScrollTopRef.current?.type !== "restore") {
				pendingScrollTopRef.current = { type: "reset", filter };
			}
		}
		if (lastQueryRef.current !== query) {
			lastQueryRef.current = query;
			pendingScrollTopRef.current = { type: "reset", filter };
		}
		// Details and MCP both unmount the source grid. Returning to either the
		// same source or another source must restore that source's saved position.
		if (isSourceBrowse && prevIsBrowseRef.current === false && !pendingScrollTopRef.current) {
			pendingScrollTopRef.current = { type: "restore" };
		}
		prevIsBrowseRef.current = isSourceBrowse;
		// A fresh panel mount can reuse a remembered source position. Management
		// round trips are handled by the source-surface transition above.
		if (firstBrowseRenderRef.current && isSourceBrowse && pendingScrollTopRef.current === null) {
			const saved = SESSION_STORE.scrollTops && SESSION_STORE.scrollTops[activeSourceId];
			if (typeof saved === "number") {
				pendingScrollTopRef.current = { type: "restore" };
			}
		}
		firstBrowseRenderRef.current = false;

		// `appliedScrollTopRef` records the position the layout effect just
		// applied (null = nothing pending). The rAF below re-asserts it once
		// after layout has fully settled, because the layout effect runs
		// synchronously after commit while the grid's content (installed
		// groups / market rows / late-loading avatars) may not be laid out
		// yet, and the browser clamps scrollTop when it exceeds the current
		// scrollHeight. Re-applying on the next frame makes the restore stick.
		//
		// NOTE: the apply layout effect deliberately depends on `isSourceBrowse`
		// and `activeSourceId` — a tab switch changes activeSourceId, and
		// that MUST trigger the restore. The change-detection (last-* refs)
		// above runs during render and only sets pending for genuine changes,
		// so a spurious re-render (install-triggered refreshState) won't
		// fire this.
		const appliedScrollTopRef = useRef(null);
		const hasSourceCatalog = filter !== "all" || Array.isArray(rows?.[activeSourceId]);
		useSafeLayoutEffect(() => {
			if (!isSourceBrowse || !gridRef.current) return;
			const pending = pendingScrollTopRef.current;
			if (!pending) return;
			if (pending.type === "reset" && pending.filter !== filter) return;
			const target = pending.type === "restore"
				? ((SESSION_STORE.scrollTops && SESSION_STORE.scrollTops[activeSourceId]) || 0)
				: 0;
			if (target && !hasSourceCatalog) return;
			// A scroll-to-top still animating from the source we are leaving
			// writes this shared container's scrollTop on every frame. It used
			// to stop itself by detecting that its container had been detached
			// — but the container now survives a source switch, so it would
			// keep dragging the new source to the old one's top (and each
			// intermediate value lands in that source's stored scrollTop).
			// Cancel it before restoring this source's own position.
			stopScrollTopAnim();
			// Capture sourceId so the follow-up rAF can re-validate against
			// this source's store value instead of a stale closure.
			appliedScrollTopRef.current = { sourceId: activeSourceId, target };
			gridRef.current.scrollTop = target;
			pendingScrollTopRef.current = null;
			updateGridMask();
		}, [isSourceBrowse, activeSourceId, filter, query, hasSourceCatalog, updateGridMask]);

		useEffect(() => {
			if (!isSourceBrowse) return;
			const applied = appliedScrollTopRef.current;
			if (applied === null) return;
			const { sourceId, target } = applied;
			const raf = requestAnimationFrame(() => {
				appliedScrollTopRef.current = null;
				// Only re-assert if the store still wants this position. If the
				// user scrolled elsewhere (wheel) or programmatically moved the
				// scroll to top (clicked the current tab / picked a filter) this
				// source's stored value differs, so skip — otherwise this would
				// undo the user's explicit scroll-to-top with a stale restore.
				if (gridRef.current && target > 0 && gridRef.current.scrollTop !== target) {
					const still = SESSION_STORE.scrollTops && SESSION_STORE.scrollTops[sourceId];
					if (still === target) {
						gridRef.current.scrollTop = target;
						updateGridMask();
					}
				}
			});
			return () => cancelAnimationFrame(raf);
		}, [isSourceBrowse, activeSourceId, filter, query, hasSourceCatalog, updateGridMask]);

		useEffect(() => {
			const onDocClick = (e) => {
				if (!e.target.closest(".cpm-filter") && !e.target.closest(".cpm-sort") && !e.target.closest(".cpm-add-btn") && !e.target.closest(".cpm-menu-pop")) {
					setOpenTopMenu(null);
				}
			};
			const onKeyDown = (e) => {
				if (e.key === "Escape") {
					if (openTopMenu === "filter") filterButtonRef.current?.focus?.();
					setOpenTopMenu(null);
				}
			};
			if (openTopMenu) {
				document.addEventListener("mousedown", onDocClick);
				document.addEventListener("keydown", onKeyDown);
				return () => {
					document.removeEventListener("mousedown", onDocClick);
					document.removeEventListener("keydown", onKeyDown);
				};
			}
		}, [openTopMenu]);

		useEffect(() => {
			setOpenTopMenu(null);
		}, [activeSourceId, mcpsOpen, view.type]);

		const loadMarket = useCallback(async (sourceId) => {
			if (!sourceId) return;
			const previous = SESSION_STORE.rows?.[sourceId];
			const epoch = detailEpochRef.current[sourceId] || 0;
			if (!previous) setLoadingSourceId(sourceId);
			try {
				const body = await loadMarketSource(sourceId);
				if ((detailEpochRef.current[sourceId] || 0) !== epoch) return;
				rememberCatalogArtworkPreview(sourceId, body.artworkPreview);
				const plugins = body.plugins || [];
				setRows(prev => prev?.[sourceId] !== previous || previous === plugins
					? prev : { ...prev, [sourceId]: plugins });
			} catch (e) {
				if ((detailEpochRef.current[sourceId] || 0) !== epoch) return;
				SESSION_STORE.checkedCatalogs?.delete(sourceId);
				if (!previous) showToast("加载失败", e.message, { restart: false });
			} finally {
				setLoadingSourceId(current => current === sourceId ? null : current);
			}
		}, [showToast, setRows, loadMarketSource]);

		useEffect(() => {
			if (!activeSourceId || activeSourceId === "skills-local") return;
			const checked = SESSION_STORE.checkedCatalogs ||= new Set();
			if (checked.has(activeSourceId)) return;
			checked.add(activeSourceId);
			void loadMarket(activeSourceId);
		}, [activeSourceId, loadMarket]);

		const currentSourceInstalledNames = useMemo(() => new Set((state.plugins || []).filter((p) => p.sourceId === activeSourceId).map((p) => p.name)), [state.plugins, activeSourceId]);
		const crossSourceInstalledNames = useMemo(() => new Set((state.plugins || []).filter(p => p.sourceId !== activeSourceId).map(p => p.name)), [state.plugins, activeSourceId]);
		// Each source retains its browsing order for this Hub session, including
		// tab navigation and panel remounts. Filtering or sorting takes a new
		// snapshot — derived here, committed below, so a render that React
		// discards leaves the session store untouched.
		const sortInstalledSnapshots = SESSION_STORE.browseSortSnapshots;
		const sortInstalledNames = useMemo(() => {
			const saved = sortInstalledSnapshots && sortInstalledSnapshots[activeSourceId];
			if (!saved || saved.filter !== filter || saved.query !== query || saved.sortBy !== sortBy) {
				return currentSourceInstalledNames;
			}
			// The captured order only ever loses names, never gains them: an
			// uninstall has to release the plugin's pinned slot at once (it drops
			// back into the current order like any other row), while an install
			// must still leave the list alone until the order is re-snapshotted.
			if (![...saved.names].some((n) => !currentSourceInstalledNames.has(n))) return saved.names;
			return new Set([...saved.names].filter((n) => currentSourceInstalledNames.has(n)));
		}, [sortInstalledSnapshots, activeSourceId, filter, query, sortBy, currentSourceInstalledNames]);
		// Only a new browsing order (or a tab switch) re-captures what is
		// installed. A plain install must leave the remembered order alone, so
		// the pruned set is never written back.
		useEffect(() => {
			if (!SESSION_STORE.browseSortSnapshots) SESSION_STORE.browseSortSnapshots = Object.create(null);
			const saved = SESSION_STORE.browseSortSnapshots[activeSourceId];
			if (saved && saved.filter === filter && saved.query === query && saved.sortBy === sortBy) return;
			SESSION_STORE.browseSortSnapshots[activeSourceId] = { filter, query, sortBy, names: currentSourceInstalledNames };
		}, [activeSourceId, filter, query, sortBy, currentSourceInstalledNames]);
		const installedNames = useMemo(() => new Set(state.plugins.map((p) => p.name)), [state.plugins]);
		const totalInstalledCount = Array.isArray(state?.plugins) ? state.plugins.length : 0;
		const currentSourcePlugins = useMemo(() => (rows && rows[activeSourceId]) || [], [rows, activeSourceId]);
		const totalSourcePluginsCount = currentSourcePlugins.length;

		// Grouped installed plugins and available updates across all sources. The active source's
		// installed plugins pin to the top of the manage view (mirroring the
		// browse view, where the active source is also foregrounded); the
		// remaining sources keep their stored order in `state.sources`.
		const installedSourceGroups = useMemo(() => {
			if (filter === "all") return [];

			const orderedSources = state.sources || [];
			const activeFirstSources = activeSourceId
				? [
					...orderedSources.filter((s) => s && s.id === activeSourceId),
					...orderedSources.filter((s) => s && s.id !== activeSourceId),
				]
				: orderedSources;

			const groups = [];

			for (const src of activeFirstSources) {
				let srcInstalled = state.plugins.filter((p) => p.sourceId === src.id && (filter === "installed" || availableUpdates.has(p.name)));
				if (srcInstalled.length === 0) continue; // If 0 installed, do NOT display this section!

				// Enrich each installed plugin record with market metadata if present
				srcInstalled = srcInstalled.map((p) => {
					const marketRow = (rows && rows[src.id]) ? rows[src.id].find((r) => r.name === p.name) : null;
					return marketRow ? { ...marketRow, ...p } : p;
				});

				// Search query filter
				if (query.trim()) {
					srcInstalled = srcInstalled
						.map((p) => ({ plugin: p, score: calcSearchScore(query, p) }))
						.filter((r) => r.score > 0)
						.sort((a, b) => b.score - a.score)
						.map((r) => r.plugin);
				}

				if (srcInstalled.length === 0) continue;

				// Sorting
				if (sortBy === "name-asc") {
					srcInstalled = [...srcInstalled].sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name));
				} else if (sortBy === "name-desc") {
					srcInstalled = [...srcInstalled].sort((a, b) => (b.displayName || b.name).localeCompare(a.displayName || a.name));
				}

				groups.push({
					source: src,
					plugins: srcInstalled,
				});
			}

			return groups;
		}, [filter, state.sources, state.plugins, activeSourceId, rows, query, sortBy, availableUpdates]);

		useEffect(() => {
			if (!view || view.type !== "detail" || !view.plugin) {
				setDetail(null);
				return;
			}
			const cacheKey = `${view.sourceId}:${view.plugin.name}`;
			const cached = detailCacheRef.current[cacheKey];
			if (cached && ((cached.skills && cached.skills.length > 0) || (cached.detail && cached.detail.skills && cached.detail.skills.length > 0))) {
				setDetail(cached);
				return;
			}
			// Set initial detail immediately from view.plugin so there is 0ms delay / no blank loading screen
			setDetail(view.plugin);
			let alive = true;
			const epoch = detailEpochRef.current[view.sourceId] || 0;
			api("/plugins/" + encodeURIComponent(view.sourceId) + "/" + encodeURIComponent(view.plugin.name))
				.then((body) => {
					if ((detailEpochRef.current[view.sourceId] || 0) !== epoch) return;
					if (body && body.plugin) {
						const fetchedDetail = body.plugin.detail || body.plugin;
						const merged = {
							...view.plugin,
							...body.plugin,
							detail: fetchedDetail,
							skills: (fetchedDetail && Array.isArray(fetchedDetail.skills) && fetchedDetail.skills.length > 0)
								? fetchedDetail.skills
								: (view.plugin.detail?.skills || view.plugin.skills || []),
							agents: (fetchedDetail && Array.isArray(fetchedDetail.agents) && fetchedDetail.agents.length > 0)
								? fetchedDetail.agents
								: (view.plugin.detail?.agents || view.plugin.agents || []),
							connectors: (fetchedDetail && Array.isArray(fetchedDetail.connectors) && fetchedDetail.connectors.length > 0)
								? fetchedDetail.connectors
								: (view.plugin.detail?.connectors || view.plugin.connectors || []),
							hooks: (fetchedDetail && Array.isArray(fetchedDetail.hooks) && fetchedDetail.hooks.length > 0)
								? fetchedDetail.hooks
								: (view.plugin.detail?.hooks || view.plugin.hooks || []),
							prompts: (fetchedDetail && Array.isArray(fetchedDetail.prompts) && fetchedDetail.prompts.length > 0)
								? fetchedDetail.prompts
								: (view.plugin.detail?.prompts || view.plugin.prompts || []),
						};
						if (merged.skills.length > 0 || merged.agents.length > 0) {
							detailCacheRef.current[cacheKey] = merged;
						}
						if (alive) setDetail(merged);
					}
				})
				.catch(() => {
					if (alive && (detailEpochRef.current[view.sourceId] || 0) === epoch) setDetail(view.plugin);
				});
			return () => { alive = false; };
		}, [view]);

		useDialogEscape(!!(installFor || addDialog || confirmRemoveSource || mcpDialog), () => {
			if (installFor && !installDialogBusyRef.current) setInstallFor(null);
			if (addDialog && !addDialogBusyRef.current) setAddDialog(false);
			if (confirmRemoveSource && !busy) setConfirmRemoveSource(null);
			if (mcpDialog) {
				setMcpDialog(false);
				setEditMcp(null);
				setEditMcpOwner(null);
			}
		});

		const cleanupRemovedSource = (removedId) => {
			invalidateSourceDetailCache(removedId);
			forgetCatalogArtwork(removedId);
			setOtherArtwork(previous => {
				if (!previous.has(removedId)) return previous;
				const remaining = new Map(previous);
				remaining.delete(removedId);
				return remaining;
			});
			const currentSources = SESSION_STORE.state?.sources || state.sources;
			const remainingSources = currentSources.filter((s) => s && s.id !== removedId);
			ensureActiveSource(remainingSources);
			const remainingFilters = new Set(SESSION_STORE.installedFilterSources);
			if (remainingFilters.delete(removedId)) setInstalledFilterSources(remainingFilters);
			for (const mapKey of ["sourceViews", "scrollTops", "browseSortSnapshots"]) {
				if (SESSION_STORE[mapKey]) delete SESSION_STORE[mapKey][removedId];
			}
			if (SESSION_STORE.checkedCatalogs) SESSION_STORE.checkedCatalogs.delete(removedId);
			addedGitSourceIds.current.delete(removedId);
			if (tabRefs?.current) delete tabRefs.current[removedId];
			setRows((prev) => omitSourceKey(prev, removedId));
			syncCachedStore("rows", STORAGE_KEY_ROWS, rows, (prev) => omitSourceKey(prev, removedId));
			setState((prev) => stripDeletedSource(prev, removedId));
			syncCachedStore("state", STORAGE_KEY_STATE, state, (prev) => stripDeletedSource(prev, removedId));
			const nextVisible = remainingSources.filter((s) => s.id !== "local" || hasLocalPlugins);
			return nextVisible[0]?.id || "";
		};

		const deleteLocalPlugin = async (plugin) => {
			if (!plugin?.name) return;
			try {
				const result = await api("/plugins/local/" + encodeURIComponent(plugin.name), { method: "DELETE" });
				if (result?.ok === false) {
					await refreshState();
					showToast("删除失败", result.error || "删除未能完成，请稍后重试", { restart: false });
					return;
				}
				const localName = state.sources.find((s) => s.id === "local")?.name || "Local Plugins";
				if (result?.sourceRemoved) {
					const nextSourceId = cleanupRemovedSource("local");
					showToast("已删除本地插件", `已删除「${plugin.displayName || plugin.name}」，空的「${localName}」标签页已自动移除`, { restart: false });
					setView({ type: "browse", sourceId: nextSourceId });
					try { await refreshState(); } catch {}
					return;
				}
				invalidateSourceDetailCache("local");
				const nextLocalPlugins = Array.isArray(result?.plugins)
					? result.plugins
					: ((SESSION_STORE.rows?.local || rows?.local || []).filter((p) => p?.name !== plugin.name));
				const nextCount = typeof result?.remainingCount === "number" ? result.remainingCount : nextLocalPlugins.length;
				const updateLocalRows = (prev) => ({ ...(prev || {}), local: nextLocalPlugins });
				const updateLocalCount = (prev) => {
					if (!prev || !Array.isArray(prev.sources)) return prev;
					return {
						...prev,
						sources: prev.sources.map((s) => (s && s.id === "local" ? { ...s, pluginCount: nextCount } : s)),
					};
				};
				setRows(updateLocalRows);
				syncCachedStore("rows", STORAGE_KEY_ROWS, rows, updateLocalRows);
				setState(updateLocalCount);
				syncCachedStore("state", STORAGE_KEY_STATE, state, updateLocalCount);
				showToast("已删除本地插件", `已从「${localName}」列表中移除「${plugin.displayName || plugin.name}」`, { restart: false });
				setView({ type: "browse", sourceId: "local" });
				try { await refreshState(); } catch {}
			} catch (e) {
				showToast("删除失败", cleanError(e), { restart: false });
			}
		};

		const removePlugin = async (pluginName) => {
			try {
				const result = await api("/plugins/" + encodeURIComponent(pluginName), { method: "DELETE" });
				if (result?.ok === false) {
					await refreshState();
					showToast("卸载失败", result.error || "卸载未能完成，请稍后重试", { restart: false });
					return;
				}
				clearMcpToolsCache((k) => k.startsWith(`${pluginName}::`));
				void showApplicationToast(showToast, result, "已卸载插件", "插件副本与技能注册已实时移除并生效。");
				setView({ type: "browse", sourceId: activeSourceId });
				await refreshState();
				onInstalled();
			} catch (e) {
				showToast("卸载失败", e.message, { restart: false });
			}
		};

		// Upgraded smart fuzzy search, filter, and sort
		const visible = useMemo(() => rankMarketRows(currentSourcePlugins, query, sortBy,
			plugin => sortInstalledNames.has(plugin.name) || crossSourceInstalledNames.has(plugin.name)),
		[currentSourcePlugins, query, sortBy, sortInstalledNames, crossSourceInstalledNames]);

		const marketGridOpen = isSourceBrowse && filter === "all" && activeSourceId !== "skills-local";
		const browseGridOpen = marketGridOpen || (isSourceBrowse && activeSourceId === "skills-local");
		const pagedMarket = marketGridOpen && visible.length >= MARKET_PAGE_THRESHOLD;
		useMarketGridResize(gridRef, activeSourceId, marketGridOpen);
		const currentDetailPlugin = detail || (view && view.type === "detail" ? view.plugin : null);
		const manageRecord = view.type === "manage" ? state.plugins.find(r => r.name === view.pluginName) : null;
		const artworkDetailKey = view.type === "detail" ? currentDetailPlugin : manageRecord?.name;
		const { icons: sourceArtwork, localReady, ready: artworkComplete, pending: artworkPending, fallbackNames, updatedAt: artworkUpdatedAt } = useCatalogArtwork(activeSourceId, rows?.[activeSourceId], lastCatalogScrollRef, artworkDetailKey);
		const [artworkRefreshes, setArtworkRefreshes] = useState(() => new Map());
		const artworkRefresh = artworkRefreshes.get(activeSourceId);
		const refreshedArtwork = artworkComplete && artworkRefresh?.pending && artworkUpdatedAt > artworkRefresh.after ? artworkUpdatedAt : null;
		useSafeLayoutEffect(() => {
			if (refreshedArtwork === null) return;
			forgetPreparedCatalogScreen(activeSourceId);
			setArtworkRefreshes(previous => new Map(previous).set(activeSourceId, { acceptedAt: refreshedArtwork }));
		}, [activeSourceId, refreshedArtwork]);
		const preparedIcons = refreshedArtwork === null ? readPreparedCatalogScreen(activeSourceId, isDark) : undefined;
		const catalogKey = JSON.stringify([activeSourceId, isDark, refreshedArtwork ?? artworkRefresh?.acceptedAt]);
		const presentation = useMemo(() => ({ catalogKey }), [marketGridOpen, catalogKey]);
		const [otherArtwork, setOtherArtwork] = useState(() => new Map());
		const rememberOtherArtwork = useCallback((id, icons) => {
			setOtherArtwork(previous => {
				if (previous.get(id) === icons) return previous;
				const recent = new Map(previous);
				recent.delete(id);
				if (recent.size >= 12) recent.delete(recent.keys().next().value);
				return recent.set(id, icons);
			});
		}, []);
		const relatedSources = new Set(isBrowse && filter !== "all" && !mcpsOpen ? installedSourceGroups.map(group => group.source.id) : []);
		if (!mcpsOpen && view.type === "manage" && manageRecord?.sourceId) relatedSources.add(manageRecord.sourceId);
		relatedSources.delete(activeSourceId);
		relatedSources.delete("skills-local");
		const artworkBySource = useMemo(() => new Map(state.sources.map(({ id }) => [id, id === activeSourceId ? sourceArtwork
			: catalogArtwork.get(id)?.icons || otherArtwork.get(id) || readCatalogArtworkSeed(id)?.icons])), [state.sources, activeSourceId, sourceArtwork, otherArtwork]);
		const artworkFor = (plugin) => artworkBySource.get(plugin?.sourceId || activeSourceId)?.[plugin?.name];
		const iconFor = (plugin) => {
			if (!plugin) return undefined;
			const listed = rows?.[plugin.sourceId || activeSourceId]?.find(row => row.name === plugin.name);
			return resolveMarketplaceIcon(listed || plugin);
		};
		useEffect(() => {
			if (marketGridOpen && sourceArtwork && artworkUpdatedAt && visible.length && !query.trim() && sortBy === "default") {
				saveCatalogArtworkHead(activeSourceId, sourceArtwork, marketScreenRows(visible), artworkUpdatedAt, artworkPending);
			}
		}, [marketGridOpen, artworkPending, artworkUpdatedAt, activeSourceId, sourceArtwork, visible, query, sortBy]);

		const refresh = async () => {
			if (isRefreshing) return;
			if (mcpsOpen) {
				setIsRefreshing(true);
				bgRefreshQueueRef.current?.clearPending();
				try {
					const [freshMcps, freshState] = await Promise.all([
						refreshMcps(),
						refreshState({ quiet: true }),
					]);
					if (browseUnmountedRef.current) return;
					bgRefreshQueueRef.current?.clearPending();
					if (freshMcps === null && freshState === null) {
						showToast("刷新失败", "无法获取最新 MCP 列表", { restart: false });
						return;
					}
					const latestMcps = Array.isArray(freshMcps) ? freshMcps : mcpsRef.current;
					const latestPlugins = Array.isArray(freshState?.plugins) ? freshState.plugins : (state?.plugins || []);
					const targets = [];
					const seenTargets = new Set();
					for (const m of (latestMcps || [])) {
						if (!m?.name || m.enabled !== true) continue;
						const key = `user-mcp::${m.name}`;
						if (seenTargets.has(key)) continue;
						seenTargets.add(key);
						targets.push({ owner: "user-mcp", name: m.name });
					}
					for (const rec of (latestPlugins || [])) {
						if (!rec?.name || rec.enabled === false) continue;
						for (const c of (Array.isArray(rec.connectors) ? rec.connectors : [])) {
							const obj = typeof c === "object" && c ? c : { name: String(c) };
							if (!obj.name || !String(obj.name).trim()) continue;
							if (obj.enabled !== true || (obj.pending && obj.connected !== true)) continue;
							const key = `${rec.name}::${obj.name}`;
							if (seenTargets.has(key)) continue;
							seenTargets.add(key);
							targets.push({ owner: rec.name, name: obj.name });
						}
					}
					if (targets.length === 0) {
						showToast("已刷新", "MCP 列表已更新", { restart: false });
						return;
					}
					const outcomes = await runWithConcurrency(
						targets,
						MCP_TOOLS_MANUAL_CONCURRENCY,
						(target) => loadGlobalTools(target.owner, target.name, true, { preserveDisplay: true }),
					);
					if (browseUnmountedRef.current) return;
					const failures = [];
					outcomes.forEach((outcome, idx) => {
						if (outcome && !outcome.ok && !outcome.superseded) {
							failures.push({ name: targets[idx].name, error: outcome.error });
						}
					});
					if (failures.length === 0) {
						showToast("已刷新", "MCP 工具列表已更新", { restart: false });
					} else if (failures.length < targets.length) {
						const preview = failures.slice(0, 3).map((f) => f.name).join("、");
						const suffix = failures.length > 3 ? ` 等 ${failures.length} 个` : "";
						showToast("部分 MCP 刷新失败", `${preview}${suffix} 保留了上次解析结果`, { restart: false });
					} else {
						const detailMsg = failures.length === 1 && failures[0].error
							? failures[0].error
							: `共 ${failures.length} 个已启用 MCP 刷新失败，已保留旧缓存`;
						showToast("刷新失败", detailMsg, { restart: false });
					}
				} catch (e) {
					if (!browseUnmountedRef.current) showToast("刷新失败", e.message, { restart: false });
				} finally {
					if (!browseUnmountedRef.current) setIsRefreshing(false);
				}
				return;
			}
			const refreshSourceId = activeSourceId;
			const artworkBefore = Math.max(catalogArtwork.get(refreshSourceId)?.updatedAt || 0,
				readCatalogArtworkSeed(refreshSourceId)?.updatedAt || 0);
			setIsRefreshing(true);
			if (detailEpochRef.current) {
				const seen = new Set(Object.keys(detailEpochRef.current));
				if (refreshSourceId) seen.add(refreshSourceId);
				for (const s of (state?.sources || [])) {
					if (s?.id) seen.add(s.id);
				}
				for (const id of seen) detailEpochRef.current[id] = (detailEpochRef.current[id] || 0) + 1;
			}
			if (detailCacheRef.current) detailCacheRef.current = {};
			try {
				if (!refreshSourceId) {
					await refreshState();
					return;
				}
				if (refreshSourceId === "skills-local") {
					const body = await api("/skills/refresh", { method: "POST" });
					setRows(prev => ({ ...(prev || {}), "skills-local": body.skills || [] }));
					await refreshState();
					showToast("已刷新", "Skills 列表已更新", { restart: false });
					return;
				}
				const installedSources = new Set(state.plugins.map((plugin) => plugin.sourceId));
				const targets = new Set([refreshSourceId]);
				for (const source of state.sources) {
					if (!source.virtual && installedSources.has(source.id)) targets.add(source.id);
				}
				const epochs = new Map(Array.from(targets, (id) => [id, detailEpochRef.current[id] || 0]));
				const results = await runWithConcurrency([...targets], 3, async (id) => {
					try {
						const body = await refreshMarketSource(id, id === refreshSourceId);
						if (body?.ok === false || !Array.isArray(body?.plugins)) throw new Error(body?.error || "未收到插件列表");
						return { id, plugins: body.plugins };
					} catch (error) {
						return { id, error };
					}
				});
				if (browseUnmountedRef.current) return;
				const current = results.filter(({ id }) => (detailEpochRef.current[id] || 0) === epochs.get(id));
				const loaded = current.filter((result) => !result.error);
				if (loaded.length) {
					if (loaded.some(({ id }) => id === refreshSourceId)) {
						setArtworkRefreshes(previous => new Map(previous).set(refreshSourceId, {
							acceptedAt: previous.get(refreshSourceId)?.acceptedAt, after: artworkBefore, pending: true,
						}));
					}
					const catalogs = Object.fromEntries(loaded.map(({ id, plugins }) => [id, plugins]));
					setRows((prev) => ({ ...prev, ...catalogs }));
				}
				const failures = current.filter((result) => result.error);
				if (failures.length) {
					const title = loaded.length ? "部分来源刷新失败" : "刷新失败";
					const message = failures.length === 1 ? failures[0].error.message : `${failures.length} 个插件来源未能刷新`;
					showToast(title, message, { restart: false });
				} else if (loaded.length) {
					showToast("已刷新", "市场清单已更新", { restart: false });
				}
			} catch (e) {
				showToast("刷新失败", e.message, { restart: false });
			} finally {
				setIsRefreshing(false);
			}
		};

			const removeUploadedSkill = async (skill) => {
				if (skillBusy) return;
				setSkillBusy(skill.id);
				try {
					const body = await api("/skills/uninstall", { method: "POST", body: JSON.stringify({ name: skill.name }) });
					setRows(prev => ({ ...(prev || {}), "skills-local": body.skills || [] }));
					setView({ type: "browse", sourceId: "skills-local" });
					showToast("Skill 已卸载", skill.name, { restart: false });
				} catch (e) { showToast("卸载失败", e.message, { restart: false }); }
				finally { setSkillBusy(null); }
			};

			const toggleSkill = async (skill, enabled) => {
			if (skillBusy) return;
			setSkillBusy(skill.id);
			const prevSkills = rows?.["skills-local"];
			if (Array.isArray(prevSkills)) {
				setRows(prev => ({ ...(prev || {}), "skills-local": prevSkills.map(s => s && s.id === skill.id ? { ...s, enabled } : s) }));
			}
			try {
					const body = await api("/skills/toggle", { method: "POST", body: JSON.stringify({ id: skill.id, enabled }) });
				setRows(prev => ({ ...(prev || {}), "skills-local": body.skills || [] }));
					showToast(enabled ? "Skill 已开启" : "Skill 已关闭", skill.name, { restart: false });
			} catch (e) {
				if (Array.isArray(prevSkills)) {
					setRows(prev => ({ ...(prev || {}), "skills-local": prevSkills }));
				}
				showToast("操作失败", e.message, { restart: false });
			}
			finally { setSkillBusy(null); }
		};

		const doInstall = async () => {
			const target = installFor;
			if (!target) return;
			const key = String(target.name || "").toLowerCase();
			if (installingNamesRef.current.has(key)) return;
			installingNamesRef.current.add(key);
			setInstallingNames((prev) => { const next = new Set(prev); next.add(key); return next; });
			try {
				const result = await api("/plugins/install", {
					method: "POST",
					body: JSON.stringify({
						sourceId: target.sourceId,
						pluginName: target.name,
					}),
				});
				const parts = [];
				if (result.skills && result.skills.length) parts.push(`${result.skills.length} 个技能`);
				if (result.subagents && result.subagents.length) parts.push(`${result.subagents.length} 个子代理`);
				else if (result.converted && result.converted.length) parts.push(`${result.converted.length} 个子代理`);
				if (result.connectors && result.connectors.length) parts.push(`${result.connectors.length} 个 MCP 服务`);
				const summary = parts.length ? `${parts.join("、")}已就绪。` : "插件已安装就绪。";
				void showApplicationToast(showToast, result, "安装完成", summary);
				setInstallFor((cur) => (cur && cur.name === target.name && cur.sourceId === target.sourceId ? null : cur));
				await refreshState();
				onInstalled();
			} catch (e) {
				showToast("安装失败", e.message, { restart: false });
			} finally {
				installingNamesRef.current.delete(key);
				setInstallingNames((prev) => { if (!prev.has(key)) return prev; const next = new Set(prev); next.delete(key); return next; });
			}
		};

		const closeManage = () => {
			// A removal can finish after the user has switched to another tab.
			if (SESSION_STORE.view !== view) return;
			setView(view.returnView || { type: "browse", sourceId: activeSourceId });
		};
		const openPlugin = useCallback((plugin) => {
			closePluginHover();
			if (gridRef.current) {
				if (!SESSION_STORE.scrollTops) SESSION_STORE.scrollTops = {};
				SESSION_STORE.scrollTops[activeSourceId] = gridRef.current.scrollTop;
			}
			const record = installedByName.get(plugin.name);
			if (record) openManage(record);
			else setView({ type: "detail", sourceId: activeSourceId, plugin });
		}, [activeSourceId, installedByName, openManage, setView, closePluginHover]);
		const onMarketHover = useCallback((event, plugin) => handleCardMouseEnter(plugin, event.currentTarget, {
			x: event.clientX, y: event.clientY, buttons: event.buttons,
		}), [handleCardMouseEnter]);
		const onMarketLeave = useCallback((_event, plugin) => handleCardMouseLeave(plugin), [handleCardMouseLeave]);
		const onMarketOpen = useCallback((_event, plugin) => openPlugin(plugin), [openPlugin]);
		const onMarketManage = useCallback((event, plugin) => { event.stopPropagation(); openPlugin(plugin); }, [openPlugin]);
		const onMarketInstall = useCallback((event, plugin) => {
			event.stopPropagation();
			closePluginHover();
			if (!installDialogBusyRef.current && !installingNamesRef.current.has(plugin.name.toLowerCase())) setInstallFor(plugin);
		}, [closePluginHover]);
		const marketCards = useMemo(() => marketGridOpen ? renderMarketCards(visible, (plugin, index) => {
			const installKey = plugin.name.toLowerCase();
			const hasPreview = sourceArtwork?.[plugin.name] || fallbackNames.has(plugin.name);
			const unresolved = artworkPending === true ? !localReady : artworkPending?.has?.(plugin.name);
			const prepared = preparedIcons?.get(plugin.name);
			const preparedIcon = prepared?.key === catalogIconIdentity(plugin) ? prepared.src : undefined;
			const wait = preparedIcon === undefined && !hasPreview && unresolved;
			return h(MarketplaceCard, {
				key: "plugin:" + plugin.id,
				plugin,
				marketplaceIndex: index,
				catalog: true,
				paged: pagedMarket,
				iconPlugin: resolveMarketplaceIcon(plugin),
				artwork: sourceArtwork?.[plugin.name],
				artworkPending: wait,
				presentation: wait ? null : presentation,
				preparedIcon,
				eagerIcon: index < 24,
				installed: installedNames.has(plugin.name),
				installing: installingNames.has(installKey),
				isDark,
				onMouseEnter: onMarketHover,
				onMouseLeave: onMarketLeave,
				onClick: onMarketOpen,
				onManage: onMarketManage,
				onInstall: onMarketInstall,
			});
		}) : null, [marketGridOpen, pagedMarket, visible, sourceArtwork, artworkPending, fallbackNames, localReady, presentation, preparedIcons, resolveMarketplaceIcon, installedNames, installingNames, isDark, onMarketHover, onMarketLeave, onMarketOpen, onMarketManage, onMarketInstall]);
		const updateInstalledPlugin = async (name) => {
			const pending = updatingPluginsRef.current;
			if (pending.has(name)) return;
			closePluginHover();
			pending.add(name);
			setUpdatingPlugins(new Set(pending));
			try {
				await performPluginUpdate(name, refreshState, showToast, patchPluginInState);
			} finally {
				pending.delete(name);
				if (!browseUnmountedRef.current) setUpdatingPlugins(new Set(pending));
			}
		};

		return h("div", { className: "cpm-main" },
			[...relatedSources].map(sourceId => h(CatalogArtworkSubscription, {
				key: sourceId, sourceId, rows: rows?.[sourceId], lastScroll: lastCatalogScrollRef, onChange: rememberOtherArtwork,
			})),
			// Top bar matching Claude official: Row 1 (Full width search) & Row 2 (Tabs on Left + Filter & Sort on Right)
			h("div", { className: "cpm-topbar" },
				h("div", { className: "cpm-topbar-row1" },
					h("div", { className: "cpm-search" },
						h(IconSearch),
						h("input", {
							placeholder: mcpsOpen ? "搜索 MCP 或连接器…" : "Search plugins...",
							value: mcpsOpen ? mcpQuery : query,
							onChange: (e) => (mcpsOpen ? setMcpQuery : setQuery)(e.target.value),
						}),
						h(ClearBtn, { value: mcpsOpen ? mcpQuery : query, onClear: () => (mcpsOpen ? setMcpQuery : setQuery)("") }),
					),
				),
				h("div", { className: "cpm-topbar-row2" },
					h("div", {
						ref: tabsRef,
						className: "cpm-topbar-left" + (dragState?.active ? " is-dragging-mode" : "") + tabsMaskClass,
						onScroll: updateTabsMask,
					},
						// MCP is a fixed entry pinned ahead of the source tabs; it has no
						// drag handlers, so it can never be reordered. It must also show
						// when only plugin-provided servers exist — the page lists both.
						showMcpTab && h("button", {
							key: "__mcps",
							ref: (el) => { tabRefs.current["__mcps"] = el; },
							className: "cpm-tab" + (isMcpTab ? " active" : ""),
							onClick: () => {
								if (isSourceBrowse && gridRef.current) {
									if (!SESSION_STORE.scrollTops) SESSION_STORE.scrollTops = {};
									SESSION_STORE.scrollTops[activeSourceId] = gridRef.current.scrollTop;
								}
								stopScrollTopAnim();
								setView(SESSION_STORE.mcpView);
								refreshMcps();
								if (isMcpTab) scrollActiveTabIntoView("__mcps", true);
							},
						}, h("span", null, "MCP")),
						state.sources.map((s, idx) => {
							if (s.id === "local" && !hasLocalPlugins) return null;
							const isBeingDragged = dragState?.active && dragState.sourceId === s.id;
							let tabTransform = undefined;
							let tabClassExtra = "";

							if (dragState?.active) {
								if (isBeingDragged) {
									tabClassExtra = " is-placeholder";
								} else {
									const slotSize = dragLiveRef.current.slotSize || (dragLiveRef.current.draggedWidth ? dragLiveRef.current.draggedWidth + 2 : 60);
									if (dragState.fromIndex < dragState.toIndex) {
										if (idx > dragState.fromIndex && idx <= dragState.toIndex) {
											tabTransform = `translate3d(${-slotSize}px, 0, 0)`;
										} else {
											tabTransform = "translate3d(0, 0, 0)";
										}
									} else if (dragState.fromIndex > dragState.toIndex) {
										if (idx >= dragState.toIndex && idx < dragState.fromIndex) {
											tabTransform = `translate3d(${slotSize}px, 0, 0)`;
										} else {
											tabTransform = "translate3d(0, 0, 0)";
										}
									} else {
										tabTransform = "translate3d(0, 0, 0)";
									}
									tabClassExtra = " is-shifting";
								}
							}

							return h("button", {
								key: s.id,
								ref: (el) => { tabRefs.current[s.id] = el; },
								className: "cpm-tab" + (s.id === activeSourceId && !isMcpTab ? " active" : "") + tabClassExtra,
								style: tabTransform ? { transform: tabTransform } : undefined,
								onPointerDown: (e) => handleTabPointerDown(e, s, idx),
								onPointerMove: handleTabPointerMove,
								onPointerUp: (e) => handleTabPointerUp(e, s),
								onPointerCancel: cancelOrResetDrag,
								onLostPointerCapture: (e) => {
									if (e.pointerId === dragLiveRef.current.pointerId && !dragLiveRef.current.isSnapping) cancelOrResetDrag();
								},
								onContextMenu: (e) => e.preventDefault(),
								onMouseDown: (e) => e.preventDefault(),
								onClick: (e) => { if (e.detail === 0) selectSourceTab(s.id); },
							},
								h("span", null, s.name),
								!s.virtual && h("span", {
									className: "cpm-tab-del-zone",
									onPointerDown: (e) => e.stopPropagation(),
									onClick: (e) => {
										e.stopPropagation();
										setConfirmRemoveSource(s);
									},
								},
									h("span", { className: "cpm-tab-close" },
										h("svg", {
											width: 8,
											height: 8,
											viewBox: "0 0 24 24",
											fill: "none",
											stroke: "currentColor",
											strokeWidth: 2.8,
											strokeLinecap: "round",
											strokeLinejoin: "round",
										},
											h("line", { x1: 18, y1: 6, x2: 6, y2: 18 }),
											h("line", { x1: 6, y1: 6, x2: 18, y2: 18 }),
										),
									),
								),
							);
						}),
					),
					h("div", { className: "cpm-topbar-right" },
						h("button", { className: "cpm-icon-btn" + (isRefreshing ? " is-refreshing" : ""), "aria-label": "刷新", onClick: refresh, disabled: isRefreshing }, h(IconRefresh)),
						activeSourceId && activeSourceId !== "skills-local" && h("div", { style: { position: "relative" } },
							h("button", {
								ref: filterButtonRef,
								type: "button",
								className: "cpm-filter" + (showFilter ? " open" : "") + (hasNewUpdates ? " has-new-updates" : ""),
								"aria-expanded": showFilter,
								"aria-label": hasNewUpdates ? `${filterLabel}，有新更新` : undefined,
								onClick: () => setOpenTopMenu((cur) => cur === "filter" ? null : "filter"),
							},
								h("span", null, filterLabel),
								h("span", { className: "cpm-filter-chevron" }, h(IconArrow)),
							),
							showFilter && h("div", { className: "cpm-menu-pop cpm-filter-menu", role: "group", "aria-label": "筛选插件" },
								h("button", { type: "button", className: "cpm-menu-item", "aria-pressed": filter === "all", onClick: () => selectPluginFilter("all") }, `全部插件 (${totalSourcePluginsCount})`),
								h("button", { type: "button", className: "cpm-menu-item", "aria-pressed": filter === "installed", onClick: () => selectPluginFilter("installed") }, `已安装 (${totalInstalledCount})`),
								totalUpdates > 0 && h("button", {
									type: "button",
									className: "cpm-menu-item cpm-updates-menu-item" + (hasNewUpdates ? " is-unread" : ""),
									"aria-pressed": filter === "updates",
									"aria-label": `可更新 (${totalUpdates})`,
									"aria-description": hasNewUpdates ? "有新更新" : undefined,
									onClick: () => selectPluginFilter("updates"),
								},
									h("span", null, "可更新"),
									h("span", { className: "cpm-updates-count" },
										hasNewUpdates && h("span", { className: "cpm-updates-signal", "aria-hidden": true }),
										totalUpdates,
									),
								),
							),
						),
						h("div", { style: { position: "relative" } },
							h("button", { type: "button", className: "cpm-sort" + (showSort ? " open" : ""), "aria-expanded": showSort, onClick: () => setOpenTopMenu((cur) => cur === "sort" ? null : "sort") },
								h("span", null, sortBy === "name-asc" ? "名称 A-Z" : sortBy === "name-desc" ? "名称 Z-A" : "默认排序"),
								h("span", { className: "cpm-filter-chevron" }, h(IconArrow)),
							),
							showSort && h("div", { className: "cpm-menu-pop", style: { top: 34, right: 0, minWidth: 120 } },
								h("div", { className: "cpm-menu-item", onClick: () => {
									setSortBy("default");
									setOpenTopMenu(null);
								} }, "默认排序"),
								h("div", { className: "cpm-menu-item", onClick: () => {
									setSortBy("name-asc");
									setOpenTopMenu(null);
								} }, "名称 (A-Z)"),
								h("div", { className: "cpm-menu-item", onClick: () => {
									setSortBy("name-desc");
									setOpenTopMenu(null);
								} }, "名称 (Z-A)"),
							),
						),
						h("div", { style: { position: "relative" } },
							h("button", {
								type: "button",
								className: "cpm-add-btn" + (showAddMenu ? " open" : ""),
								"aria-expanded": showAddMenu,
								style: { width: "auto", padding: "0 8px", gap: 3 },
								onClick: () => setOpenTopMenu((cur) => cur === "add" ? null : "add"),
							},
								h(IconPlus),
								h("span", { className: "cpm-filter-chevron" }, h(IconArrow)),
							),
							showAddMenu && h("div", { className: "cpm-menu-pop", style: { top: 34, right: 0, minWidth: 150 } },
								h("div", { className: "cpm-menu-item", onClick: () => { setOpenTopMenu(null); setAddDialog({ initialPhase: "url" }); } }, "添加插件市场"),
								h("div", { className: "cpm-menu-item", onClick: () => { setOpenTopMenu(null); setAddDialog({ initialPhase: "upload" }); } }, "上传插件 / Skills"),
								h("div", { className: "cpm-menu-item", onClick: () => { setOpenTopMenu(null); setEditMcp(null); setMcpDialog(true); } }, "添加 MCP"),
							),
						),
					),
				),
			),

			!mcpsOpen && view.type === "skill-detail" && (() => {
				const skills = (rows && rows["skills-local"]) || [];
				// An overwrite re-exposes the skill at a new path, so the id the card
				// was opened with is no longer any card's own id. It is still one of
				// that card's locations, though: the re-uploaded copy is the same
				// card. Name is the last resort, and only after the location ids run
				// out, because two same-named skills are two different cards.
				const known = new Set([view.skill.id, ...(view.skill.locations || []).map((l) => l.id)]);
				const selected = skills.find(s => s.id === view.skill.id)
					|| skills.find(s => (s.locations || []).some((l) => known.has(l.id)))
					|| skills.find(s => s.path === view.skill.path)
					|| skills.find(s => s.name === view.skill.name)
					|| view.skill;
				return h(SkillDetail, { skill: selected, isDark, containerRef: detailContainerRef, scrollState: view, busy: skillBusy === selected.id, onToggle: toggleSkill, onRemove: removeUploadedSkill, onBack: () => setView({ type: "browse", sourceId: "skills-local" }) });
			})(),

			// Detail view — 0ms instant transition without intermediate loading screen
			!mcpsOpen && view.type === "detail" && currentDetailPlugin && h(DetailView, {
				plugin: {
					...currentDetailPlugin,
					installed: installedNames.has(currentDetailPlugin.name),
					enabled: state.plugins.find((r) => r.name === currentDetailPlugin.name)?.enabled !== false,
				},
				pluginRecord: state.plugins.find((r) => r.name === currentDetailPlugin.name),
				iconPlugin: iconFor(currentDetailPlugin), artwork: artworkFor(currentDetailPlugin),
				scrollState: view,
				isDark,
				installing: Boolean(currentDetailPlugin && isPluginInstalling(currentDetailPlugin.name)),
				containerRef: detailContainerRef,
				canDeleteLocal: (currentDetailPlugin.sourceId || view.sourceId || activeSourceId) === "local" && state.sources.some((s) => s.id === "local"),
				localSourceName: state.sources.find((s) => s.id === "local")?.name || "Local Plugins",
				onBack: () => setView({ type: "browse", sourceId: activeSourceId }),
				onInstall: () => { if (!installDialogBusyRef.current && !installingNamesRef.current.has(String(currentDetailPlugin.name || "").toLowerCase())) setInstallFor(currentDetailPlugin); },
				onRemove: () => removePlugin(currentDetailPlugin.name),
				onDeleteLocal: () => deleteLocalPlugin(currentDetailPlugin),
				onManage: () => openManage(state.plugins.find((r) => r.name === currentDetailPlugin.name), { type: "detail", sourceId: activeSourceId, plugin: currentDetailPlugin }),
				onTogglePlugin: async (enabled) => {
					const res = await api("/plugins/" + encodeURIComponent(currentDetailPlugin.name) + "/toggle", {
						method: "POST",
						body: JSON.stringify({ enabled }),
					});
					if (res?.ok !== false) {
						const targetRecord = res?.plugin || state.plugins.find((r) => r.name === currentDetailPlugin.name);
						if (targetRecord && typeof syncPluginToggleCooldown === "function") {
							syncPluginToggleCooldown(targetRecord, enabled);
						}
					}
					if (res?.ok !== false && res?.plugin && patchPluginInState) {
						patchPluginInState(res.plugin);
						void refreshState();
					} else {
						await refreshState();
					}
					return res;
				},
				showToast,
			}),
			!mcpsOpen && view.type === "manage" && h(ManagePage, {
				key: view.pluginName || manageRecord?.name,
				record: manageRecord || null, state, rows, isDark, refreshState, patchPluginInState, showToast,
				iconPlugin: iconFor(manageRecord), artwork: artworkFor(manageRecord),
				updating: updatingPlugins.has(view.pluginName), onUpdate: updateInstalledPlugin,
				containerRef: detailContainerRef,
				initialTab: view.initialTab, initialConnector: view.initialConnector,
				scrollState: view,
				onBack: closeManage, onClose: closeManage,
			}),

			// Installed and update lists share the same grouped grid.
			isBrowse && activeSourceId !== "skills-local" && filter !== "all" && !mcpsOpen && h("div", {
				ref: gridRef,
				onWheel: onGridWheel,
				onScroll: onGridScroll,
				className: "cpm-grid-container" + gridMaskClass,
			},
				installedSourceGroups.length === 0 && h("div", { className: "cpm-empty", style: { textAlign: "center", padding: "40px 16px" } },
					filter === "updates" ? "未找到匹配的可更新插件" : (query.trim() ? "未找到匹配的已安装插件" : "暂无已安装插件")),
				installedSourceGroups.map((grp, idx) => {
					return h("div", { key: grp.source.id, className: "cpm-installed-group" },
						h("div", { className: "cpm-installed-group-header" },
							h("div", { className: "cpm-installed-group-title-wrap" },
								h("span", { className: "cpm-installed-group-title" }, grp.source.name),
								renderCountBadge(grp.plugins.length),
							),
							idx > 0 && h("div", { className: "cpm-installed-group-line" }),
						),
						h("div", { className: "cpm-grid-installed" },
							grp.plugins.map((p) => {
								const updating = updatingPlugins.has(p.name);
								return h(PluginCard, {
									key: p.id || `${grp.source.id}/${p.name}`,
									plugin: p,
									catalog: true, iconPlugin: iconFor(p), artwork: artworkFor(p),
									installed: true,
									isDark,
							onMouseEnter: (e) => handleCardMouseEnter(p, e.currentTarget, { x: e.clientX, y: e.clientY, buttons: e.buttons }),
									onMouseLeave: () => handleCardMouseLeave(p),
									onClick: () => openPlugin(p),
									action: filter === "updates" ? h("button", {
										type: "button",
										className: "cpm-card-pill cpm-card-pill-installed",
										"aria-label": `${updating ? "正在更新" : "更新"} ${p.displayName || p.name}`,
										disabled: updating,
										onClick: (e) => {
											e.stopPropagation();
											if (availableUpdates.has(p.name)) return updateInstalledPlugin(p.name);
										},
									}, updating ? "更新中…" : "更新") : undefined,
									onManage: (e) => {
										e.stopPropagation();
										openPlugin(p);
									},
								});
							}),
						),
					);
				}),
			),

			// Browse View — Mode B: Normal Source Browser Grid
			//
			// Skills share this very element instead of rendering a second grid.
			// The active source uses the shared scroller, including Skills.
			// Inactive sources keep their own cards outside the document.
			h("div", {
				hidden: !browseGridOpen,
				ref: browseGridOpen ? gridRef : null,
				onWheel: onGridWheel,
				onScroll: onGridScroll,
				className: "cpm-grid" + (pagedMarket ? " cpm-paged-grid" : "") + gridMaskClass,
			},
				h(RetainedBrowseRows, { sourceId: browseGridOpen ? activeSourceId : null, sources: state.sources, cards: marketCards, paged: pagedMarket, count: visible.length }, activeSourceId === "skills-local"
					? [
						visible.length === 0 && h("div", { key: "empty", className: "cpm-empty", style: { gridColumn: "1 / -1", textAlign: "center", padding: 30 } },
							!rows?.["skills-local"] ? (skillsLoadFailed ? "加载 Skills 失败" : "正在加载 Skills…") : "没有找到匹配的 Skills"),
						// A skill's identity is its file path, a plugin's its name; the
						// `skill:` prefix keeps the two from ever colliding while they
						// share one grid.
						visible.map((skill, index) => h(PluginCard, { key: "skill:" + skill.id, plugin: skill, isDark, eagerIcon: index < 12,
							onMouseEnter: (e) => handleCardMouseEnter(skill, e.currentTarget, { x: e.clientX, y: e.clientY, buttons: e.buttons }),
							onMouseLeave: () => handleCardMouseLeave(skill),
							onClick: () => { closePluginHover(); setView({ type: "skill-detail", sourceId: "skills-local", skill }); },
							action: h(SkillSwitch, { skill, busy: skillBusy === skill.id, onToggle: toggleSkill }) })),
					]
					: visible.length === 0 && h("div", { className: "cpm-empty", style: { gridColumn: "1 / -1", textAlign: "center", padding: "30px" } },
							loadingSourceId === activeSourceId ? "正在加载插件…" : (query.trim() ? "没有找到匹配的插件" : "该插件源暂无插件")
						)),
			),

			dsh.dialog,
			mcpsOpen && h(McpOverview, {
				searching: !!mcpQuery.trim(),
				officialRows: groups.official.map((row, i) => renderDshRow(row, i, "", dsh, isDark)),
				containerRef: mcpGridRef,
				scrollState: view,
				maskClass: gridMaskClass,
				updateMask: updateGridMask,
				suspendHover: globalHover.suspend,
				serverRows: groups.servers.map(({ native, row: m, badge }, i) => native ? renderDshRow(m, i, badge, dsh, isDark) : renderMcpServerRow({
					badge,
					owner: "user-mcp",
					row: m,
					name: m.name,
					transport: m.transport,
					connected: m.enabled === true,
					canEdit: true,
					first: i === 0,
				})),
				pluginRows: groups.plugins.map((r, i) => renderMcpServerRow({
					owner: r.owner,
					record: r.record,
					plugin: r.record,
					name: r.name,
					transport: r.type,
					connected: r.connected,
					conn: r.conn,
					canEdit: false,
					first: i === 0,
				})),
			}),

			globalHoveredTool && isBrowse && mcpsOpen && h(McpToolPopover, {
				hovered: globalHoveredTool,
				session: globalHover,
				isDisabled: (() => {
					const key = `${globalHoveredTool.owner}::${globalHoveredTool.connectorName}`;
					const tName = typeof globalHoveredTool.tool === "string" ? globalHoveredTool.tool : globalHoveredTool.tool?.name;
					return (globalToolData[key]?.disabledTools || []).includes(tName);
				})(),
			}),

			hoveredPreview && isBrowse && h(PluginPreviewPopover, {
				preview: hoveredPreview,
					iconPlugin: iconFor(hoveredPreview.plugin), artwork: artworkFor(hoveredPreview.plugin),
					catalog: hoveredPreview.plugin.sourceId !== "skills-local",
				session: pluginHover,
				isDark,
				installed: installedNames.has(hoveredPreview.plugin.name),
			}),

			installFor && h(InstallDialog, {
				plugin: installFor,
				iconPlugin: iconFor(installFor), artwork: artworkFor(installFor),
				isDark,
				onBusyChange: (v) => { installDialogBusyRef.current = !!v; },
				onCancel: () => { if (!installDialogBusyRef.current) setInstallFor(null); },
				onConfirm: doInstall,
			}),

			addDialog && h(AddSourceDialog, {
				isDark,
				initialPhase: addDialog.initialPhase,
				onBusyChange: (v) => { addDialogBusyRef.current = !!v; },
				onCancel: () => { if (!addDialogBusyRef.current) setAddDialog(false); },
				onAdded: async (newSourceId, keepOpen, market) => {
					const opening = market?.openingArtwork;
					const hasOpening = !!opening && opening.sourceId === newSourceId;
					if (hasOpening) rememberCatalogArtwork(newSourceId, opening);
					if (!keepOpen) setAddDialog(false);
					if (newSourceId && market?.kind !== "marketplace" && market?.source?.id === newSourceId && Array.isArray(market.plugins)) {
						const fromView = SESSION_STORE.view;
						if (typeof Image === "function") {
							await withCatalogPreparation(signal => prepareMarketTab(newSourceId, market.plugins, signal));
						}
						addedGitSourceIds.current.add(newSourceId);
						(SESSION_STORE.checkedCatalogs ||= new Set()).add(newSourceId);
						setRows((prev) => ({ ...prev, [newSourceId]: market.plugins }));
						setState((prev) => prev.sources.some((source) => source.id === newSourceId)
							? prev : { ...prev, sources: [...prev.sources, market.source] });
						if (SESSION_STORE.view === fromView && (isMcpTab || newSourceId !== activeSourceId)) {
							tabSelection.current?.abort();
							setActiveSourceId(newSourceId);
						}
						void refreshState({ quiet: true });
						return;
					}
					await refreshState();
					// The tab list and the rows both come from the server state.
					if (newSourceId) {
						SESSION_STORE.checkedCatalogs?.delete(newSourceId);
						// The Skills tab is not a market: /market has nothing for it, and
						// an overwrite re-exposes the skill under a new path, so its cached
						// rows hold ids the server no longer knows. Whether this tab is
						// active or about to become active, load it from /skills.
						const isSkills = newSourceId === "skills-local";
						const loadRows = async () => {
							try {
								const body = isSkills
									? await api("/skills")
									: await api("/market?sourceId=" + encodeURIComponent(newSourceId));
								const list = isSkills ? body?.skills : body?.plugins;
								if (Array.isArray(list)) {
									setRows((prev) => ({ ...(prev || {}), [newSourceId]: list }));
								}
							} catch {}
						};
						if (isMcpTab || newSourceId !== activeSourceId) await selectSourceTab(newSourceId);
						// A tab that is already active has no effect to re-run for the
						// same id, and the Skills tab has no browse effect at all, so
						// both need the load here. A newly opened market tab refetches
						// on its own; loading it here too would double the request.
						if (isSkills || newSourceId === activeSourceId) await loadRows();
					}
				},
				showToast,
			}),

			mcpDialog && h(AddMcpDialog, {
				getImportService: dsh.canImport ? dsh.getImportService : undefined,
				initial: editMcp,
				owner: editMcpOwner,
				onAuthExpired: () => editMcpOwner ? refreshState() : refreshMcps(),
				onCancel: () => { setMcpDialog(false); setEditMcp(null); setEditMcpOwner(null); },
				onSaved: async (savedName) => {
					await refreshMcps();
					await refreshState();
					if (browseUnmountedRef.current) return;
					if (savedName) void loadGlobalTools(editMcpOwner || "user-mcp", savedName);
					if (SESSION_STORE.view === view) setView(SESSION_STORE.mcpView);
					setMcpDialog(false);
					setEditMcp(null);
					setEditMcpOwner(null);
				},
				showToast,
			}),

			confirmRemoveSource && h("div", { className: "cpm-dialog", ...backdropDismissProps(() => { if (!busy) setConfirmRemoveSource(null); }) },
				h(ConfirmDialogBox, {
					titleId: "cpm-confirm-remove-source-title",
					title: `删除插件源「${confirmRemoveSource.name}」`,
					description: "将从插件市场中移除该源及其分类标签。如需再次使用，可随时通过右上角「+」重新添加。",
					confirmLabel: "确认删除",
					confirmBusyLabel: "删除中…",
					confirmStyle: { background: "#dc2626", borderColor: "#dc2626", color: "#fff" },
					busy: !!busy,
					onCancel: () => setConfirmRemoveSource(null),
					onConfirm: async () => {
						const toRemove = confirmRemoveSource;
						setConfirmRemoveSource(null);
						setBusy("正在删除插件源…");
						try {
							await api("/sources/" + encodeURIComponent(toRemove.id), { method: "DELETE" });
							showToast("插件源已删除", `已移除分类「${toRemove.name}」`, { restart: false });
							cleanupRemovedSource(toRemove.id);
							try { await refreshState(); } catch {}
						} catch (e) {
							showToast("删除失败", cleanError(e), { restart: false });
						} finally {
							setBusy(null);
						}
					},
				}),
			),

			// ────────────────────────────── Modern Floating Drag Overlay (Zero Container Clipping) ──────────────────────────────
			dragState?.active && h("div", {
				ref: dragOverlayRef,
				className: "cpm-tab-drag-overlay" + (isDark ? " cpm-dark" : ""),
				onTransitionEnd: (e) => {
					if (e.target === e.currentTarget && e.propertyName === "transform") snapFinishRef.current?.();
				},
				style: {
					width: dragState.width || "auto",
					height: dragState.height || 30,
					transform: dragState.isSnapping
						? `translate3d(${dragState.snapTargetX}px, ${dragState.snapTargetY}px, 0) scale(1)`
						: `translate3d(${dragLiveRef.current.currentOverlayX}px, ${dragLiveRef.current.startOverlayY - 4}px, 0) scale(1.04)`,
					transition: dragState.isSnapping ? "transform 260ms cubic-bezier(0.16, 1, 0.3, 1)" : "none",
				},
			},
				h("span", null, dragState.sourceName)
			),
		);
	}
