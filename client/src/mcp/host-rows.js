	function useDshConnectors(ctx, showToast) {
		const [{ rows, canImport }, setSnapshot] = useState({ rows: [], canImport: false });
		const [busy, setBusy] = useState(new Set());
		const pending = useRef(new Set());
		const bridge = useRef(null);
		const [confirmation, setConfirmation] = useState(null);
		const cancel = () => setConfirmation(null);
		useDialogEscape(!!confirmation, cancel, true);

		useEffect(() => {
			if (!ctx?.inject) return;
			const controller = new AbortController();
			const live = connectDsh(ctx, (rows, canImport) => setSnapshot({ rows, canImport }), () => api("/dsh-servers", { signal: controller.signal }),
				async (id, enabled, revision) => {
					try {
						const value = await api("/dsh-servers/toggle", {
							method: "POST", body: JSON.stringify({ id, enabled, revision }), signal: controller.signal,
						});
						return { ok: true, value };
					} catch (error) {
						const code = error?.status === 409 ? "connectors/conflict"
							: error?.status === 422 && error.message === "此开关由 DSH 上层配置控制" ? "fallback/overridden"
							: error?.status === 422 && error.message === "不支持从 Hub 切换此配置" ? "fallback/unavailable"
							: !error?.status || error.status >= 500 ? "fallback/unconfirmed" : "refused";
						return { ok: false, error: { code } };
					}
				});
			bridge.current = live;
			return () => {
				bridge.current = null;
				controller.abort();
				live.dispose();
			};
		}, [ctx]);

		async function toggle(row, confirmed = false) {
			const live = bridge.current;
			if (!live || !row.canToggle || pending.current.has(row.key)) return;
			if (!row.enabled && row.transport === "stdio" && !confirmed) {
				setConfirmation(row);
				return;
			}
			cancel();
			pending.current.add(row.key);
			setBusy(new Set(pending.current));
			try {
				const application = await live.toggle(row, !row.enabled);
				if (live === bridge.current && application === "restart-required") {
					showToast("已保存", "重启 DSH 后生效", { restart: true });
				}
			} catch (error) {
				if (live === bridge.current) showToast(error?.dshSwitch === "unconfirmed" ? "正在核对" : "操作失败",
					dshSwitchError(error?.dshSwitch).message, { restart: false });
			} finally {
				pending.current.delete(row.key);
				if (live === bridge.current) setBusy(new Set(pending.current));
			}
		}

		const dialog = confirmation && h("div", { className: "cpm-dialog", ...backdropDismissProps(cancel) },
			h(ConfirmDialogBox, {
				titleId: "cpm-enable-dsh-server", title: "启用本地 MCP 服务器？",
				description: "「" + confirmation.name + "」将以你的用户权限在本机运行 " +
					(confirmation.displayTarget || "本地命令") + "，不经过沙箱。请只启用你信任的服务。",
				confirmLabel: "确认启用", onConfirm: () => toggle(confirmation, true), onCancel: cancel,
			}));
		const getImportService = useCallback(() => bridge.current?.getImportService?.(), []);
		return { rows, busy, toggle, dialog, getImportService, canImport,
			openSettings: row => bridge.current?.openSettings(row) };
	}

	function dshStatus(row) {
		if (!row.enabled) return "已停用";
		if (row.connectionState === "failed") return "连接异常";
		if (row.authState === "disconnected") return ({
			expired: "授权已过期，请重新登录", rejected: "授权被拒绝，请重新登录",
			scope: "权限不足，请重新授权", binding: "配置已变更，请重新登录", failed: "授权失败，请重新登录",
		})[row.authReason] || "需要登录";
		if (row.authState === "connected" && row.connectionState === "connected" && row.toolCount != null) return row.toolCount + " 个工具";
		if (row.authState) return ({ connected: "已连接", connecting: "登录中", checking: "检查中", unavailable: "账号不可用" })[row.authState] || "已启用";
		if (row.connectionState === "connected" && row.toolCount != null) return row.toolCount + " 个工具";
		return ({ disabled: "已停用", connecting: "连接中", connected: "已连接", reconnecting: "重新连接中",
			"waiting-credentials": "等待凭据", closed: "已断开" })[row.connectionState] || "已启用";
	}

	function renderDshRow(row, index, badge, controls, isDark) {
		const busy = controls.busy.has(row.key);
		const label = row.packageName ? "官方连接器" : "DSH 自定义 MCP";
		const hint = row.canToggle ? (row.legacy ? "在 DSH 设置中管理" : "在 DSH 的「插件 → 连接器」中管理")
			: row.readOnly === "unknown" ? "包含表达式或不支持的配置，只读"
			: row.readOnly === "overridden" ? "此开关由 DSH 上层配置控制，请检查全局配置或命令行参数"
			: row.readOnly === "inherited" ? "来自其他配置层，当前仅可在 DSH 中管理" : "当前 DSH 未提供此开关能力";
		const auth = ({ oauth: "OAuth", token: "Bearer", headers: "自定义请求头" })[row.authKind];
		const description = [row.displayTarget, auth, hint].filter(Boolean).join(" · ");
		return h("div", {
			key: row.key, "data-connector-source": row.source, title: description,
			style: { display: "flex", alignItems: "center", gap: 10, padding: "12px 18px", borderTop: index ? "1px solid var(--cpm-border)" : "none" },
		},
			row.packageName && h("span", { className: "cpm-connector-owner-icon" },
				h(PluginIcon, { plugin: { name: row.packageName.slice("@deepseek-ai/dsh-".length), displayName: row.name }, eager: true, isDark })),
			h("div", { style: { display: "flex", flex: 1, minWidth: 0, gap: 8, alignItems: "baseline", flexWrap: "wrap" } },
				h("span", { style: { fontSize: 14, fontWeight: 600, color: "var(--cpm-text)", overflowWrap: "anywhere" } }, row.name),
				badge && h("span", { className: "cpm-badge" }, badge),
				row.transport && h("span", { className: "cpm-transport" }, row.transport),
				h("span", { style: { color: "var(--cpm-muted)", fontSize: 12 } }, dshStatus(row))),
			row.canOpenSettings && h("button", {
				type: "button", className: "cpm-icon-btn", title: "在 DSH 中管理连接器",
				"aria-label": "在 DSH 中管理 " + row.name,
				style: { width: 30, height: 30, borderRadius: 10 },
				onClick: () => controls.openSettings(row),
			}, h(IconSettings, { size: 15 })),
			h("button", { type: "button", className: "cpm-toggle" + (row.enabled ? " on" : ""),
				role: "switch", "aria-checked": row.enabled, "aria-busy": busy, "aria-label": label + " " + row.name,
				"aria-description": description,
				disabled: !row.canToggle || busy, onClick: () => controls.toggle(row) }));
	}
