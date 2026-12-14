	// ────────────────────────── MCP Tool Popover ──────────────────────────
	const MCP_TOOLS_REFRESH_COOLDOWN_MS = 60_000;
	const MCP_TOOLS_BG_CONCURRENCY = 2;
	const MCP_TOOLS_MANUAL_CONCURRENCY = 3;
	const MCP_TOOLS_REFRESH_COOLDOWN = new Map();
	const MCP_TOOLS_LOAD_SEQ = new Map();
	const MCP_TOOLS_ACTIVE_EXPLICIT = new Map();
	const MCP_STDIO_FORCE_REFRESH = new Set();

	function isMcpRefreshDue(key, cooldownMs = MCP_TOOLS_REFRESH_COOLDOWN_MS, now = Date.now()) {
		if (!MCP_TOOLS_REFRESH_COOLDOWN.has(key)) return true;
		return now - MCP_TOOLS_REFRESH_COOLDOWN.get(key) >= cooldownMs;
	}

	function markMcpRefreshCooldown(key, now = Date.now()) {
		MCP_TOOLS_REFRESH_COOLDOWN.set(key, now);
	}

	function clearMcpRefreshCooldown(matcher) {
		if (typeof matcher !== "function") {
			MCP_TOOLS_REFRESH_COOLDOWN.delete(matcher);
			return;
		}
		for (const k of MCP_TOOLS_REFRESH_COOLDOWN.keys()) {
			if (matcher(k)) MCP_TOOLS_REFRESH_COOLDOWN.delete(k);
		}
	}

	function nextMcpToolsSeq(key) {
		const next = (MCP_TOOLS_LOAD_SEQ.get(key) || 0) + 1;
		MCP_TOOLS_LOAD_SEQ.set(key, next);
		return next;
	}

	function isLatestMcpToolsSeq(key, seq) {
		return (MCP_TOOLS_LOAD_SEQ.get(key) || 0) === seq;
	}

	function bumpMcpToolsSeq(matcher) {
		if (typeof matcher !== "function") {
			MCP_TOOLS_LOAD_SEQ.set(matcher, (MCP_TOOLS_LOAD_SEQ.get(matcher) || 0) + 1);
			MCP_TOOLS_ACTIVE_EXPLICIT.delete(matcher);
			MCP_STDIO_FORCE_REFRESH.delete(matcher);
			return;
		}
		for (const k of MCP_TOOLS_LOAD_SEQ.keys()) {
			if (matcher(k)) MCP_TOOLS_LOAD_SEQ.set(k, (MCP_TOOLS_LOAD_SEQ.get(k) || 0) + 1);
		}
		for (const k of MCP_TOOLS_ACTIVE_EXPLICIT.keys()) {
			if (matcher(k)) MCP_TOOLS_ACTIVE_EXPLICIT.delete(k);
		}
		for (const k of MCP_STDIO_FORCE_REFRESH.keys()) {
			if (matcher(k)) MCP_STDIO_FORCE_REFRESH.delete(k);
		}
	}

	function markExplicitMcpLoad(key, seq) {
		MCP_TOOLS_ACTIVE_EXPLICIT.set(key, seq);
	}

	function clearExplicitMcpLoad(key, seq) {
		if (MCP_TOOLS_ACTIVE_EXPLICIT.get(key) === seq) MCP_TOOLS_ACTIVE_EXPLICIT.delete(key);
	}

	function isExplicitMcpLoadActive(key) {
		return MCP_TOOLS_ACTIVE_EXPLICIT.has(key);
	}

	function queueStdioForceRefresh(key) {
		MCP_STDIO_FORCE_REFRESH.add(key);
	}

	function consumeStdioForceRefresh(key) {
		return MCP_STDIO_FORCE_REFRESH.delete(key);
	}

	function syncPluginToggleCooldown(record, nextEnabled) {
		if (!record?.name) return;
		if (!nextEnabled) {
			bumpMcpToolsSeq((k) => k.startsWith(`${record.name}::`));
			return;
		}
		for (const c of (Array.isArray(record.connectors) ? record.connectors : [])) {
			const cName = typeof c === "string" ? c : c?.name;
			if (!cName) continue;
			const isStdio = typeof c === "object"
				? (String(c.type || (c.url ? "http" : "stdio")).toLowerCase() === "stdio")
				: true;
			if (isStdio) {
				clearMcpRefreshCooldown(`${record.name}::${cName}`);
				queueStdioForceRefresh(`${record.name}::${cName}`);
			}
		}
	}

	function mcpToolNamesSignature(tools) {
		return Array.isArray(tools)
			? tools.map((t) => (typeof t === "string" ? t : (t?.name || ""))).join("\0")
			: null;
	}

	function notifyMcpToolsBrandingIfChanged(owner, prevTools, nextTools) {
		if (!owner || owner === "user-mcp" || typeof document === "undefined") return;
		if (mcpToolNamesSignature(prevTools) !== mcpToolNamesSignature(nextTools)) {
			document.dispatchEvent(new Event("uph-mcp-branding-changed"));
		}
	}

	async function runWithConcurrency(items, limit, worker, signal) {
		const list = Array.isArray(items) ? items : [];
		if (!list.length) return [];
		const cap = Math.max(1, Math.min(limit || 1, list.length));
		const results = new Array(list.length);
		let index = 0;
		const runWorker = async () => {
			while (!signal?.aborted) {
				const current = index++;
				if (current >= list.length) break;
				results[current] = await worker(list[current], current);
			}
		};
		await Promise.all(Array.from({ length: cap }, runWorker));
		return results;
	}

	function createMcpRefreshQueue(limit = MCP_TOOLS_BG_CONCURRENCY) {
		const cap = Math.max(1, limit || 1);
		const pending = [];
		const queuedKeys = new Set();
		const runningKeys = new Set();
		let active = 0;
		let disposed = false;

		const pump = () => {
			if (disposed) return;
			while (active < cap && pending.length > 0) {
				const item = pending.shift();
				queuedKeys.delete(item.key);
				if (runningKeys.has(item.key)) continue;
				runningKeys.add(item.key);
				active++;
				Promise.resolve()
					.then(() => (disposed ? undefined : item.task()))
					.catch(() => {})
					.finally(() => {
						runningKeys.delete(item.key);
						active--;
						pump();
					});
			}
		};

		return {
			enqueue(key, task) {
				if (disposed || !key || typeof task !== "function") return false;
				if (queuedKeys.has(key) || runningKeys.has(key)) return false;
				queuedKeys.add(key);
				pending.push({ key, task });
				pump();
				return true;
			},
			clearPending() {
				pending.length = 0;
				queuedKeys.clear();
			},
			dispose() {
				disposed = true;
				pending.length = 0;
				queuedKeys.clear();
			},
		};
	}

	async function runMcpToolsLoad({ owner, connectorName, forceFresh = false, options = {}, setData, stateKey }) {
		const key = `${owner}::${connectorName}`;
		const slotKey = stateKey ?? key;
		const cached = GLOBAL_MCP_TOOLS_CACHE[key];
		const background = options?.background === true;
		const preserveDisplay = options?.preserveDisplay === true;
		const hasCachedList = Array.isArray(cached?.tools);
		const activeExplicit = typeof isExplicitMcpLoadActive === "function" && isExplicitMcpLoadActive(key);
		if (activeExplicit && (background || !forceFresh)) {
			return { ok: false, stale: false, skipped: true, error: null, tools: cached?.tools || [], disabledTools: cached?.disabledTools || [] };
		}
		const reqSeq = typeof nextMcpToolsSeq === "function" ? nextMcpToolsSeq(key) : null;
		const isStaleReq = () => reqSeq !== null && typeof isLatestMcpToolsSeq === "function" && !isLatestMcpToolsSeq(key, reqSeq);
		const isExplicit = !background && forceFresh && reqSeq !== null && typeof markExplicitMcpLoad === "function";
		if (isExplicit) markExplicitMcpLoad(key, reqSeq);
		if (!background || !hasCachedList) {
			setData((prev) => {
				const existing = cached || prev[slotKey];
				const hasAnyTools = Array.isArray(existing?.tools);
				if (background && hasAnyTools) return prev;
				const nextLoading = preserveDisplay ? !hasAnyTools : (forceFresh || !hasCachedList);
				return {
					...prev,
					[slotKey]: { ...existing, loading: nextLoading, error: null, warning: null },
				};
			});
		}
		try {
			const url = owner === "user-mcp"
				? `/mcps/${encodeURIComponent(connectorName)}/tools`
				: `/plugins/${encodeURIComponent(owner)}/connectors/${encodeURIComponent(connectorName)}/tools`;
			const res = await api(url + (forceFresh ? "?fresh=1" : ""), options?.signal ? { signal: options.signal } : undefined);
			if (isStaleReq()) {
				return { ok: false, stale: false, superseded: true, error: null, tools: [], disabledTools: [] };
			}
			const tools = Array.isArray(res.tools) ? res.tools : [];
			const disabledTools = Array.isArray(res.disabledTools) ? res.disabledTools : [];
			const fromCache = res.cached === true;
			if (res.authExpired === true) {
				clearMcpToolsCache(key);
				setData((prev) => ({ ...prev, [slotKey]: { loading: false, authExpired: true, tools: [], disabledTools } }));
				return { ok: false, stale: false, authExpired: true, error: res.message, tools: [], disabledTools };
			}
			if (res.ok && !res.stale) {
				const prevTools = cached?.tools;
				saveMcpToolsCache(key, { tools, disabledTools });
				if ((forceFresh || (!hasCachedList && !fromCache)) && typeof markMcpRefreshCooldown === "function") {
					markMcpRefreshCooldown(key);
				}
				if (typeof notifyMcpToolsBrandingIfChanged === "function") {
					notifyMcpToolsBrandingIfChanged(owner, prevTools, tools);
				}
				setData((prev) => {
					const cur = prev[slotKey];
					if (background && cur && !cur.loading && !cur.error && !cur.warning
						&& JSON.stringify(cur.tools) === JSON.stringify(tools)
						&& JSON.stringify(cur.disabledTools) === JSON.stringify(disabledTools)) {
						return prev;
					}
					return {
						...prev,
						[slotKey]: { loading: false, error: null, warning: null, tools, disabledTools },
					};
				});
				return { ok: true, stale: false, cached: fromCache, error: null, tools, disabledTools };
			}
			const msg = res.message || "获取能力列表失败";
			if (background && typeof markMcpRefreshCooldown === "function") markMcpRefreshCooldown(key);
			if (res.timedOut) {
				// A stale reply contains the host's last verified list and preferences.
				// Keep any local toggle made while the probe was running.
				const latest = GLOBAL_MCP_TOOLS_CACHE[key];
				const useSnapshot = latest === cached && res.stale && Array.isArray(res.tools);
				const fallback = useSnapshot ? { tools, disabledTools } : latest;
				if (useSnapshot) saveMcpToolsCache(key, fallback);
				setData(prev => {
					const list = fallback || (prev[slotKey]?.tools?.length ? prev[slotKey] : { tools, disabledTools });
					return { ...prev, [slotKey]: { loading: false, timedOut: true, tools: list.tools, disabledTools: list.disabledTools,
						...(list.tools.length ? { warning: msg } : { error: msg }) } };
				});
				return { ok: false, stale: !!res.stale, error: msg, tools, disabledTools };
			}
			if (res.ok && res.stale) {
				setData((prev) => {
					const cur = prev[slotKey];
					if (background) {
						if (cur && !cur.loading && !cur.error && !cur.warning && Array.isArray(cur.tools)) return prev;
						return { ...prev, [slotKey]: { loading: false, error: null, warning: null, tools: cur?.tools || tools, disabledTools } };
					}
					return { ...prev, [slotKey]: { loading: false, error: null, warning: msg, tools, disabledTools } };
				});
				return { ok: false, stale: true, error: msg, tools, disabledTools };
			}
			setData((prev) => {
				const cur = prev[slotKey] || cached;
				const hasAnyTools = Array.isArray(cur?.tools);
				if (background) {
					if (hasAnyTools) {
						if (prev[slotKey] && !prev[slotKey].loading && !prev[slotKey].error && !prev[slotKey].warning) return prev;
						return { ...prev, [slotKey]: { loading: false, error: null, warning: null, tools: cur.tools, disabledTools: cur.disabledTools || disabledTools } };
					}
					return { ...prev, [slotKey]: { loading: false, error: msg, warning: null, tools: [], disabledTools } };
				}
				if (preserveDisplay && hasAnyTools) {
					return { ...prev, [slotKey]: { ...cur, loading: false, error: null, warning: msg, disabledTools: Array.isArray(res.disabledTools) ? disabledTools : (cur.disabledTools || []) } };
				}
				return { ...prev, [slotKey]: { loading: false, error: msg, warning: null, tools: prev[slotKey]?.tools || tools, disabledTools } };
			});
			return { ok: false, stale: false, error: msg, tools: cached?.tools || [], disabledTools };
		} catch (e) {
			if (isStaleReq()) {
				return { ok: false, stale: false, superseded: true, error: null, tools: [], disabledTools: [] };
			}
			const msg = e?.message || "获取能力列表失败";
			if (background && typeof markMcpRefreshCooldown === "function") markMcpRefreshCooldown(key);
			setData((prev) => {
				const cur = prev[slotKey] || cached;
				const hasAnyTools = Array.isArray(cur?.tools);
				if (background) {
					if (hasAnyTools) {
						if (prev[slotKey] && !prev[slotKey].loading && !prev[slotKey].error && !prev[slotKey].warning) return prev;
						return { ...prev, [slotKey]: { loading: false, error: null, warning: null, tools: cur.tools, disabledTools: cur.disabledTools || [] } };
					}
					return { ...prev, [slotKey]: { loading: false, error: msg, warning: null } };
				}
				if (preserveDisplay && hasAnyTools) {
					return { ...prev, [slotKey]: { ...cur, loading: false, error: null, warning: msg } };
				}
				return { ...prev, [slotKey]: { ...(prev[slotKey] || cached), loading: false, error: msg } };
			});
			return { ok: false, stale: false, error: msg, tools: cached?.tools || [], disabledTools: cached?.disabledTools || [] };
		} finally {
			if (isExplicit && typeof clearExplicitMcpLoad === "function") clearExplicitMcpLoad(key, reqSeq);
		}
	}

	const GLOBAL_MCP_TOOLS_CACHE = (() => {
		try {
			const raw = localStorage.getItem("cpm_mcp_tools_cache_v1");
			return raw ? JSON.parse(raw) : {};
		} catch {
			return {};
		}
	})();

	function saveMcpToolsCache(key, data) {
		GLOBAL_MCP_TOOLS_CACHE[key] = data;
		try {
			localStorage.setItem("cpm_mcp_tools_cache_v1", JSON.stringify(GLOBAL_MCP_TOOLS_CACHE));
		} catch {}
	}

	function clearMcpToolsCache(matcher) {
		const matchFn = typeof matcher === "function" ? matcher : (k) => k === matcher;
		let changed = false;
		for (const k of Object.keys(GLOBAL_MCP_TOOLS_CACHE)) {
			if (matchFn(k)) {
				delete GLOBAL_MCP_TOOLS_CACHE[k];
				changed = true;
			}
		}
		if (changed) {
			try { localStorage.setItem("cpm_mcp_tools_cache_v1", JSON.stringify(GLOBAL_MCP_TOOLS_CACHE)); } catch {}
		}
		clearMcpRefreshCooldown(matcher);
		bumpMcpToolsSeq(matcher);
	}

		function useAutoMcpTools(servers, loadTools) {
			const attempted = useRef(new Map());
			useEffect(() => {
				const active = new Set();
				for (const server of servers) {
					if (!server.connected || !server.name) continue;
					const key = `${server.owner}::${server.name}`;
					active.add(key);
					if (attempted.current.has(key) && attempted.current.get(key) === server.revision) continue;
					attempted.current.set(key, server.revision);
					void loadTools(server.owner, server.name);
				}
				for (const key of attempted.current.keys()) if (!active.has(key)) attempted.current.delete(key);
			}, [servers, loadTools]);
		}

		function McpDiscoveryStatus({ info, expanded, onExpand, onRetry }) {
			if (!info || info.loading) return h("span", { className: "cpm-mcp-discovery" },
				h("progress", { className: "cpm-spin-ring", "aria-label": "正在解析工具" }),
				h("span", { "aria-hidden": "true" }, "正在解析工具…"));
			const retryNotice = message => h("span", { className: "cpm-mcp-discovery is-error", role: "status", "aria-live": "polite" },
				h("span", { className: "cpm-mcp-discovery-message" }, message),
				h("button", { type: "button", className: "cpm-mcp-retry", onClick: event => { event.stopPropagation(); onRetry(); } }, info.timedOut ? "重试" : "重新解析"));
			if (info.error) return retryNotice(info.timedOut ? info.error : `解析失败：${info.error}`);
			const tools = info.tools || [], disabled = info.disabledTools || [];
			const disabledSet = new Set(disabled);
			const disabledCount = tools.filter(tool => disabledSet.has(typeof tool === "string" ? tool : tool.name)).length;
			const active = (info.toolCount ?? tools.length) - disabledCount;
			const expand = h("button", { type: "button", className: "cpm-mcp-expand", "aria-expanded": !!expanded,
				onClick: event => { event.stopPropagation(); onExpand(); } },
				h("span", null, `${active} ${active === 1 ? "tool" : "tools"}${disabledCount ? ` (${disabledCount} disabled)` : ""}`),
				h("span", { "aria-hidden": "true" }, h(IconArrow, { size: 13 })));
			return info.warning
				? h("span", { className: "cpm-mcp-discovery" }, expand, retryNotice(`刷新失败，显示上次解析结果：${info.warning}`))
				: expand;
		}

		// Shared tool grid for the MCP page and the plugin manage page: the
	// loading/error/empty branches and the hoverable pill grid are identical
	// there, and keeping one copy is what stops the two views drifting apart.
	function McpToolsPanel({ loading, error, tools, disabledTools, loadingText, onRetry, onHoverTool, onHoverEnd, onToggleTool }) {
		const list = tools || [];
		const disabled = disabledTools || [];
		return h("div", { className: "cpm-mcp-tools-panel" },
			loading && h("div", {
				style: { display: "flex", alignItems: "center", gap: 8, padding: "4px 0", color: "var(--cpm-muted)", fontSize: 12 },
			},
				h("span", { className: "cpm-spin-ring", style: { width: 13, height: 13, borderWidth: 1.5 } }),
				loadingText || "正在解析工具列表…",
			),
			!loading && error && h("div", {
				style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, color: "#ef4444", fontSize: 12 },
			},
				h("span", null, `获取能力失败: ${error}`),
				h("button", {
					type: "button",
					className: "cpm-btn-ghost",
					style: { height: 24, padding: "0 8px", fontSize: 11 },
					onClick: onRetry,
				}, "重试"),
			),
			!loading && !error && list.length === 0 && h("div", {
				style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, color: "var(--cpm-muted)", fontSize: 12, padding: "4px 0" },
			},
				h("span", null, "该 MCP 服务暂未暴露可用工具能力 (tools)"),
				h("button", {
					type: "button",
					className: "cpm-btn-ghost",
					style: { height: 24, padding: "0 8px", fontSize: 11 },
					onClick: onRetry,
				}, "重新检测能力"),
			),
			!loading && !error && list.length > 0 && h("div", { className: "cpm-mcp-tools-grid" },
				list.map((t) => {
					const tName = typeof t === "string" ? t : t.name;
					const isDisabled = disabled.includes(tName);
						return h("div", { key: tName, className: "cpm-mcp-tool-pill-wrap",
							onMouseEnter: (e) => onHoverTool(t, e.currentTarget.getBoundingClientRect(), e.currentTarget, { x: e.clientX, y: e.clientY, buttons: e.buttons }),
							onMouseLeave: (e) => onHoverEnd(e.currentTarget),
						},
						h("button", {
							type: "button",
							className: "cpm-mcp-tool-pill" + (isDisabled ? " is-disabled" : ""),
							onFocus: (e) => {
								const anchor = e.currentTarget.parentElement;
								onHoverTool(t, anchor.getBoundingClientRect(), anchor, null, true);
							},
							onBlur: (e) => onHoverEnd(e.currentTarget.parentElement),
							"aria-disabled": !onToggleTool || undefined,
							"aria-pressed": !isDisabled,
							onClick: (e) => { e.stopPropagation(); onToggleTool?.(tName); },
						},
							h("span", { className: "cpm-mcp-tool-dot" }),
							tName,
						),
					);
				}),
			),
		);
	}

	// ────────────────────────── Floating MCP Tool Detail Popover ──────────────────────────
	function McpToolPopover({ hovered, isDisabled: propIsDisabled, session }) {
		if (!hovered || !hovered.tool || !hovered.rect) return null;
		const t = hovered.tool;
		const rect = hovered.rect;
		const tName = typeof t === "string" ? t : (t.name || "");
		const isDisabled = propIsDisabled !== undefined ? propIsDisabled : (hovered.isDisabled === true);
		const title = tName ? tName.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : (t.annotations?.title || "");
		const desc = t.description || "No description provided for this MCP tool.";
		const props = t.inputSchema?.properties ? Object.keys(t.inputSchema.properties) : [];
		const requiredProps = Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [];

		const bodyRef = useRef(null);
		const [bodyMaskClass, setBodyMaskClass] = useState("");

		const updateBodyMask = useCallback(() => {
			const el = bodyRef.current;
			if (!el) return;
			const { scrollTop, scrollHeight, clientHeight } = el;
			const maxScroll = scrollHeight - clientHeight;
			if (maxScroll <= 3) {
				setBodyMaskClass("");
				return;
			}
			const canScrollUp = scrollTop > 3;
			const canScrollDown = scrollTop < maxScroll - 3;
			if (canScrollUp && canScrollDown) {
				setBodyMaskClass(" mask-both");
			} else if (canScrollDown) {
				setBodyMaskClass(" mask-bottom");
			} else if (canScrollUp) {
				setBodyMaskClass(" mask-top");
			} else {
				setBodyMaskClass("");
			}
		}, []);

		useEffect(() => {
			updateBodyMask();
			const timer = setTimeout(updateBodyMask, 40);
			return () => clearTimeout(timer);
		}, [updateBodyMask, desc, props]);

		return h(SmartHoverPopover, {
			key: `${hovered.owner || ''}/${hovered.connectorName}/${tName}`,
			anchor: hovered.anchor, rect, width: 340, session,
			className: "cpm-mcp-tool-popover",
		},
			// Sticky Top Header (outside scrolling area)
			h("div", { className: "cpm-mcp-tool-popover-header" },
				h("div", { className: "cpm-mcp-tool-popover-title" }, title),
				// The pill controls the tool; the hovercard reports its current state.
				h("span", {
					className: "cpm-mcp-tool-popover-badge " + (isDisabled ? "is-disabled" : "is-enabled"),
				}, isDisabled ? "已禁用" : "已启用"),
			),

			// Scrollable Body with Feathering Masks (No Scrollbar, All Params)
			h("div", {
				ref: bodyRef,
				className: "cpm-mcp-tool-popover-body" + bodyMaskClass,
				onScroll: updateBodyMask,
			},
				h(SmartMarkdown, { text: desc, className: "cpm-mcp-tool-popover-desc" }),
				props.length > 0 && h("div", { className: "cpm-mcp-tool-popover-params" },
					props.map((p) => {
						const isReq = requiredProps.includes(p);
						const pType = t.inputSchema?.properties?.[p]?.type || "any";
						return h("span", {
							key: p,
							className: "cpm-mcp-tool-popover-param-tag",
							style: isReq ? { background: "rgba(99, 102, 241, 0.15)", color: "#6366f1", fontWeight: 600 } : {},
						}, `${p}${isReq ? "*" : ""}: ${pType}`);
					}),
				),
			),
		);
	}
