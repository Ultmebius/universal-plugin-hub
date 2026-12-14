	// ────────────────────────────── Add MCP Dialog ──────────────────────────────
	function AddMcpDialog({ onCancel, onSaved, onAuthExpired, showToast, initial, owner }) {
		const localConfirmation = useLocalMcpConfirmation();
		const native = initial?.dsh;
		const savedBearer = (!initial?.oauth || initial.oauth === "none") && mcpBearerHeader(initial?.headers);
		const hasBearer = !!(savedBearer || initial?.hasBearer);
		const [form, setForm] = useState(() => initial ? {
			name: initial.name || "",
			transport: isRemoteTransport(initial.transport) ? "http" : "stdio",
			url: initial.url || "",
			oauth: initial.oauth || "none",
			oauthClientId: initial.oauthClientId || "",
			oauthClientSecret: "",
			oauthHasClientSecret: initial.oauthHasClientSecret === true,
			oauthCallbackPort: initial.oauthCallbackPort || "",
			oauthScope: initial.oauthScope || "",
			command: initial.command || "",
			cwd: initial.cwd,
			bearer: hasBearer, bearerToken: "", savedBearerUrl: hasBearer ? initial.url?.trim() : "",
			...(owner && pluginAuthDefaults(initial.authHint)),
			savedBearerHeader: savedBearer || "",
			native: !!native,
			savedBearerName: !native && !owner && hasBearer ? initial.name : undefined,
			args: Array.isArray(initial.args) ? JSON.stringify(initial.args) : (initial.args || ""),
			headersList: initial.headersList ?? Object.entries(initial.headers || {})
				.filter(([k]) => !hasBearer || k.toLowerCase() !== "authorization")
				.filter(([, v]) => !hasUnresolvedVarPlaceholder(String(v ?? "")))
				.map(([k, v], i) => makeKvRow("header", `hi_${i}`, k, String(v))),
			envList: initial.envList ?? Object.entries(initial.env || {})
				.filter(([, v]) => !hasUnresolvedVarPlaceholder(String(v ?? "")))
				.map(([k, v], i) => makeKvRow("env", `ei_${i}`, k, String(v))),
		} : { name: "", transport: "http", cwd: "", bearer: false, bearerToken: "", savedBearerUrl: "", url: "", oauth: "none", oauthClientId: "", oauthClientSecret: "", oauthHasClientSecret: false, oauthCallbackPort: "", oauthScope: "", command: "", args: "", headersList: [], envList: [] });
		const [oauthBaseline, setOauthBaseline] = useState(() => initial ? {
			name: initial.name || "",
			url: initial.url || "",
			oauth: initial.oauth || "none",
			oauthClientId: initial.oauthClientId || "",
			oauthCallbackPort: initial.oauthCallbackPort ?? "",
			oauthScope: initial.oauthScope || "",
			oauthAuthenticated: initial.oauthAuthenticated === true && !initial.authExpired,
			authExpired: initial.authExpired === true,
		} : null);
		const [connState, setConnState] = useState({ status: "untested", statusMessage: "", lastResult: null });
		const currentForm = useRef(form);
		currentForm.current = form;
		const authExpired = oauthBaseline?.authExpired === true;
		const isLogin = !native && needsOAuthLogin(form, oauthBaseline, form.name);
		const markAuthExpired = () => {
			setOauthBaseline((prev) => ({ ...prev, oauthAuthenticated: false, authExpired: true }));
			setConnState({ status: "untested", statusMessage: "", lastResult: null });
			void onAuthExpired?.();
		};
		const [testing, setTesting] = useState(false);
		const [saving, setSaving] = useState(false);
		const [confirmDelete, setConfirmDelete] = useState(false);
		const [deleting, setDeleting] = useState(false);
		// The confirmation renders inside this dialog, so it must handle Escape
		// first: the outer handler would otherwise close the whole editor and
		// discard the form behind it.
		useDialogEscape(confirmDelete, () => setConfirmDelete(false), true);
		const upd = (patch) => {
			setForm((prev) => ({ ...prev, ...patch }));
			setConnState((prev) => prev.status === "untested" ? prev : { status: "untested", statusMessage: "", lastResult: null });
		};
		const argsJsonError = (s) => {
			const t = String(s || "").trim();
			if (!t) return null;
			try {
				const v = JSON.parse(t);
				return Array.isArray(v) && v.every(item => typeof item === "string") ? null : "Arguments 必须是字符串数组";
			} catch {
				return "JSON 格式无效";
			}
		};
		const argsError = form.transport === "stdio" ? argsJsonError(form.args) : null;
		const authError = mcpBearerProblem(form);

		const buildPayload = () => {
			const headers = {};
			const bearer = mcpBearerPayload(form, !!owner);
			if (bearer.authorization) headers.Authorization = bearer.authorization;
			for (const hItem of form.transport === "http" ? form.headersList : []) {
				const v = (hItem.value || "").trim();
				if (!v) continue;
				const k = (hItem.key || "").trim() || "Authorization";
				headers[k] = v;
			}
			let args = [];
			if (form.transport === "stdio" && form.args.trim()) {
				try {
					const parsed = JSON.parse(form.args);
					args = Array.isArray(parsed) ? parsed : [String(parsed)];
				} catch {
					args = [];
				}
			}
			const env = {};
			if (form.transport === "stdio") {
				for (const eItem of form.envList) {
					if (eItem.key.trim()) env[eItem.key.trim()] = eItem.value;
				}
			}
			return {
				name: form.name.trim(),
				transport: form.transport,
				enable: true,
				url: form.transport === "http" ? form.url : null,
				command: form.transport === "stdio" ? (form.command.trim() || null) : null,
				headers,
				...(bearer.keepBearer ? { keepBearer: true } : {}),
				cwd: form.transport === "stdio" ? form.cwd?.trim() : null,
				oauth: form.transport === "http" ? form.oauth : "none",
				oauthClientId: form.oauthClientId,
				oauthClientSecret: form.transport === "http" && form.oauth === "custom" ? form.oauthClientSecret : "",
				oauthCallbackPort: form.oauthCallbackPort,
				oauthScope: form.oauthScope,
				args,
				env,
				// Only a real rename sends this; `/mcps/update` otherwise works off
				// `name` alone, and the save still has to find the old record.
				...(owner || !initial || form.name.trim() === initial.name ? {} : { previousName: initial.name }),
			};
		};

		const cleanMcpError = (err) => cleanMcpErrorText(err);
		const verifyPath = owner ? `/plugins/${encodeURIComponent(owner)}/connectors/${encodeURIComponent(form.name.trim())}/verify` : "/mcps/verify";
		const toProbeErrorState = (err) => {
			const msg = cleanMcpError(err?.message || err);
			const httpStatus = typeof err?.statusCode === "number"
				? err.statusCode
				: (typeof err?.status === "number" ? err.status : undefined);
			return {
				status: "error",
				statusMessage: msg,
				lastResult: {
					ok: false,
					stage: err?.stage, timedOut: err?.timedOut,
					message: msg,
					status: httpStatus,
					server: err?.server || form.name.trim(),
					transport: form.transport,
					endpoint: form.url || form.command || "",
					errorDetails: err?.message || err?.errorDetails || msg,
				},
			};
		};
		const connProbe = useConnectionProbe({
			form,
			verifyPath,
			onSuccess: (res) => {
				setConnState({ status: "success", statusMessage: res.message || "Connected", lastResult: res });
				if (form.transport === "http" && form.oauth !== "none") {
					setOauthBaseline({
						name: form.name.trim(),
						url: form.url.trim(),
						oauth: form.oauth,
						oauthClientId: form.oauthClientId,
						oauthCallbackPort: form.oauthCallbackPort,
						oauthScope: form.oauthScope,
						oauthAuthenticated: true,
					});
				}
			},
			onError: (err) => {
				const hint = discoveredAuth(form, err);
				if (hint) upd(hint);
				else if (err?.authExpired) markAuthExpired();
				else setConnState(toProbeErrorState(err));
			},
			onAbort: () => {
				setTesting(false);
			},
		});
		// The payload that was actually sent for verification. A finished OAuth
		// handshake must save exactly that configuration, not whatever the form
		// holds by the time the browser comes back.
		const verifiedPayloadRef = useRef(null);
		const oauthFlow = useOauthVerification({
			form,
			verifyPath,
			userMcp: !owner,
			onFinished: async (res) => {
				const verified = verifiedPayloadRef.current;
				if (res.ok && verified?.transport === "http" && verified.oauth !== "none") {
					if (typeof setOauthBaseline === "function") {
						setOauthBaseline({
							name: String(verified.name || "").trim(),
							url: String(verified.url || "").trim(),
							oauth: verified.oauth || "none",
							oauthClientId: verified.oauthClientId || "",
							oauthCallbackPort: verified.oauthCallbackPort ?? "",
							oauthScope: verified.oauthScope || "",
							oauthAuthenticated: true,
						});
					}
					if (typeof setConnState === "function") setConnState({ status: "success", statusMessage: res.message || "验证成功", lastResult: res });
					await save(verified);
					// OAuth already stored the client secret. A retry of activation
					// must use that credential, without starting another sign-in.
					if (verified.oauthClientSecret) setForm(prev => prev === form
						? { ...prev, oauthClientSecret: "", oauthHasClientSecret: true } : prev);
					return;
				}
				if (!res.ok) {
					if (typeof setConnState === "function" && typeof toProbeErrorState === "function") {
						setConnState(toProbeErrorState(res));
					} else {
						showToast("验证失败", res.message || "请检查配置后重试", { restart: false });
					}
				}
			},
			onCancel: () => setConnState({ status: "untested", statusMessage: "", lastResult: null }),
			onError: (err) => setConnState(toProbeErrorState(err)),
		});
		const test = async () => {
			if (native) {
				setTesting(true);
				try {
					const result = await native.probe();
					setConnState({ status: "success", statusMessage: `已连接，${result.toolCount} 个工具`, lastResult: result });
				} catch (error) {
					setConnState(toProbeErrorState(error));
				} finally {
					setTesting(false);
				}
				return;
			}
			if (!form.name.trim()) {
				showToast("请输入名称", "为这个 MCP 服务起一个名字，如 github、notion", { restart: false });
				return;
			}
			const payload = buildPayload();
			verifiedPayloadRef.current = payload;
			setTesting(true);
			setConnState({ status: "testing", statusMessage: "", lastResult: null });
			try {
				if (isLogin) {
					await oauthFlow.start(payload);
				} else {
					await connProbe.start(payload);
				}
			} finally {
				setTesting(false);
			}
		};

		const save = async (payload) => {
			const data = payload || buildPayload();
			if (!data.name) {
				showToast("请输入名称", "为这个 MCP 服务起一个名字，如 github、notion", { restart: false });
				return;
			}
			if (data.transport === "http" && !String(data.url || "").trim()) {
				showToast("请输入服务 URL", "HTTP 连接需要有效的 MCP 服务地址，如 https://mcp.notion.com/mcp", { restart: false });
				return;
			}
			if (data.transport === "stdio" && !data.command) {
				showToast("请输入启动命令", "stdio 连接需要本地启动命令，如 npx、node 或 uvx", { restart: false });
				return;
			}
			if (data.previousName && data.name === data.previousName) delete data.previousName;
			setSaving(true);
			try {
				if (native) {
					await native.save(form, data);
					showToast("MCP 已更新", `已保存「${data.name}」的 DSH 配置`, { restart: false });
					return await onSaved();
				}
				const saveUrl = owner
					? `/plugins/${encodeURIComponent(owner)}/connectors/${encodeURIComponent(data.name)}/auth`
					: (initial ? "/mcps/update" : "/mcps");
				const res = await api(saveUrl, { method: "POST", body: JSON.stringify(data) });
				if (res && res.ok === false) {
					// Editing remains available during save. Never apply a late
					// challenge or timeout to a different draft.
					if (currentForm.current !== form) return;
					const hint = discoveredAuth(currentForm.current, res);
					if (hint) upd(hint);
					else if (res.authExpired) markAuthExpired();
					else if (res.timedOut) setConnState(mcpSaveTimeoutState(res));
					else showToast("保存失败", res.error || "配置校验未通过，请检查填写内容", { restart: false });
					return;
				}
				clearMcpToolsCache(owner ? `${owner}::${data.name}` : `user-mcp::${data.name}`);
				if (initial && data.previousName) {
					clearMcpToolsCache(`user-mcp::${data.previousName}`);
					void showApplicationToast(showToast, res, "MCP 已重命名", `「${data.previousName}」已改名为「${data.name}」`);
				} else {
					void showApplicationToast(showToast, res, initial ? "MCP 已更新" : "MCP 已添加", `「${data.name}」已${initial ? "更新" : "注册为可用 MCP 服务"}`);
				}
				await onSaved(data.name);
			} catch (err) {
				showToast("保存失败", cleanMcpError(err), { restart: false });
			} finally {
				setSaving(false);
			}
		};

		const removeMcp = async () => {
			setDeleting(true);
			try {
				if (native) {
					await native.remove();
					setConfirmDelete(false);
					showToast("MCP 已删除", `「${initial.name}」已从 DSH 移除`, { restart: false });
					return await onSaved();
				}
				const result = await api(`/mcps/${encodeURIComponent(initial.name)}`, { method: "DELETE" });
				clearMcpToolsCache(`user-mcp::${initial.name}`);
				setConfirmDelete(false);
				void showApplicationToast(showToast, result, "MCP 已删除", `「${initial.name}」已从服务器列表移除`);
				await onSaved();
			} catch (err) {
				showToast("删除失败", cleanMcpError(err), { restart: false });
				setDeleting(false);
			}
		};

		return h("div", { className: "cpm-dialog" },
			h("div", {
				className: "cpm-mcp-modal",
				role: "dialog",
				"aria-modal": "true",
				"aria-label": initial?.name ? `编辑 MCP「${initial.name}」` : "添加 MCP",
				onClick: (e) => e.stopPropagation(),
			},
				h("button", { type: "button", className: "cpm-mcp-close-top", "aria-label": "关闭", onClick: onCancel }, h(IconClose, { size: 14 })),
				h("div", { className: "cpm-mcp-body" },
					h("div", { className: "cpm-mcp-row" },
						h("div", { className: "cpm-mcp-label" }, "Name"),
						h("div", { className: "cpm-mcp-control" },
							h("input", {
								className: "cpm-mcp-input",
								placeholder: "mcp-name，如 github、notion",
								value: form.name,
								// Renaming is allowed for user-added servers only. A plugin
								// connector's name is its connector id: the plugin owns it,
								// and the route that saves it is keyed by that same name.
								disabled: !!owner || !!native,
								onChange: (e) => upd({ name: e.target.value }),
							}),
						),
					),
					h("div", { className: "cpm-mcp-row" },
						h("div", { className: "cpm-mcp-label" }, "Transport"),
						h("div", { className: "cpm-mcp-control" },
							h(CustomSelect, {
								value: form.transport,
								options: [
									{ label: "Streamable HTTP", value: "http" },
									{ label: "Local (stdio)", value: "stdio" },
								],
								onChange: (val) => upd({ transport: val }),
							}),
						),
					),
					form.transport === "http" && h("div", { className: "cpm-mcp-row" },
						h("div", { className: "cpm-mcp-label" }, "URL"),
						h("div", { className: "cpm-mcp-control" },
							h("input", {
								className: "cpm-mcp-input",
								placeholder: "https://...",
								value: form.url,
								onChange: (e) => upd(mcpUrlChange(form, e.target.value)),
							}),
						),
					),
					form.transport === "http" && h(McpAuthFields, { form, onChange: upd, idPrefix: "add-mcp" },
						h(KeyValueEditor, {
							kind: "header",
							rows: form.headersList,
							bearer: form.bearer,
							onChange: (rows) => upd({ headersList: rows }),
							onToggleSecret: (rows) => setForm((prev) => ({ ...prev, headersList: rows })),
						}),
					),
					oauthFlow.pending && h(OauthPendingCard, { pending: oauthFlow.pending, onCancel: oauthFlow.cancel }),
					form.transport === "stdio" && h("div", { className: "cpm-mcp-row" },
						h("div", { className: "cpm-mcp-label" }, "Command"),
						h("div", { className: "cpm-mcp-control" },
							h("input", {
								className: "cpm-mcp-input",
								placeholder: "npx",
								value: form.command,
								onChange: (e) => upd({ command: e.target.value }),
							}),
						),
					),
					form.transport === "stdio" && h(McpArguments, { value: form.args, error: argsError, onChange: upd }),
					form.transport === "stdio" && h("div", { className: "cpm-mcp-row cpm-mcp-row-top" },
						h("div", { className: "cpm-mcp-label" }, "Environment variables"),
						h("div", { className: "cpm-mcp-control" },
							h(KeyValueEditor, {
								kind: "env",
								rows: form.envList,
								onChange: (rows) => upd({ envList: rows }),
								onToggleSecret: (rows) => setForm((prev) => ({ ...prev, envList: rows })),
							}),
						),
					),
					form.transport === "stdio" && h(McpWorkingDirectory, { value: form.cwd, onChange: upd }),
				),
				h("div", { className: "cpm-mcp-footer", style: { gap: 10 } },
					// Delete sits alone on the left, away from the two confirm
					// actions: a destructive control next to "save" is one slip away
					// from a misclick. Only user-added servers can be deleted — a
					// plugin's connector belongs to the plugin, which re-registers it
					// on every enable, so deleting it here would come straight back.
					h("div", { className: "cpm-mcp-footer-main" },
						initial && !owner && (!native || native.remove) && h("button", {
							type: "button",
							className: "cpm-mcp-footer-del",
							// Accessible name only — the user asked for no tooltip here.
							"aria-label": "删除这个 MCP",
							disabled: testing || saving || !!oauthFlow.pending,
							onClick: () => setConfirmDelete(true),
						}, h(IconTrash, { size: 15 })),
						h(McpConnectionStatus, {
							status: connState.status,
							statusMessage: connState.statusMessage,
							lastResult: connState.lastResult,
							authExpired: authExpired && isLogin,
							serverName: form.name.trim() || initial?.name || "",
							transport: form.transport,
							url: form.url,
							command: form.command,
							args: form.args,
						}),
					),
					h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
						(!native || native.probe) && h("button", {
							className: "cpm-btn cpm-btn-secondary",
							disabled: testing || saving || !!oauthFlow.pending || !!authError || (form.transport === "stdio" && !!argsError),
							onClick: () => localConfirmation.request(native ? { ...initial, args: JSON.stringify(initial.args) } : form, test),
						}, oauthFlow.pending ? "等待授权…" : (testing ? "测试中…" : (
							native ? "测试已保存配置" : isLogin ? "登录并连接" : connState.lastResult?.timedOut && !connState.lastResult.retrySave ? "重试" : "测试连接"
						))),
						h("button", {
							className: "cpm-btn cpm-btn-primary",
							disabled: testing || saving || !!oauthFlow.pending || isLogin || !!authError || (form.transport === "stdio" && !!argsError),
							onClick: () => localConfirmation.request(form, () => save()),
						}, saving ? "保存中…" : native ? "保存" : connState.lastResult?.retrySave ? "重试" : "保存并启用"),
					),
				),
			),
			localConfirmation.dialog,
			confirmDelete && h("div", { className: "cpm-dialog", ...backdropDismissProps(() => setConfirmDelete(false)) },
				h(ConfirmDialogBox, {
					titleId: "cpm-confirm-delete-mcp-title",
					title: `删除 MCP「${initial.name}」`,
					description: "将移除它的连接配置、已保存的授权和工具开关记录。如需再次使用，可在「添加」里重新配置。",
					confirmLabel: "确认删除",
					confirmBusyLabel: "删除中…",
					confirmStyle: { background: "#dc2626", borderColor: "#dc2626", color: "#fff" },
					busy: deleting,
					onCancel: () => setConfirmDelete(false),
					onConfirm: removeMcp,
				}),
			),
		);
	}
