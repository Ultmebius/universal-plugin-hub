	function calculateFourLineLimit(items, containerWidth = 620) {
		if (!items || !Array.isArray(items) || items.length === 0) return 0;
		const W = Math.max(300, (containerWidth && containerWidth > 100) ? containerWidth : 620);
		let line = 1;
		let currentLineWidth = 0;

		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			if (!item) continue;
			const text = typeof item === "string" ? item : (item.command || item.name || item.file || "");
			const safeText = String(text || "");
			const pillW = Math.max(42, Math.round(safeText.length * 6.2 + 26));

			if (currentLineWidth === 0) {
				currentLineWidth = pillW;
			} else if (currentLineWidth + 6 + pillW <= W) {
				currentLineWidth += 6 + pillW;
			} else {
				line++;
				if (line > 4) {
					// 4 lines reached. Check if we have >= 80px space on line 4 for "+N more"
					const spaceLeftOnLine4 = W - currentLineWidth;
					if (spaceLeftOnLine4 >= 80) {
						return Math.max(1, i);
					} else {
						return Math.max(1, i - 1);
					}
				}
				currentLineWidth = pillW;
			}
		}
		return items.length;
	}

	function ExpandableSection({ title, count, subtitle, items, renderPill, moreLabel = "more", collapseLabel = "收起" }) {
		const [expanded, setExpanded] = useState(false);
		const sectionRef = useRef(null);
		const pillsRef = useRef(null);
		const [containerWidth, setContainerWidth] = useState(620);

		useEffect(() => {
			if (sectionRef.current && sectionRef.current.clientWidth) {
				setContainerWidth(sectionRef.current.clientWidth);
			} else if (pillsRef.current && pillsRef.current.clientWidth) {
				setContainerWidth(pillsRef.current.clientWidth);
			}
			const handleResize = () => {
				if (sectionRef.current && sectionRef.current.clientWidth) {
					setContainerWidth(sectionRef.current.clientWidth);
				} else if (pillsRef.current && pillsRef.current.clientWidth) {
					setContainerWidth(pillsRef.current.clientWidth);
				}
			};
			window.addEventListener("resize", handleResize);
			return () => window.removeEventListener("resize", handleResize);
		}, []);

		const safeItems = Array.isArray(items) ? items : [];
		const total = safeItems.length;

		const limit = useMemo(() => calculateFourLineLimit(safeItems, containerWidth), [safeItems, containerWidth]);
		const isLong = limit < total;
		const displayItems = (expanded || !isLong) ? safeItems : safeItems.slice(0, limit);
		const remaining = total - displayItems.length;

		const handleHeaderCollapse = () => {
			setExpanded(false);
		};

		const handlePillCollapse = () => {
			setExpanded(false);
			if (sectionRef.current) {
				const rect = sectionRef.current.getBoundingClientRect();
				if (rect.top < 0) {
					sectionRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
				}
			}
		};

		if (total === 0) return null;

		return h("div", { ref: sectionRef, className: "cpm-section" },
			h("div", { className: "cpm-section-title" },
				title,
				renderCountBadge(count !== undefined ? count : total),
				isLong && expanded && h("button", {
					type: "button",
					className: "cpm-section-collapse-btn",
					onClick: handleHeaderCollapse,
				},
					"收起全部",
					h(IconChevronUp, { size: 12, style: { marginLeft: 4 } }),
				),
			),
			subtitle && h("div", { className: "cpm-section-sub" }, subtitle),
			h("div", { ref: pillsRef, className: "cpm-pills" },
				displayItems.map((item, idx) => renderPill(item, idx)),
				isLong && !expanded && remaining > 0 && h("button", {
					type: "button",
					className: "cpm-pill cpm-pill-more",
					onClick: () => setExpanded(true),
				},
					`+${remaining} ${moreLabel}`,
					h(IconChevronDown, { size: 11, style: { marginLeft: 4 } }),
				),
				isLong && expanded && h("button", {
					type: "button",
					className: "cpm-pill cpm-pill-collapse",
					onClick: handlePillCollapse,
				},
					collapseLabel,
					h(IconChevronUp, { size: 11, style: { marginLeft: 4 } }),
				),
			),
		);
	}

	// ────────────────────────────── Detail View ──────────────────────────────
	function DetailView({ plugin, pluginRecord, iconPlugin, artwork, isDark, installing = false, canDeleteLocal = false, localSourceName = "Local Plugins", onBack, onInstall, onRemove, onDeleteLocal, onManage, onTogglePlugin, showToast, containerRef, scrollState }) {
		const [busy, setBusy] = useState(false);
		const [confirmRemove, setConfirmRemove] = useState(false);
		const [confirmDeleteLocal, setConfirmDeleteLocal] = useState(false);
		const [toggling, setToggling] = useState(false);
		const [optimisticEnabled, setOptimisticEnabled] = useState(null);
			const { detailRef, maskClass: detailMaskClass, updateMask: updateDetailMask } = useDetailScrollMask(plugin?.name, containerRef, plugin, scrollState);
		useEffect(() => { setOptimisticEnabled(null); setConfirmRemove(false); setConfirmDeleteLocal(false); }, [plugin?.name]);
		useDialogEscape(confirmRemove || confirmDeleteLocal, () => {
			if (!busy) {
				setConfirmRemove(false);
				setConfirmDeleteLocal(false);
			}
		});

		if (!plugin) return null;
		const dark = typeof isDark === "boolean" ? isDark : (typeof isDarkMode === "function" ? isDarkMode() : false);

		const installed = !!plugin.installed;
		const serverEnabled = (pluginRecord?.enabled !== false && plugin?.enabled !== false);
		const isEnabled = optimisticEnabled !== null ? optimisticEnabled : serverEnabled;
		const author = plugin.detail?.author || plugin.author;
		const scope = plugin.skillVariant && (plugin.detail?.shortDescription ||
			(installed && pluginRecord?.sourceId === plugin.sourceId && pluginRecord?.skillVariant && pluginRecord.shortDescription) ||
			plugin.shortDescription);
		const skills = plugin.skillVariant && !installed
			? (plugin.detail?.skills || [])
			: (plugin.detail && Array.isArray(plugin.detail.skills) && plugin.detail.skills.length > 0)
			? plugin.detail.skills
			: (Array.isArray(plugin.skills) && plugin.skills.length > 0
				? plugin.skills
				: (pluginRecord && Array.isArray(pluginRecord.skills) ? pluginRecord.skills : []));
		const agents = (plugin.detail && Array.isArray(plugin.detail.agents) && plugin.detail.agents.length > 0)
			? plugin.detail.agents
			: (Array.isArray(plugin.agents) && plugin.agents.length > 0
				? plugin.agents
				: (pluginRecord && Array.isArray(pluginRecord.agents) ? pluginRecord.agents : []));
		const prompts = (plugin.detail && Array.isArray(plugin.detail.prompts) && plugin.detail.prompts.length > 0)
			? plugin.detail.prompts
			: (Array.isArray(plugin.prompts) && plugin.prompts.length > 0
				? plugin.prompts
				: (pluginRecord && Array.isArray(pluginRecord.prompts) ? pluginRecord.prompts : []));
		const connectors = (plugin.detail && Array.isArray(plugin.detail.connectors) && plugin.detail.connectors.length > 0)
			? plugin.detail.connectors
			: (Array.isArray(plugin.connectors) && plugin.connectors.length > 0
				? plugin.connectors
				: (pluginRecord && Array.isArray(pluginRecord.connectors) ? pluginRecord.connectors : []));
		const hooks = (plugin.detail && Array.isArray(plugin.detail.hooks) && plugin.detail.hooks.length > 0)
			? plugin.detail.hooks
			: (Array.isArray(plugin.hooks) && plugin.hooks.length > 0
				? plugin.hooks
				: (pluginRecord && Array.isArray(pluginRecord.hooks) ? pluginRecord.hooks : []));
		const lspServers = (plugin.detail && Array.isArray(plugin.detail.lspServers) && plugin.detail.lspServers.length > 0)
			? plugin.detail.lspServers
			: (Array.isArray(plugin.lspServers) && plugin.lspServers.length > 0
				? plugin.lspServers
				: (pluginRecord && Array.isArray(pluginRecord.lspServers) ? pluginRecord.lspServers : []));

		const handleToggle = async () => {
			if (toggling || busy) return;
			const nextState = !serverEnabled;
			setOptimisticEnabled(nextState);
			setToggling(true);
			try {
				let result = null;
				if (onTogglePlugin) {
					result = await onTogglePlugin(nextState);
				}
				if (result?.ok === false) {
					setOptimisticEnabled(null);
					if (showToast) {
						showToast("操作失败", result.error || "插件状态已变更，请刷新后重试", { restart: false });
					}
					return;
				}
				if (showToast) {
					if (typeof showApplicationToast === "function") {
						void showApplicationToast(showToast, result, nextState ? "插件已启用" : "插件已禁用", `${plugin.displayName || plugin.name} 已${nextState ? "开启" : "暂停"}。`);
					} else {
						showToast(nextState ? "插件已启用" : "插件已禁用", `${plugin.displayName || plugin.name} 已${nextState ? "开启" : "暂停"}。`, { restart: false });
					}
				}
			} catch (e) {
				setOptimisticEnabled(null);
				if (showToast) showToast("操作失败", e.message, { restart: false });
			} finally {
				setOptimisticEnabled(null);
				setToggling(false);
			}
		};

		return h(React.Fragment, null,
			h("div", {
				ref: detailRef,
				className: "cpm-detail" + detailMaskClass,
				onScroll: updateDetailMask,
			},
				h("button", { className: "cpm-back", onClick: onBack }, h(IconChevronLeft), "Back"),
				h("div", { className: "cpm-title-row" },
					h("div", { className: "cpm-title-group" },
						h(PluginIcon, {
							artwork,
							catalog: !!iconPlugin,
							plugin: iconPlugin || (pluginRecord ? {
								...pluginRecord,
								...plugin,
								icons: (plugin?.icons && (plugin.icons.light?.length || plugin.icons.dark?.length)) ? plugin.icons : pluginRecord.icons,
								author: plugin?.author || plugin?.detail?.author || pluginRecord.author,
								homepage: plugin?.homepage || plugin?.detail?.homepage || pluginRecord.homepage,
								description: plugin?.description || plugin?.detail?.description || pluginRecord.description,
								displayName: plugin?.displayName || plugin?.detail?.displayName || pluginRecord.displayName,
								source: plugin?.source || pluginRecord.source,
							} : plugin),
							isDark: dark,
							eager: true,
						}),
						h("div", { className: "cpm-title" }, plugin.displayName || pluginRecord?.displayName || plugin.name),
					),
					plugin.homepage && h("button", {
						className: "cpm-icon-btn",
						style: { width: 32, height: 32, padding: 0 },
						onClick: () => {
							if (navigator.clipboard) navigator.clipboard.writeText(plugin.homepage);
						},
					}, h(IconLink)),
					!installed && [
						canDeleteLocal && onDeleteLocal && h("button", {
							key: "d",
							type: "button",
							className: "cpm-btn cpm-btn-danger",
							disabled: busy || installing,
							onClick: () => setConfirmDeleteLocal(true),
						}, "Delete"),
						h("button", {
							key: "i",
							className: "cpm-btn cpm-btn-primary",
							disabled: busy || installing,
							onClick: async () => { if (busy || installing) return; setBusy(true); try { await onInstall(); } finally { setBusy(false); } },
						}, (busy || installing) ? "安装中…" : "Install"),
					],
					installed && [
						h("button", {
							key: "r",
							className: "cpm-btn cpm-btn-danger",
							disabled: busy || toggling,
							onClick: () => setConfirmRemove(true),
						}, "Remove"),
						h("button", {
							key: "m",
							className: "cpm-btn cpm-btn-primary",
							disabled: busy || toggling,
							onClick: onManage,
						}, "Manage"),
						h("button", {
							key: "t",
							className: "cpm-toggle" + (isEnabled ? " on" : ""),
							onClick: handleToggle,
							disabled: busy || toggling,
							style: {
								alignSelf: "center",
								marginLeft: 2,
								cursor: "pointer",
							},
						}),
					],
				),
				(author || scope) && h("div", { className: "cpm-by" }, [author && `by ${author}`, scope].filter(Boolean).join(" · ")),
				plugin.homepage && h("button", {
					className: "cpm-link",
					onClick: () => window.open(plugin.homepage, "_blank"),
				}, (() => {
					try {
						return `View on ${new URL(plugin.homepage).hostname} ↗`;
					} catch {
						return "View homepage ↗";
					}
				})()),
				h("div", { className: "cpm-desc" }, h(SmartMarkdown, { text: (plugin.detail && plugin.detail.description) || plugin.description || "" })),

				// Skills section
				h(ExpandableSection, {
					title: "Skills",
					count: skills.length,
					subtitle: "Specialized capabilities and slash commands that extend agent workflows.",
					items: skills,
					renderPill: (s) => {
						const name = typeof s === "string" ? s : (s.command || s.name || "");
						return h("span", { key: name, className: "cpm-pill" }, name);
					},
				}),

				// Agents section
				h(ExpandableSection, {
					title: "Agents",
					count: agents.length,
					subtitle: "Specialized AI assistants that can be invoked to handle specific types of tasks.",
					items: agents,
					renderPill: (a) => {
						const name = typeof a === "string" ? a : (a.name || a.file || "");
						return h("span", { key: name, className: "cpm-pill" }, name);
					},
				}),

				// Connectors section
				h(ExpandableSection, {
					title: "Connectors",
					count: connectors.length,
					subtitle: "External services and tools connected via the Model Context Protocol (MCP).",
					items: connectors,
					renderPill: (c) => {
						const name = typeof c === "string" ? c : (c.name || "");
						return h("span", { key: name, className: "cpm-pill" }, name);
					},
				}),

				// LSP Servers section
				h(ExpandableSection, {
					title: "LSP Servers",
					count: lspServers.length,
					subtitle: "Language servers providing code intelligence (go-to-definition, references, hover).",
					items: lspServers,
					renderPill: (ls) => {
						const name = typeof ls === "string" ? ls : (ls.name || "");
						return h("span", { key: name, className: "cpm-pill" }, name);
					},
				}),

				// Hooks section
				h(ExpandableSection, {
					title: "Hooks",
					count: hooks.length,
					subtitle: "Run shell commands automatically before or after specific events like tool calls or notifications.",
					items: hooks,
					renderPill: (hk, idx) => {
						const name = typeof hk === "string" ? hk : (hk.name || String(hk));
						return h("span", { key: `${name}-${idx}`, className: "cpm-pill" }, name);
					},
				}),

				// Prompts section
				h(ExpandableSection, {
					title: "Prompts",
					count: prompts.length,
					subtitle: "Reusable prompt templates and workflows for structured agent conversations.",
					items: prompts,
					renderPill: (p) => {
						const name = typeof p === "string" ? p : (p.name || p.file || "");
						return h("span", { key: name, className: "cpm-pill" }, name);
					},
				}),
			),

			confirmRemove && h("div", { className: "cpm-dialog", ...backdropDismissProps(() => { if (!busy) setConfirmRemove(false); }) },
				h(ConfirmDialogBox, {
					titleId: "cpm-confirm-remove-detail-title",
					title: `卸载 ${plugin.displayName || plugin.name}？`,
					description: "将删除插件副本、技能与子代理注册及 MCP 配置。",
					descriptionStyle: { color: "var(--cpm-muted)", fontSize: "13px", lineHeight: 1.5, marginBottom: "20px" },
					confirmLabel: "卸载",
					confirmBusyLabel: "卸载中…",
					confirmStyle: { background: "#ef4444", borderColor: "#ef4444", color: "#ffffff" },
					busy,
					cancelDisabled: busy,
					onCancel: () => { if (!busy) setConfirmRemove(false); },
					onConfirm: async () => {
						if (busy) return;
						setBusy(true);
						try {
							await onRemove();
						} finally {
							setBusy(false);
							setConfirmRemove(false);
						}
					},
				}),
			),

			confirmDeleteLocal && h("div", { className: "cpm-dialog", ...backdropDismissProps(() => { if (!busy) setConfirmDeleteLocal(false); }) },
				h(ConfirmDialogBox, {
					titleId: "cpm-confirm-delete-local-title",
					title: `永久删除 ${plugin.displayName || plugin.name}？`,
					description: `将从「${localSourceName}」列表中永久删除该本地插件的源文件，之后如需使用需要重新上传。`,
					descriptionStyle: { color: "var(--cpm-muted)", fontSize: "13px", lineHeight: 1.5, marginBottom: "20px" },
					confirmLabel: "删除",
					confirmBusyLabel: "删除中…",
					confirmStyle: { background: "#ef4444", borderColor: "#ef4444", color: "#ffffff" },
					busy,
					cancelDisabled: busy,
					onCancel: () => { if (!busy) setConfirmDeleteLocal(false); },
					onConfirm: async () => {
						if (busy) return;
						setBusy(true);
						try {
							await onDeleteLocal();
						} finally {
							setBusy(false);
							setConfirmDeleteLocal(false);
						}
					},
				}),
			)
		);
	}
