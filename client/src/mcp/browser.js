	function readHubMcps(signal) {
		return api("/mcps", { headers: { "X-UPH-Mask-Bearer": "1" }, signal });
	}

	// Start alongside the native subscriptions. Only keep the masked result
	// in memory. A mounted browser can take ownership of the in-flight read.
	function warmHubMcps() {
		const controller = new AbortController();
		const opening = { controller, request: readHubMcps(controller.signal) };
		SESSION_STORE.openingMcps = opening;
		const clear = () => {
			if (SESSION_STORE.openingMcps === opening) SESSION_STORE.openingMcps = null;
		};
		void opening.request.then(res => {
			if (SESSION_STORE.openingMcps === opening) SESSION_STORE.mcps = res.mcps || [];
			clear();
		}, clear);
		return () => {
			if (SESSION_STORE.openingMcps !== opening) return;
			clear();
			controller.abort();
		};
	}

	// Shared with BrowseView for the lifetime of its tabs, including a return
	// from plugin details. Only the controller handles MCP requests and caches.
	function useMcpBrowser({
		ctx, view, state, refreshState, patchPluginInState, showToast, openManage, isDark,
		browseUnmountedRef, setIsRefreshing,
	}) {
		const [mcpDialog, setMcpDialog] = useState(false);
		const [mcps, setMcps] = useState(() => SESSION_STORE.mcps || []);
		const [listSettled, setListSettled] = useState(() => Array.isArray(SESSION_STORE.mcps));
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

		const bgRefreshQueueRef = useRef(null);
		const readsRef = useRef(null);
		const listReadRef = useRef(null);
		const revisionRef = useRef(0);
		useEffect(() => {
			const reads = typeof AbortController === "function" ? new AbortController() : null;
			readsRef.current = reads;
			return () => {
				revisionRef.current++;
				listReadRef.current?.abort();
				reads?.abort();
				bgRefreshQueueRef.current?.dispose();
				bgRefreshQueueRef.current = null;
			};
		}, []);

		const refreshMcps = useCallback(async ({ onOpen = false } = {}) => {
			if (browseUnmountedRef.current) return null;
			if (onOpen && listReadRef.current) return null;
			const opening = SESSION_STORE.openingMcps;
			SESSION_STORE.openingMcps = null;
			const revision = ++revisionRef.current;
			listReadRef.current?.abort();
			const request = opening?.controller || (typeof AbortController === "function" ? new AbortController() : null);
			listReadRef.current = request;
			try {
				// Startup may precede route registration. If the browser inherited
				// that failed read, give it its usual first request, once.
				const res = opening ? await opening.request.catch(error => {
					if (request.signal.aborted || revision !== revisionRef.current || browseUnmountedRef.current) throw error;
					return readHubMcps(request.signal);
				}) : await readHubMcps(request?.signal);
				if (revision !== revisionRef.current || browseUnmountedRef.current) return null;
				SESSION_STORE.mcps = res.mcps || [];
				setMcps(SESSION_STORE.mcps);
				return SESSION_STORE.mcps;
			} catch {
				return null;
			} finally {
				if (revision === revisionRef.current && !browseUnmountedRef.current) setListSettled(true);
				if (request === listReadRef.current) listReadRef.current = null;
			}
		}, []);

		useEffect(() => {
			// A warm read can settle between the render and this effect.
			if (Array.isArray(SESSION_STORE.mcps)) {
				setMcps(SESSION_STORE.mcps);
				setListSettled(true);
			}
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
		// The number of groups determines their vertical spacing. Commit the
		// initial lists together, independently of tool discovery and auth.
		const [opened, setOpened] = useState(false);
		const openingLists = !opened && (!listSettled || dsh.initialPending);
		useEffect(() => {
			if (!mcpsOpen || opened) return;
			// Once visible, leave the list in place through reconnects.
			if (!openingLists) { setOpened(true); return; }
			const deadline = setTimeout(() => setOpened(true), 1200);
			return () => clearTimeout(deadline);
		}, [mcpsOpen, opened, openingLists]);
		const [mcpQuery, setMcpQuery] = useState("");
		const order = useRef(null);
		if (!order.current) {
			try {
				const saved = JSON.parse(localStorage.getItem("cpm_mcp_order_v1"));
				if (Array.isArray(saved)) order.current = saved;
			} catch {}
			order.current ||= [];
		}
		const groups = useMemo(() => groupMcpRows(dsh.rows, mcps, pluginMcpRows, mcpQuery, order.current),
			[dsh.rows, mcps, pluginMcpRows, mcpQuery]);
		useEffect(() => {
			if (!groups.order || SESSION_STORE.mcps === null || dsh.initialPending) return;
			// Don't discard native positions while waiting for the initial snapshot.
			const next = dsh.ready ? groups.order : [...new Set([...order.current, ...groups.order])];
			if (JSON.stringify(order.current) === JSON.stringify(next)) return;
			order.current = next;
			try { localStorage.setItem("cpm_mcp_order_v1", JSON.stringify(next)); } catch {}
		}, [groups, dsh.ready, dsh.initialPending]);
		const hasMcps = dsh.rows.length > 0 || mcps.some((m) => m?.name) || pluginMcpRows.length > 0;
		const showMcpTab = hasMcps || isMcpTab;

		const loadGlobalTools = useCallback((owner, connectorName, forceFresh = false, options = {}) => (
			runMcpToolsLoad({
				owner,
				connectorName,
				forceFresh,
				options: { ...options, signal: readsRef.current?.signal },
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
				const res = await api(url, { method: "POST", json: { toolName, enabled: willBeEnabled } });
				if (res && Array.isArray(res.disabledTools)) {
					saveMcpToolsCache(key, { tools: currTools, disabledTools: res.disabledTools });
					setGlobalToolData((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), disabledTools: res.disabledTools } }));
					if (owner !== "user-mcp") void refreshState({ quiet: true });
				}
			} catch (e) {
				showToast("操作失败", formatHubError(e), { restart: false });
				loadGlobalTools(owner, connectorName);
			}
		}, [globalToolData, loadGlobalTools, showToast, refreshState]);

		const [pendingMcpToggles, setPendingMcpToggles] = useState({});
		const [enableTimeouts, setEnableTimeouts] = useState({});
		const [optimisticMcp, setOptimisticMcp] = useState({});
		const renderMcpServerRow = (opts) => {
			const { owner, name, transport, connected, canEdit, first, conn, plugin: ownerPlugin } = opts;
			const native = opts.native;
			const official = native?.source === "dsh-official";
			const ownerName = ownerPlugin?.displayName || owner;
			const key = `${owner}::${name}`;
			const info = native ? native.toolInfo : globalToolData[key];
			const authExpired = (canEdit ? opts.row?.authExpired : conn?.authExpired) || info?.authExpired === true;
			const serverEnabled = canEdit ? connected : conn?.enabled === true;
			const enabled = !authExpired && (Object.prototype.hasOwnProperty.call(optimisticMcp, key) ? optimisticMcp[key] : serverEnabled);
			const toggling = native ? dsh.busy.has(native.key) : pendingMcpToggles[key] === true;
			const isExpanded = globalExpanded.has(key);
			const expand = () => {
				const toggle = () => toggleGlobalExpand(owner, name);
				if (native && !info) return dsh.discover(native, isExpanded ? undefined : toggle);
				toggle();
			};
			const retry = () => native ? dsh.discover(native) : loadGlobalTools(owner, name, true);
			const discovery = native && dsh.discovering.has(native.key) ? { loading: true }
				: info || (native?.toolCount != null && !official ? { toolCount: native.toolCount } : null);
			const toolsList = info?.tools || [];
			const disabledTools = info?.disabledTools || [];

			const onToggleServer = async () => {
				if (toggling) return;
				if (native) return dsh.toggle(native);
				if (authExpired) return onGear(true);
				if (!serverEnabled && (conn?.authHint === "bearer" || conn?.authHint === "auto_register" || (!conn?.configured && conn?.oauth && conn.oauth !== "none"))) return onGear();
				const nextEnabled = !serverEnabled;
				if (enableTimeouts[key]) setEnableTimeouts(prev => ({ ...prev, [key]: null }));
				setOptimisticMcp(prev => ({ ...prev, [key]: nextEnabled }));
				setPendingMcpToggles(prev => ({ ...prev, [key]: true }));
				try {
					const url = canEdit
						? "/mcps/toggle"
						: `/plugins/${encodeURIComponent(owner)}/connectors/${encodeURIComponent(name)}/toggle`;
					const payload = canEdit ? { name, enabled: nextEnabled } : { enabled: nextEnabled };
					const res = await api(url, { method: "POST", json: payload });
					if (res && res.ok === false) {
						setOptimisticMcp(prev => { const n = { ...prev }; delete n[key]; return n; });
						if (res.authExpired) {
							onGear(true);
							await (canEdit ? refreshMcps() : refreshState());
							return;
						}
						if (nextEnabled && res.timedOut) {
							setEnableTimeouts(prev => ({ ...prev, [key]: res.error }));
							return;
						}
						if (nextEnabled && conn?.authHint === "discover" && res.authHint) return onGear(false, res.authHint);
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
					showToast("操作失败", formatHubError(err), { restart: false });
				} finally {
					setOptimisticMcp(prev => { const n = { ...prev }; delete n[key]; return n; });
					setPendingMcpToggles(prev => ({ ...prev, [key]: false }));
				}
			};

			// Both kinds open the editor directly; plugin-owned connectors save
			// through the connector auth route instead of the user-MCP route.
			const onGear = (expired = authExpired, authHint = conn?.authHint) => {
				const auth = expired ? { authExpired: true, oauthAuthenticated: false } : {};
				if (native) {
					try { setEditMcp(dsh.editor(native)); }
					catch { return showToast("配置已变更", "请刷新后重试", { restart: false }); }
					setEditMcpOwner(null);
				} else if (canEdit) {
					setEditMcp({ ...opts.row, ...auth });
					setEditMcpOwner(null);
				} else {
					setEditMcp({ ...conn, ...auth, authHint, name, transport: transport || "stdio" });
					setEditMcpOwner(owner);
				}
				setMcpDialog(true);
			};

			const openNative = native ? () => dsh.openSettings(native) : undefined;
			const onRowClick = !native && canEdit ? undefined : (e) => {
				if (e.target.closest("button, .cpm-mcp-tools-panel")) return;
				if (openNative) return openNative();
				if (ownerPlugin) openManage(ownerPlugin, view, "connectors");
			};

			return h("div", {
				key,
				className: "cpm-mcp-server-row",
				...(native ? { "data-connector-source": native.source } : {}),
				...(ownerPlugin ? { role: "group", "aria-label": ownerName === name ? name : `${ownerName} 的 ${name}` } : {}),
				onClick: onRowClick,
				style: {
					borderTop: first ? "none" : "1px solid var(--cpm-border)",
					cursor: onRowClick ? "pointer" : undefined,
				},
			},
				h("div", { className: "cpm-mcp-server-header" },
					// Keep the icon and actions centered even when the labels wrap.
					ownerPlugin && h("span", {
						className: "cpm-connector-owner-icon",
					}, h(PluginIcon, { plugin: ownerPlugin, isDark, eager: true, preferPreview: true })),
					h("div", { className: "cpm-mcp-server-labels" },
						h(native ? "button" : "span", {
							...(native ? { type: "button", className: "cpm-dsh-name", onClick: openNative, "aria-label": "打开 DSH 配置 " + name, "aria-description": dshDescription(native) || undefined } : {}),
							style: { fontSize: 14, lineHeight: "20px", fontWeight: 600, color: "var(--cpm-text)", overflowWrap: "anywhere" },
						}, name),
						opts.badge && h("span", { className: "cpm-badge" }, opts.badge),
						!official && (!native || transport) && h("span", { style: { display: "inline-flex", alignItems: "center", fontSize: 11, lineHeight: "16px", padding: "2px 8px", borderRadius: 6, background: "var(--cpm-pill-bg)", color: "var(--cpm-text)", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", flexShrink: 0 } }, transport === "stdio" ? "stdio" : "http"),
						authExpired && h("span", { className: "cpm-mcp-auth-expired" }, "登录凭证已过期"),
						!enabled && !authExpired && enableTimeouts[key] && h(McpDiscoveryStatus, {
							info: { error: enableTimeouts[key], timedOut: true }, onRetry: onToggleServer }),
						enabled && native && !discovery && h("span", { className: "cpm-mcp-discovery" }, dshStatus(native)),
						enabled && (!native || discovery) && h(McpDiscoveryStatus, { info: discovery,
							expanded: isExpanded && (!native || !!info), onExpand: expand, onRetry: retry }),
					),
					(!native || native.canEdit) && h("button", {
						type: "button",
						className: "cpm-icon-btn",
						"aria-label": "编辑 MCP 配置 " + name,
						onClick: () => onGear(),
					}, h(IconSettings, { size: 15 })),
					h("button", {
						type: "button",
						className: "cpm-toggle" + (enabled ? " on" : ""),
						"aria-label": authExpired ? `重新登录 ${name}` : native ? name : (enabled ? "停用" : "启用"),
						role: authExpired ? undefined : "switch",
						"aria-checked": authExpired ? undefined : enabled,
						"aria-haspopup": authExpired ? "dialog" : undefined,
						"aria-busy": toggling,
						disabled: toggling || !!(native && !native.canToggle),
						onClick: onToggleServer,
					}),
				),
				isExpanded && enabled && info && !info.loading && !info.error && h(McpToolsPanel, {
					loading: info?.loading,
					error: info?.error,
					tools: toolsList,
					disabledTools,
					onRetry: retry,
					onHoverTool: (tool, rect, anchor, pointer, keyboard) => globalHover.enter({ owner, connectorName: name, tool, rect }, anchor, pointer, keyboard),
					onHoverEnd: (anchor) => globalHover.leave(anchor),
					onToggleTool: official || (native && !info.canToggleTools) ? null : native
						? toolName => dsh.toggleTool(native, toolName)
						: toolName => toggleGlobalTool(owner, name, toolName),
				}),
			);
		};

		const renderPluginConnection = (r, index) => renderMcpServerRow({
			owner: r.owner, plugin: r.record,
			name: r.name, transport: r.type, connected: r.connected, conn: r.conn,
			canEdit: false, first: index === 0,
		});

		const refreshMcpView = async () => {
			setIsRefreshing(true);
			bgRefreshQueueRef.current?.clearPending();
			try {
				const [freshMcps, freshState] = await Promise.all([
					refreshMcps(),
					refreshState({ quiet: true, signal: readsRef.current?.signal }),
					dsh.refresh?.(),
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
						const { name, owner } = targets[idx];
						failures.push({ name: owner === "user-mcp" ? name : `${name}（${owner}）`, error: outcome.error });
					}
				});
				// The pre-refresh read predates authentication and tool discovery.
				// A rejected or recovered probe may change a connector's login state.
				if (targets.some(t => t.owner !== "user-mcp")) {
					await refreshState({ quiet: true, signal: readsRef.current?.signal });
					if (browseUnmountedRef.current) return;
				}
				if (failures.length === 0) {
					showToast("已刷新", "MCP 工具列表已更新", { restart: false });
				} else if (failures.length < targets.length) {
					const preview = failures.slice(0, 3).map((f) => f.name).join("、");
					const suffix = failures.length > 3 ? ` 等 ${failures.length} 个` : "";
					showToast("部分 MCP 刷新失败", `${preview}${suffix} 保留了上次解析结果`, { restart: false });
				} else {
					const detailMsg = failures.length === 1 && failures[0].error
						? `${failures[0].name} · ${failures[0].error}`
						: `共 ${failures.length} 个已启用 MCP 刷新失败，已保留旧缓存`;
					showToast("刷新失败", detailMsg, { restart: false });
				}
			} catch (e) {
				if (!browseUnmountedRef.current && e?.name !== "AbortError") showToast("刷新失败", e.message, { restart: false });
			} finally {
				if (!browseUnmountedRef.current) setIsRefreshing(false);
			}
		};

		const renderMcpSurface = (mcpGridRef, gridMaskClass, updateGridMask) => h(React.Fragment, null,
			dsh.dialog,
			mcpsOpen && (openingLists
				? h("div", { className: "cpm-empty", role: "status" }, "正在加载 MCP…")
				: h(McpOverview, {
				searching: !!mcpQuery.trim(),
				officialRows: groups.official.map((row, i) => renderMcpServerRow({
					owner: row.key, native: row, name: row.name, connected: row.enabled, canEdit: true, first: i === 0,
					plugin: { name: row.packageName.slice("@deepseek-ai/dsh-".length), displayName: row.name,
						icons: row.icon ? { light: [row.icon] } : undefined },
				})),
				containerRef: mcpGridRef,
				scrollState: view,
				maskClass: gridMaskClass,
				updateMask: updateGridMask,
				suspendHover: globalHover.suspend,
				serverRows: groups.servers.map(({ native, row: m, badge }, i) => renderMcpServerRow({
					badge,
					owner: native ? m.key : "user-mcp",
					native: native ? m : null,
					row: m,
					name: m.name,
					transport: m.transport,
					connected: m.enabled === true,
					canEdit: true,
					first: i === 0,
				})),
				pluginRows: groups.plugins.map(renderPluginConnection),
			})),

			globalHoveredTool && mcpsOpen && h(McpToolPopover, {
				hovered: globalHoveredTool,
				session: globalHover,
				isDisabled: (() => {
					const key = `${globalHoveredTool.owner}::${globalHoveredTool.connectorName}`;
					const tName = typeof globalHoveredTool.tool === "string" ? globalHoveredTool.tool : globalHoveredTool.tool?.name;
					const host = dsh.rows.find(row => row.key === globalHoveredTool.owner);
					return ((host ? host.toolInfo : globalToolData[key])?.disabledTools || []).includes(tName);
				})(),
			}),
		);
		return {
			mcpsOpen, isMcpTab, showMcpTab, mcpQuery, setMcpQuery, dsh,
			mcpDialog, setMcpDialog, editMcp, setEditMcp, editMcpOwner, setEditMcpOwner,
			refreshMcps, refreshMcpView, loadGlobalTools, renderMcpSurface,
		};
	}
