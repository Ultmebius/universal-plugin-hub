	// ────────────────────────────── Manage Page ──────────────────────────────
	function ManagePage(props) {
		useEffect(() => { if (!props.record) props.onClose(); }, [props.record, props.onClose]);
		return props.record ? h(ManagePageContent, props) : null;
	}

	/** Return the first non-empty author name that is not an unknown placeholder. */
	function resolveKnownAuthor(...candidates) {
		for (const candidate of candidates) {
			let raw = "";
			if (typeof candidate === "string") raw = candidate;
			else if (candidate && typeof candidate === "object" && typeof candidate.name === "string") raw = candidate.name;
			const trimmed = raw.trim();
			if (!trimmed) continue;
			if (trimmed === "未知" || trimmed.toLowerCase() === "unknown") continue;
			return trimmed;
		}
		return "";
	}

	function ManagePageContent({ record, state, rows, iconPlugin, artwork, displayedIcons, isDark, refreshState, patchPluginInState, showToast, onBack, onClose, initialTab, initialConnector, containerRef, scrollState, updating = false, onUpdate, acceptChecks }) {
		const dark = typeof isDark === "boolean" ? isDark : (typeof isDarkMode === "function" ? isDarkMode() : false);
		const [tab, setTabRaw] = useState(scrollState?.manageTab || initialTab || "skills");
		const setTab = (next) => { if (scrollState) scrollState.manageTab = next; setTabRaw(next); };
		const [searchOpen, setSearchOpen] = useState(false);
		const [tabQuery, setTabQuery] = useState("");
		const searchInputRef = useRef(null);
		const [busy, setBusy] = useState(false);
		const [toggling, setToggling] = useState(false);
		const [togglingConn, setTogglingConn] = useState(null);
		const [optimisticEnabled, setOptimisticEnabled] = useState(null);
		const [optimisticConn, setOptimisticConn] = useState({});
		const [enableTimeouts, setEnableTimeouts] = useState({});
		const [confirmRemove, setConfirmRemove] = useState(false);
		const [authDialog, setAuthDialog] = useState(null);
		const currentAuthDialog = useRef(authDialog);
		currentAuthDialog.current = authDialog;
		const [expandedConnectors, setExpandedConnectors] = useState({});
		useEffect(() => { setOptimisticEnabled(null); setOptimisticConn({}); }, [record?.name]);
		const [connectorToolsData, setConnectorToolsData] = useState(() => {
			// Zero-latency instant seed from memory/localStorage cache
			const initial = {};
			if (record && Array.isArray(record.connectors)) {
				record.connectors.forEach((c) => {
					const cName = typeof c === "string" ? c : c.name;
					const key = `${record.name}::${cName}`;
					if (GLOBAL_MCP_TOOLS_CACHE[key]) {
						initial[cName] = {
							loading: false,
							error: null,
							tools: GLOBAL_MCP_TOOLS_CACHE[key].tools || [],
							disabledTools: GLOBAL_MCP_TOOLS_CACHE[key].disabledTools || [],
						};
					}
				});
			}
			return initial;
		});
		const [hoveredTool, closeToolHover, toolHover] = useHoverPreview();
		useEffect(() => { closeToolHover(); }, [record?.name, closeToolHover]);

		const manageUnmountedRef = useRef(false);
		const manageBgQueueRef = useRef(null);
		useEffect(() => {
			manageUnmountedRef.current = false;
			return () => {
				manageUnmountedRef.current = true;
				manageBgQueueRef.current?.dispose();
			};
		}, []);

		const loadConnectorTools = useCallback((connectorName, forceFresh = false, options = {}) => (
			runMcpToolsLoad({
				owner: record.name,
				connectorName,
				forceFresh,
				options,
				setData: setConnectorToolsData,
				stateKey: connectorName,
			})
		), [record?.name]);

		const updateAuthDialog = (patch) => setAuthDialog((prev) => prev
			? { ...prev, ...patch, status: "untested", statusMessage: "", lastResult: null }
			: null);
		const markAuthExpired = () => {
			setAuthDialog((prev) => prev ? {
				...prev, authExpired: true, testing: false, saving: false, status: "untested", statusMessage: "", lastResult: null,
				oauthBaseline: { ...prev.oauthBaseline, oauthAuthenticated: false },
			} : null);
			void refreshState();
		};
		const buildAuthPayload = () => {
			const headers = {};
			if (authDialog.bearer && authDialog.transport === "http") headers.Authorization = mcpBearerPayload(authDialog, true).authorization;
			for (const item of authDialog.transport === "http" ? authDialog.headersList || [] : []) {
				const value = (item.value || "").trim();
				if (value) headers[(item.key || "").trim() || "Authorization"] = value;
			}
			let parsedArgs = [];
			if (authDialog.transport === "stdio" && authDialog.args.trim()) {
				try {
					const parsed = JSON.parse(authDialog.args);
					parsedArgs = Array.isArray(parsed) ? parsed : [String(parsed)];
				} catch {
					parsedArgs = [];
				}
			}
			const envMap = {};
			if (authDialog.transport === "stdio") {
				for (const eItem of authDialog.envList) {
					if (eItem.key.trim()) envMap[eItem.key.trim()] = eItem.value;
				}
			}
			return {
				transport: authDialog.transport, url: authDialog.transport === "http" ? authDialog.url : null, headers,
				...(authDialog.transport === "stdio" && authDialog.cwd != null ? { cwd: authDialog.cwd.trim() } : {}),
				command: authDialog.transport === "stdio" ? (authDialog.command != null ? String(authDialog.command).trim() : undefined) : undefined,
				oauth: authDialog.transport === "http" ? authDialog.oauth : "none", oauthClientId: authDialog.oauthClientId,
				oauthClientSecret: authDialog.transport === "http" && authDialog.oauth === "custom" ? authDialog.oauthClientSecret : "",
				oauthCallbackPort: authDialog.oauthCallbackPort, oauthScope: authDialog.oauthScope,
				args: parsedArgs, env: envMap,
			};
		};
		const persistAuthDialog = async (payload = buildAuthPayload()) => {
			const connName = authDialog.connectorName;
			const res = await api(`/plugins/${encodeURIComponent(record.name)}/connectors/${encodeURIComponent(connName)}/auth`, {
				method: "POST",
				body: JSON.stringify(payload),
			});
			if (res?.ok !== false && connName) {
				clearMcpToolsCache(`${record.name}::${connName}`);
				if (res?.plugin && patchPluginInState) patchPluginInState(res.plugin);
			}
			return res;
		};
		const setAuthError = (message) => setAuthDialog((prev) => prev ? {
			...prev, testing: false, status: "error", statusMessage: message,
			lastResult: { ok: false, message, status: 500, server: prev.connectorName, transport: prev.transport, endpoint: prev.url, errorDetails: message },
		} : null);
		const authVerifyPath = `/plugins/${encodeURIComponent(record?.name || "")}/connectors/${encodeURIComponent(authDialog?.connectorName || "")}/verify`;
		const connProbe = useConnectionProbe({
			form: authDialog,
			verifyPath: authVerifyPath,
			onSuccess: (res) => setAuthDialog((prev) => prev ? {
				...prev,
				testing: false,
				status: "success",
				statusMessage: res.message || "Connected",
				lastResult: res,
				oauthBaseline: prev.transport === "http" && prev.oauth !== "none"
					? {
						name: prev.connectorName,
						url: prev.url,
						oauth: prev.oauth,
						oauthClientId: prev.oauthClientId,
						oauthCallbackPort: prev.oauthCallbackPort,
						oauthScope: prev.oauthScope,
						oauthAuthenticated: true,
					}
					: prev.oauthBaseline,
			} : null),
			onError: (err) => {
				if (err?.authExpired) return markAuthExpired();
				const hint = discoveredAuth(authDialog, err);
				if (hint) return updateAuthDialog(hint);
				setAuthDialog((prev) => {
					if (!prev) return null;
					const rawMsg = err?.message || err;
					const msg = typeof cleanMcpErrorText === "function" ? cleanMcpErrorText(rawMsg) : String(rawMsg || "操作失败");
					const httpStatus = typeof err?.statusCode === "number"
						? err.statusCode
						: (typeof err?.status === "number" ? err.status : undefined);
					return {
						...prev,
						testing: false,
						status: "error",
						statusMessage: msg,
						lastResult: {
							ok: false,
							message: msg,
							stage: err?.stage, timedOut: err?.timedOut,
							status: httpStatus,
							server: err?.server || prev.connectorName,
							transport: prev.transport,
							endpoint: prev.url || prev.command || "",
							errorDetails: err?.message || err?.errorDetails || msg,
						},
					};
				});
			},
			onAbort: () => setAuthDialog((prev) => prev && prev.testing ? { ...prev, testing: false, status: "untested", statusMessage: "", lastResult: null } : prev),
		});
		const oauthFlow = useOauthVerification({
			form: authDialog,
			verifyPath: authVerifyPath,
			onFinished: async (res) => {
				const verified = verifiedPayloadRef.current;
				const autoSave = !!(res.ok && verified?.transport === "http" && verified.oauth !== "none");
				setAuthDialog((prev) => prev ? {
					...prev,
					authExpired: !res.ok && prev.authExpired,
					testing: false,
					saving: autoSave ? true : prev.saving,
					status: res.ok ? "success" : "error",
					statusMessage: res.message || (res.ok ? "验证成功" : "验证失败"),
					lastResult: res,
					oauthBaseline: res.ok && prev.transport === "http" && prev.oauth !== "none"
						? {
							name: prev.connectorName,
							url: prev.url,
							oauth: prev.oauth,
							oauthClientId: prev.oauthClientId,
							oauthCallbackPort: prev.oauthCallbackPort,
							oauthScope: prev.oauthScope,
							oauthAuthenticated: true,
						}
						: prev.oauthBaseline,
				} : null);
				// A successful sign-in is also the moment the connector becomes
				// usable, so register it right away and close the dialog cleanly.
				if (autoSave) {
					const connName = res.server || verified.name || (typeof verifiedConnectorRef !== "undefined" ? verifiedConnectorRef.current : "") || "";
					try {
						const saved = await persistAuthDialog(verified);
						if (saved?.ok === false) {
							if (saved.authExpired) return markAuthExpired();
							setAuthDialog(prev => {
								if (prev?.connectorName !== connName) return prev;
								if (prev.lastResult !== res) return { ...prev, saving: false };
								return { ...prev, saving: false,
									...(saved.timedOut && mcpSaveTimeoutState(saved)),
									...(verified.oauthClientSecret && { oauthClientSecret: "", oauthHasClientSecret: true }) };
							});
							if (!saved.timedOut && typeof showToast === "function") showToast("保存失败", saved.error || "配置校验未通过，请检查填写内容", { restart: false });
							return;
						}
						await refreshState();
						if (connName) await loadConnectorTools(connName, true);
						if (typeof showApplicationToast === "function") {
							void showApplicationToast(showToast, saved, "配置成功", `已成功保存 ${connName} 认证信息并注册为可用 MCP 服务`);
						}
						if (typeof closeAuthDialog === "function") closeAuthDialog();
					} catch (error) {
						setAuthDialog((prev) => prev ? { ...prev, saving: false } : null);
						const msg = typeof cleanMcpErrorText === "function" ? cleanMcpErrorText(error) : (error?.message || String(error));
						if (typeof showToast === "function") showToast("保存失败", msg, { restart: false });
					}
				}
			},
			onCancel: () => setAuthDialog((prev) => prev ? { ...prev, testing: false, status: "untested", statusMessage: "", lastResult: null } : null),
			onError: (error) => setAuthError(error.message),
		});
		const closeAuthDialog = useCallback(() => {
			setAuthDialog(null);
			connProbe.abort();
			void oauthFlow.cancel();
		}, [connProbe.abort, oauthFlow.cancel]);
		// Which configuration the running verification was started with. The
		// dialog can be edited while the browser is open, so the auto-save after
		// a finished sign-in must persist the verified one, not the latest form.
		const verifiedPayloadRef = useRef(null);
		const verifiedConnectorRef = useRef("");
		const runAuthTest = async () => {
			if (!authDialog) return;
			const isLogin = needsOAuthLogin(authDialog, authDialog.oauthBaseline, authDialog.connectorName);
			const payload = buildAuthPayload();
			verifiedPayloadRef.current = payload;
			verifiedConnectorRef.current = authDialog.connectorName || "";
			setAuthDialog((prev) => prev ? { ...prev, testing: true, status: "testing", statusMessage: "", lastResult: null } : null);
			try {
				if (isLogin) {
					await oauthFlow.start(payload);
				} else {
					await connProbe.start(payload);
				}
			} finally {
				setAuthDialog((prev) => prev && prev.testing ? { ...prev, testing: false } : prev);
			}
		};

		const enqueueManageBgRefresh = useCallback((connectorName) => {
			if (manageUnmountedRef.current || !record?.name) return;
			const key = `${record.name}::${connectorName}`;
			if (!manageBgQueueRef.current) manageBgQueueRef.current = createMcpRefreshQueue(MCP_TOOLS_BG_CONCURRENCY);
			manageBgQueueRef.current.enqueue(key, () => {
				if (manageUnmountedRef.current) return;
				return loadConnectorTools(connectorName, true, { background: true });
			});
		}, [record?.name, loadConnectorTools]);

		const autoLoadConnectorTools = useCallback((_owner, name) => {
			if (!record?.name) return;
			const key = `${record.name}::${name}`;
			const forceStdio = typeof consumeStdioForceRefresh === "function" && consumeStdioForceRefresh(key);
			const cached = GLOBAL_MCP_TOOLS_CACHE[key];
			const hasCached = Array.isArray(cached?.tools);
			if (forceStdio) {
				if (hasCached) enqueueManageBgRefresh(name);
				else void loadConnectorTools(name, true);
				return;
			}
			if (!hasCached) {
				void loadConnectorTools(name, false).then((res) => {
					if (res?.ok && res.cached && typeof isMcpRefreshDue === "function" && isMcpRefreshDue(key)) {
						enqueueManageBgRefresh(name);
					}
				});
				return;
			}
			if (typeof isMcpRefreshDue === "function" && isMcpRefreshDue(key)) {
				enqueueManageBgRefresh(name);
				return;
			}
			void loadConnectorTools(name, false);
		}, [record?.name, enqueueManageBgRefresh, loadConnectorTools]);
		useAutoMcpTools((record.connectors || []).map(connector => ({
			owner: record.name, name: connector.name, connected: connector.enabled === true && !(connector.pending && connector.connected !== true),
			revision: JSON.stringify([record.installedAt, connector]),
		})), autoLoadConnectorTools);

		const toggleExpandConnector = useCallback((connectorName) => {
			setExpandedConnectors((prev) => {
				const nextState = !prev[connectorName];
				return { ...prev, [connectorName]: nextState };
			});
		}, []);

		const toggleTool = useCallback(async (connectorName, toolName, forcedEnabled) => {
			const key = `${record.name}::${connectorName}`;
			const cached = GLOBAL_MCP_TOOLS_CACHE[key] || {};
			const currTools = connectorToolsData[connectorName]?.tools || cached.tools || [];
			const currDisabled = connectorToolsData[connectorName]?.disabledTools || cached.disabledTools || [];

			const isCurrentlyDisabled = currDisabled.includes(toolName);
			const willBeEnabled = typeof forcedEnabled === "boolean" ? forcedEnabled : isCurrentlyDisabled;

			const nextDisabled = willBeEnabled
				? currDisabled.filter((t) => t !== toolName)
				: Array.from(new Set([...currDisabled, toolName]));

			// Persist immediately in memory and localStorage cache
			saveMcpToolsCache(key, {
				tools: currTools,
				disabledTools: nextDisabled,
			});

			setConnectorToolsData((prev) => {
				const prevConn = prev[connectorName] || {};
				return {
					...prev,
					[connectorName]: {
						...prevConn,
						tools: prevConn.tools || currTools,
						disabledTools: nextDisabled,
					},
				};
			});

			try {
				const res = await api(`/plugins/${encodeURIComponent(record.name)}/connectors/${encodeURIComponent(connectorName)}/tools/toggle`, {
					method: "POST",
					body: JSON.stringify({ toolName, enabled: willBeEnabled }),
				});
				if (res && Array.isArray(res.disabledTools)) {
					saveMcpToolsCache(key, {
						tools: currTools,
						disabledTools: res.disabledTools,
					});
					setConnectorToolsData((prev) => ({
						...prev,
						[connectorName]: {
							...(prev[connectorName] || {}),
							disabledTools: res.disabledTools,
						},
					}));
					// Tool permissions participate in the source group identity.
					void refreshState({ quiet: true });
				}
			} catch (e) {
				showToast("操作失败", e.message, { restart: false });
				loadConnectorTools(connectorName);
			}
		}, [record?.name, connectorToolsData, loadConnectorTools, refreshState, showToast]);

		const sourceRows = rows?.[record.sourceId];
		const source = state.sources.find((item) => item.id === record.sourceId);
		const [lookedUpPlugin, setLookedUpPlugin] = useState(null);
		const marketPlugin = Array.isArray(sourceRows)
			? sourceRows.find((p) => p.name === record.name)
			: source && lookedUpPlugin?.sourceId === record.sourceId && lookedUpPlugin.name === record.name ? lookedUpPlugin : null;

		useEffect(() => {
			if (!source || Array.isArray(sourceRows)) return;
			let alive = true;
			api("/plugins/" + encodeURIComponent(record.sourceId) + "/" + encodeURIComponent(record.name))
				.then((res) => { acceptChecks?.(res?.updateChecks); if (alive) setLookedUpPlugin(res?.plugin || null); })
				.catch(() => {});
			return () => { alive = false; };
		}, [record.name, record.sourceId, source?.id, sourceRows]);

		const installedVersion = record.version || "1.0.0";
		const checked = state.updateChecks?.entries?.find(p => p.sourceId === record.sourceId && p.name === record.name);
		const latestVersion = source ? getPluginUpdateVersion(record, checked || marketPlugin) : null;

		const localManageRef = useRef(null);
		const manageRef = containerRef || localManageRef;
		const [manageMaskClass, setManageMaskClass] = useState("");

		const updateManageMask = useCallback(() => {
			const el = manageRef.current;
			if (!el) return;
			const { scrollTop, scrollHeight, clientHeight } = el;
			const maxScroll = scrollHeight - clientHeight;
			if (maxScroll <= 4) {
				setManageMaskClass("");
				return;
			}
			const canScrollUp = scrollTop > 4;
			const canScrollDown = scrollTop < maxScroll - 4;
			if (canScrollUp && canScrollDown) {
				setManageMaskClass(" mask-both");
			} else if (canScrollDown) {
				setManageMaskClass(" mask-bottom");
			} else if (canScrollUp) {
				setManageMaskClass(" mask-top");
			} else {
				setManageMaskClass("");
			}
		}, []);

		useEffect(() => {
			updateManageMask();
			window.addEventListener("resize", updateManageMask);
			return () => window.removeEventListener("resize", updateManageMask);
		}, [updateManageMask]);

		useLayoutEffect(() => {
			if (record) {
				setTab(scrollState?.manageTab || initialTab || "skills");
				setTabQuery("");
				setSearchOpen(false);
				updateManageMask();
			}
		}, [record?.name, initialTab, updateManageMask]);
		useRememberedDetailScroll(`${record?.name}:${tab}`, manageRef, scrollState, updateManageMask, record);

		useLayoutEffect(() => { updateManageMask(); });
		useEffect(() => {
			const el = manageRef.current;
			const observer = el && typeof ResizeObserver === "function" ? new ResizeObserver(updateManageMask) : null;
			if (observer) { observer.observe(el); Array.from(el.children).forEach(child => observer.observe(child)); }
			return () => observer?.disconnect();
		}, [record, tab, tabQuery, updateManageMask]);

		useEffect(() => {
			if (searchOpen && searchInputRef.current) {
				searchInputRef.current.focus();
			}
		}, [searchOpen]);

		useEffect(() => {
			refreshState();
		}, []);

		const authorName = resolveKnownAuthor(record?.author, marketPlugin?.author, marketPlugin?.detail?.author);
		const skills = (Array.isArray(record.skills) && record.skills.length > 0)
			? record.skills
			: (marketPlugin?.detail?.skills && Array.isArray(marketPlugin.detail.skills) && marketPlugin.detail.skills.length > 0)
				? marketPlugin.detail.skills
				: (marketPlugin?.skills && Array.isArray(marketPlugin.skills) && marketPlugin.skills.length > 0)
					? marketPlugin.skills
					: (record.skills || []);
		const agents = (Array.isArray(record.agents) && record.agents.length > 0)
			? record.agents
			: (marketPlugin?.detail?.agents && Array.isArray(marketPlugin.detail.agents) && marketPlugin.detail.agents.length > 0)
				? marketPlugin.detail.agents
				: (marketPlugin?.agents && Array.isArray(marketPlugin.agents) && marketPlugin.agents.length > 0)
					? marketPlugin.agents
					: (record.agents || []);
		const prompts = (Array.isArray(record.prompts) && record.prompts.length > 0)
			? record.prompts
			: (marketPlugin?.detail?.prompts && Array.isArray(marketPlugin.detail.prompts) && marketPlugin.detail.prompts.length > 0)
				? marketPlugin.detail.prompts
				: (marketPlugin?.prompts && Array.isArray(marketPlugin.prompts) && marketPlugin.prompts.length > 0)
					? marketPlugin.prompts
					: (record.prompts || []);
		const connectors = (Array.isArray(record.connectors) && record.connectors.length > 0)
			? record.connectors
			: (marketPlugin?.detail?.connectors && Array.isArray(marketPlugin.detail.connectors) && marketPlugin.detail.connectors.length > 0)
				? marketPlugin.detail.connectors
				: (marketPlugin?.connectors && Array.isArray(marketPlugin.connectors) && marketPlugin.connectors.length > 0)
					? marketPlugin.connectors
					: (record.connectors || []);
		const hooks = (Array.isArray(record.hooks) && record.hooks.length > 0)
			? record.hooks
			: (marketPlugin?.detail?.hooks && Array.isArray(marketPlugin.detail.hooks) && marketPlugin.detail.hooks.length > 0)
				? marketPlugin.detail.hooks
				: (marketPlugin?.hooks && Array.isArray(marketPlugin.hooks) && marketPlugin.hooks.length > 0)
					? marketPlugin.hooks
					: (record.hooks || []);
		const lspServers = (Array.isArray(record.lspServers) && record.lspServers.length > 0)
			? record.lspServers
			: (marketPlugin?.detail?.lspServers && Array.isArray(marketPlugin.detail.lspServers) && marketPlugin.detail.lspServers.length > 0)
				? marketPlugin.detail.lspServers
				: (marketPlugin?.lspServers && Array.isArray(marketPlugin.lspServers) && marketPlugin.lspServers.length > 0)
					? marketPlugin.lspServers
					: (record.lspServers || []);

		const serverEnabled = record.enabled !== false;
		const pluginEnabled = optimisticEnabled !== null ? optimisticEnabled : serverEnabled;

		const applyToggleState = async (result) => {
			if (result?.plugin && patchPluginInState) {
				patchPluginInState(result.plugin);
				void refreshState();
			} else {
				await refreshState();
			}
		};

		const toggle = async () => {
			if (toggling || updating || busy || togglingConn) return;
			const next = !serverEnabled;
			setOptimisticEnabled(next);
			setToggling(true);
			try {
				const result = await api(`/plugins/${encodeURIComponent(record.name)}/toggle`, {
					method: "POST",
					body: JSON.stringify({ enabled: next }),
				});
				if (result?.ok === false) {
					setOptimisticEnabled(null);
					await refreshState();
					showToast("操作失败", result.error || "插件状态已变更，请刷新后重试", { restart: false });
					return;
				}
				syncPluginToggleCooldown(record, next);
				await applyToggleState(result);
				void showApplicationToast(showToast, result, next ? "已启用插件" : "已禁用插件", "插件状态已实时更新并生效。");
			} catch (e) {
				setOptimisticEnabled(null);
				showToast("操作失败", e.message, { restart: false });
			} finally {
				setOptimisticEnabled(null);
				setToggling(false);
			}
		};

		const toggleConn = async (connectorName, currentConnected, connector) => {
			if (toggling || updating || busy || togglingConn) return;
			const nextConnected = !currentConnected;
			if (enableTimeouts[connectorName]) setEnableTimeouts(prev => ({ ...prev, [connectorName]: null }));
			setOptimisticConn((prev) => ({ ...prev, [connectorName]: nextConnected }));
			setTogglingConn(connectorName);
			try {
				const result = await api(`/plugins/${encodeURIComponent(record.name)}/connectors/${encodeURIComponent(connectorName)}/toggle`, {
					method: "POST",
					body: JSON.stringify({ enabled: nextConnected }),
				});
				if (result?.ok === false) {
					setOptimisticConn((prev) => { const n = { ...prev }; delete n[connectorName]; return n; });
					if (result.authExpired) {
						openAuthDialog(connectorName, connector, true);
						await refreshState();
						return;
					}
					if (nextConnected && result.timedOut) {
						setEnableTimeouts(prev => ({ ...prev, [connectorName]: result.error }));
						return;
					}
					await refreshState();
					showToast("操作失败", result.error || "请检查 MCP 配置后重试", { restart: false });
					return;
				}
				const connKey = `${record.name}::${connectorName}`;
				const connMeta = Array.isArray(record?.connectors)
					? record.connectors.find((c) => (typeof c === "string" ? c : c?.name) === connectorName)
					: null;
				const isStdio = connMeta && typeof connMeta === "object"
					? (String(connMeta.type || (connMeta.url ? "http" : "stdio")).toLowerCase() === "stdio")
					: true;
				if (nextConnected) {
					if (isStdio) {
						clearMcpRefreshCooldown(connKey);
						queueStdioForceRefresh(connKey);
					} else {
						markMcpRefreshCooldown(connKey);
					}
				} else {
					bumpMcpToolsSeq(connKey);
				}
				await applyToggleState(result);
				void showApplicationToast(showToast, result, nextConnected ? "已连接 Connector" : "已断开 Connector", `MCP 服务 ${connectorName} 配置已实时更新。`);
			} catch (e) {
				setOptimisticConn((prev) => { const n = { ...prev }; delete n[connectorName]; return n; });
				showToast("操作失败", e.message, { restart: false });
			} finally {
				setOptimisticConn((prev) => { const n = { ...prev }; delete n[connectorName]; return n; });
				setTogglingConn(null);
			}
		};

		const remove = async () => {
			if (toggling || updating || busy || togglingConn) return;
			setBusy(true);
			try {
				const result = await api(`/plugins/${encodeURIComponent(record.name)}`, { method: "DELETE" });
				if (result?.ok === false) {
					await refreshState();
					showToast("卸载失败", result.error || "卸载未能完成，请稍后重试", { restart: false });
					return;
				}
				clearMcpToolsCache((k) => k.startsWith(`${record.name}::`));
				await refreshState();
				void showApplicationToast(showToast, result, "已卸载插件", "插件副本与技能注册已实时移除并生效。");
				onClose();
			} catch (e) {
				showToast("卸载失败", e.message, { restart: false });
			} finally {
				setBusy(false);
				setConfirmRemove(false);
			}
		};

		const getArgsJsonError = (s) => {
			const raw = (s || "").trim();
			if (!raw) return null;
			try {
				const parsed = JSON.parse(raw);
				if (!Array.isArray(parsed) || !parsed.every(item => typeof item === "string")) return "Arguments 必须是字符串数组";
				return null;
			} catch {
				return "Must be valid JSON.";
			}
		};

		const availableTabs = [
			skills.length > 0 && "skills",
			agents.length > 0 && "agents",
			connectors.length > 0 && "connectors",
			hooks.length > 0 && "hooks",
			prompts.length > 0 && "prompts",
			lspServers.length > 0 && "lsp",
		].filter(Boolean);

		const activeTab = availableTabs.includes(tab) ? tab : (availableTabs[0] || "skills");

		const filterItems = (arr, extract) => {
			if (!tabQuery.trim()) return arr;
			const q = tabQuery.trim().toLowerCase();
			return arr.filter((item) => {
				const text = extract(item).toLowerCase();
				return text.includes(q) || q.split(/\s+/).every((word) => text.includes(word));
			});
		};

		const visibleSkills = filterItems(skills, (s) => typeof s === "string" ? s : `${s.name || ""} ${s.command || ""} ${s.description || ""}`);
		const visibleAgents = filterItems(agents, (a) => typeof a === "string" ? a : `${a.name || a.file || ""} ${a.description || ""}`);
		const visiblePrompts = filterItems(prompts, (p) => typeof p === "string" ? p : p.name || "");
		const visibleHooks = filterItems(hooks, (h) => typeof h === "string" ? h : `${h.name || h.event || ""} ${h.command || ""}`);
		const visibleLspServers = filterItems(lspServers, (ls) => typeof ls === "string" ? ls : `${ls.name || ""} ${ls.command || ""}`);
		const visibleConnectors = filterItems(connectors, (c) => {
			if (typeof c === "string") return c;
			return `${c.name || ""} ${c.type || ""} ${c.displayUrl || c.url || ""} ${c.displayCommand || c.command || ""} ${((c.displayArgs || c.args) || []).join(" ")}`;
		});
		const openAuthDialog = (connectorName, connObj, authExpired = connObj?.authExpired === true) => {
			const existingHeaders = (connObj && typeof connObj === "object" && connObj.headers) ? connObj.headers : {};
			const token = (!connObj?.oauth || connObj.oauth === "none") && mcpBearerHeader(existingHeaders);
			const headerEntries = Object.entries(existingHeaders)
				.filter(([k]) => !token || k.toLowerCase() !== "authorization")
				.filter(([_, v]) => typeof v === "string" && !hasUnresolvedVarPlaceholder(v) && v.trim().length > 0)
				.map(([k, v], i) => makeKvRow("header", `h_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`, k, v));

			const existingEnv = (connObj && typeof connObj === "object" && connObj.env) ? connObj.env : {};
			const envEntries = Object.entries(existingEnv)
				.filter(([_, v]) => typeof v === "string" && !hasUnresolvedVarPlaceholder(v) && v.trim().length > 0)
				.map(([k, v], i) => makeKvRow("env", `e_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`, k, v != null ? String(v) : ""));

			const isHttpOnly = !!(connObj && (connObj.url || isRemoteTransport(connObj.type)) && !connObj.command);
			const isStdioOnly = !!(connObj && (connObj.command || connObj.type === "stdio") && !connObj.url);
			const allowedTransports = isHttpOnly ? ["http"] : (isStdioOnly ? ["stdio"] : ["http", "stdio"]);
			const initialTransport = isHttpOnly ? "http" : (isStdioOnly ? "stdio" : (connObj && connObj.type === "stdio" ? "stdio" : "http"));

			let rawArgs = "";
			if (connObj && connObj.args) {
				if (Array.isArray(connObj.args)) {
					rawArgs = connObj.args.length > 0 ? JSON.stringify(connObj.args) : "";
				} else {
					const s = String(connObj.args).trim();
					rawArgs = (s === "[]" || s === '[""]') ? "" : s;
				}
			}

			const initUrl = (connObj && connObj.url) || (connectorName === "notion" ? "https://mcp.notion.com/mcp" : (connectorName === "github" ? "https://api.githubcopilot.com/mcp/" : ""));
			const initOAuth = (connObj && connObj.oauth) || "none";
			const initClientId = (connObj && connObj.oauthClientId) || "";
			const initCallbackPort = (connObj && connObj.oauthCallbackPort) || "";
			const initScope = (connObj && connObj.oauthScope) || "";

			setAuthDialog({
				connectorName,
				transport: initialTransport,
				allowedTransports,
				url: initUrl,
				command: (connObj && connObj.command) || "",
				cwd: connObj?.cwd,
				bearer: !!token, savedBearerHeader: token || "", bearerToken: "", savedBearerUrl: token ? initUrl.trim() : "",
				headersList: headerEntries,
				args: rawArgs,
				envList: envEntries,
				oauth: initOAuth,
				...pluginAuthDefaults(connObj?.authHint),
				oauthClientId: initClientId,
				oauthClientSecret: "",
				oauthHasClientSecret: (connObj && connObj.oauthHasClientSecret) === true,
				oauthCallbackPort: initCallbackPort,
				oauthScope: initScope,
				authExpired,
				oauthBaseline: {
					name: connectorName,
					url: initUrl,
					oauth: initOAuth,
					oauthClientId: initClientId,
					oauthCallbackPort: initCallbackPort,
					oauthScope: initScope,
					oauthAuthenticated: !authExpired && connObj?.oauthAuthenticated === true,
				},
				testing: false,
				saving: false,
				status: "untested",
				statusMessage: "",
				lastResult: null,
			});
		};

		// Opened from the MCP page's gear: land directly on that connector's
		// auth/config dialog instead of making the user find the row again.
		// The ref guard keeps it to once per mount, and leaves it retryable if
		// the connector list has not arrived from the market yet.
		const openedInitialConnectorRef = useRef(false);
		useEffect(() => {
			if (openedInitialConnectorRef.current || !initialConnector || !record) return;
			const found = connectors.find((c) => (typeof c === "string" ? c : c.name) === initialConnector);
			if (!found) return;
			openedInitialConnectorRef.current = true;
			openAuthDialog(initialConnector, found);
		}, [record, connectors, initialConnector]);

		useDialogEscape(!!(authDialog || confirmRemove), () => {
			if (authDialog) closeAuthDialog();
			if (confirmRemove && !busy) setConfirmRemove(false);
		});

		return h(React.Fragment, null,
			h("div", {
				ref: manageRef,
				className: "cpm-manage" + manageMaskClass,
				onWheelCapture: toolHover.suspend,
				onScroll: () => { toolHover.suspend(); updateManageMask(); },
			},
				h("div", { className: "cpm-manage-head" },
					h("button", { className: "cpm-back", style: { padding: 0 }, onClick: onBack }, h(IconChevronLeft), "Back"),
				),

			h("div", { className: "cpm-title-row" },
				h("div", { className: "cpm-title-group" },
					h(PluginIcon, {
						artwork,
						displayedIcons,
						catalog: !!iconPlugin,
						plugin: iconPlugin || (marketPlugin ? {
							...marketPlugin,
							...record,
							icons: (record?.icons && (record.icons.light?.length || record.icons.dark?.length)) ? record.icons : marketPlugin.icons,
							author: authorName || undefined,
							homepage: record?.homepage || marketPlugin.homepage,
							description: record?.description || marketPlugin.description,
							displayName: record?.displayName || marketPlugin.displayName,
							source: record?.source || marketPlugin.source,
						} : { ...record, author: authorName || undefined }),
						isDark: dark,
						eager: true,
					}),
					h("div", { className: "cpm-title" }, record.displayName || marketPlugin?.displayName || record.name),
				),
				h("button", {
					className: "cpm-btn cpm-btn-secondary",
					disabled: busy || updating || toggling || Boolean(togglingConn) || !latestVersion,
					"data-cpm-tip": updating ? "正在更新…" : (latestVersion ? `可更新至 v${latestVersion}` : `已安装版本 v${installedVersion}`),
					onClick: () => { if (latestVersion && !(busy || updating || toggling || togglingConn)) onUpdate(record.name); },
				}, updating ? "Updating…" : "Update"),
				h("button", {
					type: "button", className: "cpm-btn cpm-btn-danger",
					disabled: busy || updating || toggling || Boolean(togglingConn),
					onClick: () => setConfirmRemove(true),
				}, "Remove"),
				h("button", {
					className: "cpm-toggle" + (pluginEnabled ? " on" : ""),
					onClick: (busy || updating || toggling || togglingConn) ? undefined : toggle,
					disabled: busy || updating || toggling || Boolean(togglingConn),
				}),
			),

			h("dl", { className: "cpm-meta" },
				h("div", null,
					h("dt", { className: "k" }, "Source"),
					h("dd", { className: "v" },
						h("a", { href: source ? source.url : "#", target: "_blank", rel: "noreferrer" },
							`Marketplace (${source ? source.name : record.sourceId})`,
						),
					),
				),
				h("div", null,
					h("dt", { className: "k" }, "Version"),
					h("dd", { className: "v" }, record.version || "1.0.0"),
				),
				authorName ? h("div", null,
					h("dt", { className: "k" }, "Author"),
					h("dd", { className: "v" }, authorName),
				) : null,
			),

			record.description && h("div", { className: "cpm-section" },
				h("div", { className: "cpm-section-title" }, "Description"),
				h("div", { className: "cpm-desc", style: { marginTop: 6 } }, h(SmartMarkdown, { text: record.description })),
			),
			record.connectorWarning && h("p", { className: "cpm-skill-warning", role: "alert" }, record.connectorWarning),

			// Capability Tabs
			availableTabs.length > 0 && h("div", { className: "cpm-tabs" },
				skills.length > 0 && h("button", {
					className: "cpm-tab2" + (activeTab === "skills" ? " active" : ""),
					onClick: () => setTab("skills"),
				}, "Skills"),
				agents.length > 0 && h("button", {
					className: "cpm-tab2" + (activeTab === "agents" ? " active" : ""),
					onClick: () => setTab("agents"),
				}, "Agents"),
				connectors.length > 0 && h("button", {
					className: "cpm-tab2" + (activeTab === "connectors" ? " active" : ""),
					onClick: () => setTab("connectors"),
				}, "Connectors"),
				hooks.length > 0 && h("button", {
					className: "cpm-tab2" + (activeTab === "hooks" ? " active" : ""),
					onClick: () => setTab("hooks"),
				}, "Hooks"),
				prompts.length > 0 && h("button", {
					className: "cpm-tab2" + (activeTab === "prompts" ? " active" : ""),
					onClick: () => setTab("prompts"),
				}, "Prompts"),
				lspServers.length > 0 && h("button", {
					className: "cpm-tab2" + (activeTab === "lsp" ? " active" : ""),
					onClick: () => setTab("lsp"),
				}, "LSP Servers"),
				h("div", { className: "cpm-tabbar-search" },
					!searchOpen && h("button", {
						className: "cpm-tab-search-btn",
						onClick: () => setSearchOpen(true),
					}, h(IconSearch)),
					searchOpen && h("div", { className: "cpm-tab-search-box" },
						h("svg", {
							width: 14,
							height: 14,
							viewBox: "0 0 24 24",
							fill: "none",
							stroke: "var(--cpm-muted)",
							strokeWidth: 2,
							strokeLinecap: "round",
							strokeLinejoin: "round",
							style: { flexShrink: 0 },
						},
							h("circle", { cx: 11, cy: 11, r: 8 }),
							h("line", { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }),
						),
						h("input", {
							ref: searchInputRef,
							className: "cpm-tab-search-input",
							value: tabQuery,
							placeholder: activeTab === "skills" ? "Search skills" : (activeTab === "agents" ? "Search agents" : (activeTab === "connectors" ? "Search connectors" : (activeTab === "hooks" ? "Search hooks" : (activeTab === "lsp" ? "Search LSP servers" : "Search...")))),
							onChange: (e) => setTabQuery(e.target.value),
							onKeyDown: (e) => {
								if (e.key === "Escape") {
									if (tabQuery) setTabQuery("");
									else setSearchOpen(false);
								}
							},
							onBlur: () => {
								if (!tabQuery) setSearchOpen(false);
							},
						}),
						tabQuery && h("button", {
							className: "cpm-tab-search-clear",
							"aria-label": "清空",
							onMouseDown: (e) => e.preventDefault(),
							onClick: () => {
								setTabQuery("");
								if (searchInputRef.current) searchInputRef.current.focus();
							},
						},
							h("svg", {
								width: 10,
								height: 10,
								viewBox: "0 0 24 24",
								fill: "none",
								stroke: "currentColor",
								strokeWidth: 2.5,
								strokeLinecap: "round",
								strokeLinejoin: "round",
							},
								h("line", { x1: "18", y1: "6", x2: "6", y2: "18" }),
								h("line", { x1: "6", y1: "6", x2: "18", y2: "18" }),
							),
						),
					),
				),
			),

			availableTabs.length > 0 && h("div", { className: "cpm-hint" },
				activeTab === "skills" ? "用户快捷斜杠命令，可在对话中输入 / 唤起，或由主 Agent 自动执行。" :
				(activeTab === "agents" ? "任务级专业子代理（Subagents），在对话中主模型通过 subagent 工具按需自律委派调用，不污染全局斜杠命令与会话预设。" :
				(activeTab === "connectors" ? "Model Context Protocol (MCP) 上下文连接器，提供外部工具与数据接入。" :
				(activeTab === "hooks" ? "生命周期钩子，在会话事件与工具执行期间自动触发。" :
				(activeTab === "lsp" ? "语言服务器（LSP），为代码编辑提供跳转定义、查找引用、悬停等智能能力。" :
				"自定义提示词模板，可在对话中引用。"))))
			),

			availableTabs.length === 0 && h("div", { className: "cpm-empty", style: { padding: "40px 20px", textAlign: "center" } }, "该插件未提供任何技能、MCP 连接器或预设组件。"),

			activeTab === "skills" && h("div", { className: "cpm-skill-list" },
				visibleSkills.length === 0 && h("div", { className: "cpm-empty" }, tabQuery ? "未找到匹配的技能" : "没有可用技能"),
				visibleSkills.map((s) => {
					const cmd = typeof s === "string" ? (s.startsWith("/") ? s : `/${s}`) : (s.command || (s.name ? (s.name.startsWith("/") ? s.name : `/${s.name}`) : ""));
					let desc = typeof s === "string" ? "" : (s.description || "");
					if (desc === ">" || desc === "|" || desc === ">-" || desc === "|-") desc = "";
					return h("div", { key: cmd || s.name || "skill", className: "cpm-skill-item" },
						h("div", { className: "cpm-skill-name" }, cmd || s.name || "skill"),
						desc ? h("div", { className: "cpm-skill-desc" }, h(SmartMarkdown, { text: desc })) : null,
					);
				}),
			),

			activeTab === "agents" && h("div", null,
				visibleAgents.length === 0 && h("div", { className: "cpm-empty" }, tabQuery ? "未找到匹配的 agents" : "没有可用 agents"),
				visibleAgents.length > 0 && h("ul", { className: "cpm-agent-list", "aria-label": "Agents" },
					visibleAgents.map((agent, index) => h(AgentCard, { key: (typeof agent === "string" ? agent : agent?.file || agent?.name) || index, agent }))),
			),

			activeTab === "hooks" && h("div", { className: "cpm-skill-list" },
				visibleHooks.length === 0 && h("div", { className: "cpm-empty" }, tabQuery ? "未找到匹配的 hooks" : "没有可用 hooks"),
				visibleHooks.map((hookItem) => {
					const hName = typeof hookItem === "string" ? hookItem : hookItem.name || hookItem.event || String(hookItem);
					const isConfigFile = hName.endsWith(".json") || hName.endsWith(".yaml") || hName.endsWith(".yml");
					const isScript = hName.endsWith(".sh") || hName.endsWith(".cmd") || hName.endsWith(".bat") || hName.endsWith(".js") || hName.endsWith(".py");
					const hookDesc = isConfigFile
						? "Lifecycle hook configuration manifest"
						: (isScript ? "Executable hook trigger script" : "Session event & lifecycle hook trigger");
					return h("div", { key: hName, className: "cpm-skill-item" },
						h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
							h("div", { className: "cpm-skill-name" }, hName),
							h("span", {
								style: {
									fontSize: 11,
									fontWeight: 600,
									padding: "2px 6px",
									borderRadius: 4,
									background: isConfigFile ? "rgba(99, 102, 241, 0.12)" : (isScript ? "rgba(245, 158, 11, 0.12)" : "rgba(16, 185, 129, 0.12)"),
									color: isConfigFile ? "#6366f1" : (isScript ? "#f59e0b" : "#10b981"),
								},
							}, isConfigFile ? "CONFIG" : (isScript ? "SCRIPT" : "EVENT")),
						),
						h("div", { className: "cpm-skill-desc", style: { marginTop: 4 } }, hookDesc),
					);
				}),
			),

			activeTab === "prompts" && h("div", { className: "cpm-skill-list" },
				visiblePrompts.length === 0 && h("div", { className: "cpm-empty" }, tabQuery ? "未找到匹配的 prompts" : "没有可用 prompts"),
				visiblePrompts.map((p) => {
					const pName = typeof p === "string" ? p : p.name || String(p);
					return h("div", { key: pName, className: "cpm-skill-item" },
						h("div", { className: "cpm-skill-name" }, pName),
						h("div", { className: "cpm-skill-desc" }, "Custom prompt template"),
					);
				}),
			),

			activeTab === "lsp" && h("div", { className: "cpm-skill-list" },
				visibleLspServers.length === 0 && h("div", { className: "cpm-empty" }, tabQuery ? "未找到匹配的 LSP servers" : "没有 LSP servers"),
				visibleLspServers.map((ls) => {
					const lsName = typeof ls === "string" ? ls : (ls.name || "");
					const cmd = typeof ls === "object" ? (ls.command || "") : "";
					const extToLang = typeof ls === "object" && ls.extensionToLanguage && typeof ls.extensionToLanguage === "object"
						? Object.keys(ls.extensionToLanguage)
						: [];
					const isActive = typeof ls === "object" ? (ls.active === true) : false;
					const missingCommand = typeof ls === "object" ? (ls.missingCommand === true) : false;
					return h("div", {
						key: lsName,
						className: "cpm-skill-item",
						style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, width: "100%" },
					},
						h("div", { style: { minWidth: 0, flex: 1 } },
							h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
								h("div", { className: "cpm-skill-name" }, lsName),
								h("span", {
									style: {
										fontSize: 11,
										fontWeight: 600,
										padding: "2px 7px",
										borderRadius: 4,
										background: missingCommand ? "rgba(239, 68, 68, 0.12)" : (isActive ? "rgba(34, 197, 94, 0.12)" : "rgba(161, 161, 170, 0.12)"),
										color: missingCommand ? "#ef4444" : (isActive ? "#22c55e" : "var(--cpm-muted)"),
										whiteSpace: "nowrap",
									},
								}, missingCommand ? "● 未安装二进制文件" : (isActive ? "● 已激活" : "○ 未激活")),
							),
							missingCommand && h("div", {
								className: "cpm-skill-desc",
								style: { marginTop: 3, color: "#ef4444", opacity: 0.9 },
							}, `未找到命令 "${cmd || lsName}"，请安装该二进制文件后回到此页面，将自动激活。`),
							cmd && h("div", { className: "cpm-skill-desc" }, cmd),
							extToLang.length > 0 && h("div", { className: "cpm-skill-desc", style: { marginTop: 2, opacity: 0.7 } }, extToLang.join(", ")),
						),
					);
				}),
			),

			activeTab === "connectors" && h("div", { className: "cpm-skill-list" },
				visibleConnectors.length === 0 && h("div", { className: "cpm-empty" }, tabQuery ? "未找到匹配的 connectors" : "没有 connectors"),
				visibleConnectors.map((c) => {
					const cName = typeof c === "string" ? c : c.name;
					const toolsInfo = connectorToolsData[cName];
					const authExpired = c.authExpired === true || toolsInfo?.authExpired === true;
					const needsAuth = typeof c === "object" ? (c.needsAuth === true) : false;
					const isAuthenticated = typeof c === "object" ? (c.authenticated === true) : true;
					const isConnected = !authExpired && c.connected === true;
					const serverConnEnabled = typeof c === "object" ? (c.enabled === true) : isConnected;
					const isEnabled = !authExpired && (Object.prototype.hasOwnProperty.call(optimisticConn, cName) ? optimisticConn[cName] : serverConnEnabled);
					const transport = typeof c === "object" ? (c.type || (c.url ? "HTTP" : "stdio")) : "MCP";
					const dispUrl = typeof c === "object" ? (c.displayUrl || c.url) : "";
					const dispCmd = typeof c === "object" ? (c.displayCommand || c.command) : "";
					const dispArgs = typeof c === "object" ? (c.displayArgs || c.args || []) : [];
					const endpoint = typeof c === "object" ? (dispUrl || (dispCmd ? `${dispCmd} ${dispArgs.join(" ")}`.trim() : "")) : "";
					const isRemote = transport !== "stdio";
					const isPendingVerify = isRemote ? !isConnected : (needsAuth && !isAuthenticated);
					const isExpanded = !!expandedConnectors[cName];
					const toolsList = toolsInfo?.tools || [];
					const disabledTools = toolsInfo?.disabledTools || [];

					return h("div", {
						key: cName,
						className: "cpm-skill-item cpm-connector-item",
						style: { display: "flex", flexDirection: "column", alignItems: "stretch", padding: "12px 2px", gap: 0 },
					},
						h("div", {
							style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 14, width: "100%" },
						},
							h("div", { style: { minWidth: 0, flex: 1 } },
								h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
									h("div", { className: "cpm-skill-name" }, cName),
									h(isPendingVerify ? "button" : "span", {
										className: isPendingVerify ? "cpm-status-btn" : "",
										style: {
											fontSize: 11.5,
											fontWeight: 600,
											padding: "2px 7px",
											borderRadius: 4,
											background: isConnected ? "rgba(37, 99, 235, 0.12)" : (isPendingVerify ? "rgba(245, 158, 11, 0.14)" : "rgba(161, 161, 170, 0.12)"),
											color: isConnected ? "#3b82f6" : (isPendingVerify ? "#f59e0b" : "var(--cpm-muted)"),
											border: isPendingVerify ? "1px solid rgba(245, 158, 11, 0.28)" : "none",
											cursor: isPendingVerify ? "pointer" : "default",
											display: "inline-flex",
											alignItems: "center",
											outline: "none",
											transition: "all 0.15s ease",
										},
										onClick: isPendingVerify ? () => openAuthDialog(cName, c, authExpired) : undefined,
									}, authExpired ? "○ 登录凭证已过期" : (isConnected ? "● 已连接" : (isPendingVerify ? "○ 待验证" : "○ 未连接"))),

									!isEnabled && !authExpired && enableTimeouts[cName] && h(McpDiscoveryStatus, {
										info: { error: enableTimeouts[cName], timedOut: true }, onRetry: () => toggleConn(cName, false, c) }),
									isEnabled && h(McpDiscoveryStatus, {
										info: toolsInfo, expanded: isExpanded,
										onExpand: () => toggleExpandConnector(cName), onRetry: () => loadConnectorTools(cName, true),
									}),
								),
								h("div", { className: "cpm-skill-desc", style: { marginTop: 4 } },
									endpoint ? `${transport.toUpperCase()} · ${endpoint}` : "Model Context Protocol (MCP) 服务连接器",
								),
							),
							h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexShrink: 0 } },
								h("button", {
									className: "cpm-icon-btn",
									style: { width: 28, height: 28, padding: 0, borderRadius: 6 },
									disabled: busy || updating || toggling || Boolean(togglingConn),
									onClick: () => openAuthDialog(cName, c, authExpired),
								}, h(IconSettings, { size: 14 })),
								h("button", {
									className: "cpm-toggle" + (isEnabled ? " on" : ""),
									"aria-label": authExpired ? `重新登录 ${cName}` : (isEnabled ? "停用" : "启用"),
									"aria-haspopup": authExpired ? "dialog" : undefined,
									disabled: busy || updating || toggling || Boolean(togglingConn),
									onClick: () => {
										if (authExpired || (!isEnabled && !c.configured && ((isRemote && !isConnected) || (needsAuth && !isAuthenticated)))) {
											openAuthDialog(cName, c, authExpired);
										} else {
											toggleConn(cName, isEnabled, c);
										}
									},
								}),
							),
						),

						// Figure 1 & Figure 3: Expandable Capabilities Panel
						isEnabled && isExpanded && toolsInfo && !toolsInfo.loading && !toolsInfo.error && h(McpToolsPanel, {
							loading: toolsInfo?.loading,
							error: toolsInfo?.error,
							tools: toolsList,
							disabledTools,
							loadingText: "正在启动本地 MCP 服务并解析工具列表（首次启动可能需要下载组件）…",
							onRetry: () => loadConnectorTools(cName, true),
							onHoverTool: (tool, rect, anchor, pointer, keyboard) => toolHover.enter({ connectorName: cName, tool, rect }, anchor, pointer, keyboard),
							onHoverEnd: (anchor) => toolHover.leave(anchor),
							onToggleTool: (toolName) => toggleTool(cName, toolName),
						}),
					);
				}),
			),
			),

			authDialog && h("div", { className: "cpm-dialog" },
				h("div", {
					className: "cpm-mcp-modal",
					role: "dialog",
					"aria-modal": "true",
					"aria-label": authDialog.connectorName ? `配置 MCP「${authDialog.connectorName}」` : "配置 MCP",
					onClick: (e) => e.stopPropagation(),
				},
					h("button", {
						type: "button",
						className: "cpm-mcp-close-top",
						"aria-label": "关闭",
						onClick: closeAuthDialog,
					}, h(IconClose, { size: 14 })),

					h("div", { className: "cpm-mcp-body" },
						h("div", { className: "cpm-mcp-row" },
							h("div", { className: "cpm-mcp-label" }, "Transport"),
							h("div", { className: "cpm-mcp-control" },
								h(CustomSelect, {
									value: authDialog.transport,
									options: (authDialog.allowedTransports && authDialog.allowedTransports.length === 1)
										? (authDialog.allowedTransports[0] === "stdio" ? [{ label: "Local (stdio)", value: "stdio" }] : [{ label: "Streamable HTTP", value: "http" }])
										: [
											{ label: "Streamable HTTP", value: "http" },
											{ label: "Local (stdio)", value: "stdio" },
										],
									onChange: (val) => updateAuthDialog({ transport: val }),
								}),
							),
						),

						authDialog.transport === "http" && h("div", { className: "cpm-mcp-row" },
							h("div", { className: "cpm-mcp-label" }, "URL"),
							h("div", { className: "cpm-mcp-control" },
								h("input", {
									className: "cpm-mcp-input",
									placeholder: "https://...",
									value: authDialog.url,
									onChange: (e) => updateAuthDialog(mcpUrlChange(authDialog, e.target.value)),
								}),
							),
						),

						authDialog.transport === "stdio" && h("div", { className: "cpm-mcp-row" },
							h("div", { className: "cpm-mcp-label" }, "Command"),
							h("div", { className: "cpm-mcp-control" },
								h("input", {
									className: "cpm-mcp-input",
									placeholder: "node / npx / python ...",
									value: authDialog.command || "",
									onChange: (e) => updateAuthDialog({ command: e.target.value }),
								}),
							),
						),

						authDialog.transport === "stdio" && h(McpArguments, { value: authDialog.args, error: getArgsJsonError(authDialog.args), onChange: updateAuthDialog }),

						authDialog.transport === "stdio" && h("div", { className: "cpm-mcp-row cpm-mcp-row-top" },
							h("div", { className: "cpm-mcp-label" }, "Environment variables"),
							h("div", { className: "cpm-mcp-control" },
								h(KeyValueEditor, {
									kind: "env",
									rows: authDialog.envList,
									onChange: (rows) => updateAuthDialog({ envList: rows }),
									onToggleSecret: (rows) => setAuthDialog((prev) => prev ? { ...prev, envList: rows } : null),
								}),
							),
						),
						authDialog.transport === "stdio" && h(McpWorkingDirectory, { value: authDialog.cwd, onChange: updateAuthDialog }),

						authDialog.transport === "http" && h(McpAuthFields, { form: authDialog, onChange: updateAuthDialog, idPrefix: "edit-mcp" },
							h(KeyValueEditor, {
								kind: "header",
								rows: authDialog.headersList,
								bearer: authDialog.bearer,
								onChange: (rows) => updateAuthDialog({ headersList: rows }),
								onToggleSecret: (rows) => setAuthDialog((prev) => prev ? { ...prev, headersList: rows } : null),
							}),
						),
						oauthFlow.pending && h(OauthPendingCard, { pending: oauthFlow.pending, onCancel: oauthFlow.cancel }),
					),

					h("div", { className: "cpm-mcp-footer" },
						h("div", { className: "cpm-mcp-footer-main" },
							h(McpConnectionStatus, {
								status: authDialog.status,
								statusMessage: authDialog.statusMessage,
								lastResult: authDialog.lastResult,
								authExpired: authDialog.authExpired && authDialog.oauth !== "none",
								serverName: authDialog.connectorName,
								transport: authDialog.transport,
								url: authDialog.url,
								command: authDialog.command,
								args: authDialog.args,
							}),
						),

						h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
							h("button", {
								className: "cpm-btn cpm-btn-secondary",
								disabled: authDialog.testing || authDialog.saving || !!oauthFlow.pending || !!mcpBearerProblem(authDialog) || (authDialog.transport === "stdio" && !!getArgsJsonError(authDialog.args)),
								onClick: runAuthTest,
							}, oauthFlow.pending ? "等待授权…" : (authDialog.testing ? "测试中…" : (
								needsOAuthLogin(authDialog, authDialog.oauthBaseline, authDialog.connectorName) ? "登录并连接" : authDialog.lastResult?.timedOut && !authDialog.lastResult.retrySave ? "重试" : "测试连接"
							))),

							h("button", {
								className: "cpm-btn cpm-btn-primary",
								disabled: authDialog.saving || authDialog.testing || !!oauthFlow.pending || needsOAuthLogin(authDialog, authDialog.oauthBaseline, authDialog.connectorName) || !!mcpBearerProblem(authDialog) || (authDialog.transport === "stdio" && !!getArgsJsonError(authDialog.args)),
								onClick: async () => {
									setAuthDialog((prev) => prev ? { ...prev, saving: true } : null);
									try {
										const connName = authDialog.connectorName;
										const res = await persistAuthDialog();
										if (res && res.ok === false) {
											// Ignore the saving indicator when comparing editable fields.
											const current = currentAuthDialog.current;
											if (!current || mcpFormFingerprint(current) !== mcpFormFingerprint(authDialog)) {
												setAuthDialog(prev => prev?.connectorName === connName ? { ...prev, saving: false } : prev);
												return;
											}
											if (res.authExpired) return markAuthExpired();
											const hint = discoveredAuth(current, res);
											if (hint) return updateAuthDialog({ ...hint, saving: false });
											if (res.timedOut) {
												setAuthDialog(prev => prev && { ...prev, saving: false, ...mcpSaveTimeoutState(res) });
												return;
											}
											showToast("保存失败", res.error || "配置校验未通过，请检查填写内容", { restart: false });
											setAuthDialog((prev) => prev ? { ...prev, saving: false } : null);
											return;
										}
										if (res?.plugin && patchPluginInState) {
											void refreshState();
										} else {
											await refreshState();
										}
										void loadConnectorTools(connName, true);
										void showApplicationToast(showToast, res, "配置成功", `已成功保存 ${connName} 认证信息并注册为可用 MCP 服务`);
										closeAuthDialog();
									} catch (err) {
										const rawMsg = err?.message || err;
										const msg = typeof cleanMcpErrorText === "function" ? cleanMcpErrorText(rawMsg) : String(rawMsg || "保存失败");
										const httpStatus = typeof err?.statusCode === "number"
											? err.statusCode
											: (typeof err?.status === "number" ? err.status : undefined);
										showToast("保存失败", msg, { restart: false });
										setAuthDialog((prev) => prev ? {
											...prev,
											saving: false,
											status: "error",
											statusMessage: msg,
											lastResult: {
												ok: false,
												message: msg,
												status: httpStatus,
												server: err?.server || prev.connectorName,
												transport: prev.transport,
												endpoint: prev.url || prev.command || "",
												errorDetails: err?.message || err?.errorDetails || msg,
											},
										} : null);
									}
								},
							}, authDialog.saving ? "保存中…" : authDialog.lastResult?.retrySave ? "重试" : "保存并启用"),
						),
					),
				),
			),

			confirmRemove && h("div", { className: "cpm-dialog", ...backdropDismissProps(() => { if (!busy) setConfirmRemove(false); }) },
				h(ConfirmDialogBox, {
					titleId: "cpm-confirm-remove-manage-title",
					title: `卸载 ${record.displayName || record.name}？`,
					description: "将删除插件副本、技能与子代理注册及 MCP 配置。",
					descriptionStyle: { color: "var(--cpm-muted)", fontSize: "13px", lineHeight: 1.5, marginBottom: "20px" },
					confirmLabel: "卸载",
					confirmBusyLabel: "卸载中…",
					confirmStyle: { background: "#ef4444", borderColor: "#ef4444", color: "#ffffff" },
					busy,
					cancelDisabled: busy,
					onCancel: () => { if (!busy) setConfirmRemove(false); },
					onConfirm: remove,
				}),
			),

			hoveredTool && (() => {
				const hoveredConnData = hoveredTool.connectorName ? connectorToolsData[hoveredTool.connectorName] : null;
				const toolName = typeof hoveredTool.tool === "string" ? hoveredTool.tool : hoveredTool.tool?.name;
				const isCurrentlyDisabled = hoveredConnData?.disabledTools?.includes(toolName) ?? false;
				return h(McpToolPopover, {
					hovered: hoveredTool,
					session: toolHover,
					isDisabled: isCurrentlyDisabled,
				});
			})()
		);
	}
