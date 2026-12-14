	// Subscribe for the plugin lifetime so returning from DSH settings has
	// the same synchronous first render as the Hub-owned server list.
	const dshStores = new WeakMap();
	function startDshConnectors(ctx) {
		const store = { rows: [], listeners: new Set(), initialPending: true };
		const controller = new AbortController();
		const publish = (rows, ready, initialPending) => {
			store.initialPending = initialPending;
			store.ready = ready;
			store.rows = rows;
			for (const update of store.listeners) update(rows);
		};
		store.live = connectDsh(ctx, publish, () => api("/dsh-servers", { signal: controller.signal }),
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
		dshStores.set(ctx, store);
		return () => {
			dshStores.delete(ctx);
			store.router?.cancel();
			controller.abort();
			store.live.dispose();
		};
	}

	function useDshConnectors(ctx, showToast) {
		const [rows, setRows] = useState(() => dshStores.get(ctx)?.rows || []);
		const [busy, setBusy] = useState(new Set());
		const [discovering, setDiscovering] = useState(new Set());
		const pending = useRef(new Set());
		const bridge = useRef(null);
		const [confirmation, setConfirmation] = useState(null);
		const cancel = () => setConfirmation(null);
		useDialogEscape(!!confirmation, cancel, true);

		useEffect(() => {
			if (!ctx?.inject) return;
			const stop = dshStores.has(ctx) ? null : startDshConnectors(ctx);
			const store = dshStores.get(ctx);
			bridge.current = store.live;
			store.showToast = showToast;
			if (store.notice) {
				showToast("无法打开 DSH 配置", store.notice, { restart: false });
				store.notice = null;
			}
			store.listeners.add(setRows);
			setRows(store.rows);
			return () => {
				bridge.current = null;
				store.showToast = null;
				store.listeners.delete(setRows);
				stop?.();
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

		async function discover(row, expand, confirmed = false) {
			const live = bridge.current;
			if (!live || pending.current.has(row.key)) return;
			if (row.transport === "stdio" && !confirmed) {
				setConfirmation({ ...row, discover: true, expand });
				return;
			}
			cancel();
			pending.current.add(row.key);
			setDiscovering(prev => new Set(prev).add(row.key));
			try {
				await live.probe(row, confirmed, true);
				if (live === bridge.current) expand?.();
			} catch {
				if (live === bridge.current) showToast("无法获取工具列表", "请刷新后再试", { restart: false });
			} finally {
				pending.current.delete(row.key);
				if (live === bridge.current) setDiscovering(prev => {
					const next = new Set(prev);
					next.delete(row.key);
					return next;
				});
			}
		}
		const dialog = confirmation && h("div", { className: "cpm-dialog", ...backdropDismissProps(cancel) },
			h(ConfirmDialogBox, {
				titleId: "cpm-enable-dsh-server", title: confirmation.discover ? "运行本地 MCP 以读取工具列表？" : "启用本地 MCP 服务器？",
				description: "「" + confirmation.name + "」将以你的用户权限在本机运行 " +
					(confirmation.displayTarget || "本地命令") + "，不经过沙箱。请只启用你信任的服务。",
				confirmLabel: confirmation.discover ? "读取工具" : "确认启用",
				onConfirm: () => confirmation.discover ? discover(confirmation, confirmation.expand, true) : toggle(confirmation, true),
				onCancel: cancel,
			}));
		const toggleTool = async (row, toolName) => {
			const live = bridge.current;
			try {
				await api("/dsh-servers/tools/toggle", { method: "POST", json: {
					id: row.entryId, toolName, enabled: row.toolInfo.disabledTools.includes(toolName),
				} });
			} catch (error) {
				if (live === bridge.current) showToast("操作失败", formatHubError(error), { restart: false });
			} finally {
				if (live === bridge.current) await live?.refresh();
			}
		};
		function openSettings(row) {
			const store = dshStores.get(ctx);
			const message = row.canEdit ? "请用这一行的齿轮编辑，或前往 DSH「插件 → 连接器」。" : "请前往 DSH「插件 → 连接器」查看详情。";
			try {
				if (store?.live.openSettings(row, (id, openList) => {
					const layout = ctx.get?.("layout");
					if (!layout?.selectPanel) return false;
					store.router?.cancel();
					store.router = createDshServerNavigation(layout);
					return store.router.open(id, openList, () => {
						if (store.showToast) store.showToast("无法打开 DSH 配置", message, { restart: false });
						else store.notice = message;
						if (layout.panelInfo.getSnapshot().activePanelId === "plugins") layout.selectPanel("universal-plugin-hub");
					});
				})) return;
			} catch { /* Optional DSH navigation service was withdrawn. */ }
			showToast("无法打开 DSH 配置", message, { restart: false });
		}
		return { rows, busy, toggle, dialog, toggleTool, discover, discovering, openSettings, ready: dshStores.get(ctx)?.ready,
			initialPending: dshStores.get(ctx)?.initialPending,
			refresh: () => bridge.current?.refresh(),
			editor: row => {
				const live = bridge.current;
				const { raw, commit } = live.editor(row);
				return dshEditorInitial(row, raw, commit, () => live.probe(row, true));
			} };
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

	function dshDescription(row) {
		const hint = row.canToggle ? ""
			: row.readOnly === "unknown" ? "包含表达式或不支持的配置，只读"
			: row.readOnly === "overridden" ? "此开关由 DSH 上层配置控制，请检查全局配置或命令行参数"
			: row.readOnly === "inherited" ? "来自其他配置层，当前仅可在 DSH 中管理" : "当前 DSH 未提供此开关能力";
		const auth = ({ oauth: "OAuth", token: "Bearer", headers: "自定义请求头" })[row.authKind];
		return [row.displayTarget, auth, hint].filter(Boolean).join(" · ");
	}

	// Convert DSH's credential references to blank, retained editor fields.
	// Only the DSH service resolves them. Never send them to the Hub probe.
	function dshEditorInitial(row, raw, commit, probe) {
		const headers = { ...raw.headers };
		const authorization = Object.keys(headers).find(key => key.toLowerCase() === "authorization");
		const bearer = /^Bearer\s+(\S+)$/i.exec(headers[authorization] || "");
		const reference = value => /^\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)?.[1];
		const tokenRef = bearer && reference(bearer[1]);
		if (bearer) delete headers[authorization];
		const fields = (kind, values) => Object.entries(values || {}).map(([key, value], i) => {
			const ref = reference(value);
			const field = makeKvRow(kind, kind + i, key, ref ? "" : value);
			return ref ? { ...field, ref, isSecret: true, secretToggleable: true } : field;
		});
		const draftRows = (items, destinationChanged) => items.filter(item => item.key || item.value || item.ref).map(item => {
			if (item.ref && destinationChanged && !item.value) throw new Error("目标已变更，请重新填写凭据或移除对应字段");
			return { key: item.key, value: item.value, secret: !!item.ref || (!!item.value && item.secretToggleable),
				...(item.ref && !destinationChanged ? { ref: item.ref } : {}) };
		});
		const local = raw.transport === "stdio";
		const initial = {
			name: row.name, transport: local ? "stdio" : "http", command: raw.command, cwd: raw.cwd,
			args: raw.args || [], url: raw.url, hasBearer: !!bearer,
			oauth: raw.oauth ? (raw.oauth.clientId ? "custom" : "auto_register") : "none",
			oauthClientId: raw.oauth?.clientId, oauthScope: raw.oauth?.scope,
			headersList: fields("header", headers), envList: fields("env", raw.env),
		};
		return { ...initial, dsh: {
			probe: row.enabled ? probe : null,
			remove: row.canRemove ? () => commit() : null,
			save: async (form, data) => {
				const stdio = data.transport === "stdio";
				const changed = data.url?.trim() !== raw.url?.trim();
				// For launchers like node and npx the arguments and cwd select the
				// actual program. Compare what the DSH form will persist.
				const localChanged = stdio && (!local || data.command !== raw.command
					|| (data.cwd || "") !== (raw.cwd || "")
					|| JSON.stringify(data.args.map(arg => arg.trim()).filter(Boolean)) !== JSON.stringify(raw.args || []));
				const auth = stdio ? "none" : form.bearer ? "token" : form.oauth !== "none" ? "oauth" : "none";
				const token = form.bearerToken.trim().replace(/^Bearer\s+/i, "");
				if (auth === "token" && changed && !token) throw new Error("URL 已更改，请重新输入令牌");
				await commit({
					name: row.name, transport: stdio ? "stdio" : "streamable-http",
					url: data.url || "", command: data.command || "", args: data.args, cwd: data.cwd || "",
					headers: stdio ? [] : draftRows(form.headersList, changed),
					env: stdio ? draftRows(form.envList, localChanged) : [],
					auth, token: auth === "token" ? token || (tokenRef ? "" : bearer?.[1] || "") : "",
					...(auth === "token" && tokenRef ? { tokenRef } : {}),
					clientId: form.oauth === "custom" ? form.oauthClientId : "", scope: form.oauthScope,
				});
			},
		} };
	}
