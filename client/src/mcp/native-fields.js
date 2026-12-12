	// Hub-owned servers store Bearer credentials in the Authorization header.
	function mcpBearerHeader(headers) {
		const entry = Object.entries(headers || {}).find(([key]) => key.toLowerCase() === "authorization");
		const value = String(entry?.[1] ?? "").trim();
		return /^Bearer\s+\S+$/i.test(value) && !hasUnresolvedVarPlaceholder(value) ? value : "";
	}

	function mcpHeaderConflict(item) {
		if (!item.value.trim()) return "";
		const name = item.key.trim().toLowerCase();
		if (!name) return "请填写请求头名称，令牌请填在 Bearer Token 中";
		return name === "authorization" ? "Bearer Token 会自动添加 Authorization，请移除此行" : "";
	}

	function mcpBearerMask(header, size) {
		// Plugin and legacy rows have a header instead of the Hub's size class.
		if (header) size = Math.min(4, Math.ceil(header.replace(/^Bearer\s+/i, "").length / 16));
		const bucket = Number.isInteger(size) && size >= 1 && size <= 4 ? size : 2;
		return "•".repeat(16 + (bucket - 1) * 6);
	}

	function canReuseMcpBearer(form) {
		return !!form.savedBearerUrl && form.savedBearerUrl === form.url.trim();
	}

	function mcpBearerTokenProblem(form) {
		if (!form.bearerToken.trim()) {
			return canReuseMcpBearer(form) ? "" : "请输入 Bearer Token";
		}
		const value = form.bearerToken.trim().replace(/^Bearer\s+/i, "");
		return !value || /\s/.test(value) || /^Bearer$/i.test(value) ? "请输入有效的 Bearer Token" : "";
	}

	function mcpBearerProblem(form) {
		return form.transport === "http" && form.bearer &&
			(form.headersList.some(mcpHeaderConflict) || !!mcpBearerTokenProblem(form));
	}

	function mcpBearerPayload(form, pluginOwned) {
		if (form.transport !== "http" || !form.bearer) return {};
		const token = form.bearerToken.trim().replace(/^Bearer\s+/i, "");
		// Never copy a retained secret into a different destination. For a Hub
		// server the Host will recheck the persisted URL before reusing it.
		if (token || pluginOwned) return { authorization: token ? "Bearer " + token : form.pluginBearer };
		return { keepBearer: true };
	}

	function McpBearerInput({ form, onChange, idPrefix }) {
		// A preview belongs to this input, never to the editable draft sent on save.
		const [preview, setPreview] = useState(null);
		const request = useRef(null);
		const cancelRead = useCallback(() => {
			request.current?.abort();
			request.current = null;
		}, []);
		useEffect(() => cancelRead, [cancelRead]);
		const issue = form.bearerToken.trim() && mcpBearerTokenProblem(form);
		const sameUrl = canReuseMcpBearer(form);
		const retained = sameUrl && !form.bearerToken;
		const savedHint = retained && !preview?.shown ? "令牌已保存，留空保持不变，输入新令牌可替换" : undefined;
		// Keep the mask out of the editable value and the submitted Authorization header.
		let placeholder = "例如 sk-abc123，无需加 Bearer 前缀";
		if (retained) placeholder = form.savedBearerMask || mcpBearerMask();
		else if (form.savedBearerUrl && !sameUrl) placeholder = "URL 已更改，请重新输入令牌，无需加 Bearer 前缀";
		const toggle = async () => {
			if (request.current || preview?.shown) {
				cancelRead();
				setPreview(null);
				return;
			}
			if (!retained) return setPreview({ shown: true });
			const controller = new AbortController();
			request.current = controller;
			setPreview({ pending: true });
			try {
				const token = form.pluginBearer
					? form.pluginBearer.replace(/^Bearer\s+/i, "")
					: (await api("/mcps/reveal-bearer", {
						method: "POST", signal: controller.signal,
						json: { name: form.savedBearerName, url: form.savedBearerUrl },
					})).token;
				if (!token) throw new Error();
				if (request.current === controller) setPreview({ shown: true, token });
			} catch {
				if (request.current === controller) setPreview({ failed: true });
			} finally {
				if (request.current === controller) request.current = null;
			}
		};
		return h("div", { className: "cpm-mcp-control" },
			h(McpValueInput, {
				toggleable: true, hidden: !preview?.shown, onToggle: toggle, subject: "令牌", pending: !!preview?.pending,
				input: {
					className: "cpm-mcp-input" + (savedHint ? " is-retained" : ""), autoComplete: "off", spellCheck: false,
					id: idPrefix + "-bearer", "aria-label": "Bearer Token", value: preview?.token ?? form.bearerToken,
					placeholder, title: savedHint, "aria-description": savedHint, "aria-invalid": !!issue,
					onChange: (event) => {
						cancelRead();
						const bearerToken = event.target.value;
						setPreview(preview?.shown && bearerToken ? { shown: true } : null);
						onChange({ bearerToken });
					},
				},
			}),
			issue && h("small", { role: "alert", className: "cpm-mcp-inline-error" }, issue),
			preview?.failed && h("small", { role: "alert", className: "cpm-mcp-inline-error" }, "无法显示已保存的令牌，请重试"),
		);
	}

	function McpAuthFields({ form, onChange, idPrefix, children: headerEditor }) {
		return h(React.Fragment, null,
			h("div", { className: "cpm-mcp-row" },
				h("div", { className: "cpm-mcp-label" }, "Authentication"),
				h("div", { className: "cpm-mcp-control" },
					h(CustomSelect, {
						value: form.bearer ? "bearer" : form.oauth,
						options: [
							{ label: "None", value: "none" },
							{ label: "Bearer Token", value: "bearer" },
							{ label: "OAuth · Auto-register", value: "auto_register" },
							{ label: "OAuth · Bring your own client", value: "custom" },
						],
						onChange: (value) => onChange({
							bearer: value === "bearer",
							bearerToken: "",
							oauth: value === "bearer" ? "none" : value,
								// Only collapse on entry. A newly added blank row must stay editable.
								...(value === "bearer" && !form.headersList.some(row => row.key.trim() || row.value.trim())
									? { headersList: [] } : {}),
						}),
					}),
				),
			),
			form.bearer && h("div", { className: "cpm-mcp-row" },
				h("label", { className: "cpm-mcp-label", htmlFor: idPrefix + "-bearer" }, "Bearer Token"),
				h(McpBearerInput, { key: canReuseMcpBearer(form) ? "saved" : "new", form, onChange, idPrefix }),
			),
			h("div", { className: "cpm-mcp-row cpm-mcp-row-top" },
				h("div", { className: "cpm-mcp-label" }, "Headers"),
				h("div", { className: "cpm-mcp-control" }, headerEditor),
			),
			h(OauthFields, { form, onChange, idPrefix }),
		);
	}

	function McpWorkingDirectory({ value, onChange }) {
		return h("div", { className: "cpm-mcp-row" },
			h("div", { className: "cpm-mcp-label" }, "Working directory"),
			h("div", { className: "cpm-mcp-control" },
				h("input", {
					className: "cpm-mcp-input", "aria-label": "工作目录 (cwd)",
					placeholder: "可选，留空使用默认工作目录", value: value || "",
					onChange: (e) => onChange({ cwd: e.target.value }),
				}),
			),
		);
	}

	function McpArguments({ value, error, onChange }) {
		// Keep JSON as the underlying draft: an argument can contain whitespace,
		// be empty, or contain a line break. Never split a command line on spaces.
		let args = [];
		try { if (value.trim()) args = JSON.parse(value); } catch { args = null; }
		const canShowRows = Array.isArray(args) && args.every(arg => typeof arg === "string" && !/[\r\n]/.test(arg));
		const [asJson, setAsJson] = useState(() => !canShowRows);
		const json = asJson || !canShowRows;
		const firstEmpty = json ? -1 : args.indexOf("");
		const write = (items) => onChange({ args: JSON.stringify(items) });
		return h("div", { className: "cpm-mcp-row" },
			h("div", { className: "cpm-mcp-label" }, "Arguments"),
			h("div", { className: "cpm-mcp-control" },
				json ? h("input", {
					className: "cpm-mcp-input" + (error ? " is-invalid" : ""), "aria-label": "参数 JSON",
					placeholder: '["-y", "my server"]', value,
					onChange: (e) => onChange({ args: e.target.value }),
				}) : args.map((arg, index) => h("div", { key: index, className: "cpm-mcp-list-item" },
					h("input", {
						className: "cpm-mcp-input", value: arg, "aria-label": "参数 " + (index + 1),
						placeholder: index === firstEmpty ? "每行一个参数，含空格也不用加引号" : "参数 " + (index + 1),
						onChange: (e) => write(args.map((old, i) => i === index ? e.target.value : old)),
					}),
					h("button", {
						type: "button", className: "cpm-mcp-del-btn", "aria-label": "移除参数 " + (index + 1),
						onClick: () => write(args.filter((_, i) => i !== index)),
					}, h(IconClose, { size: 13 })),
				)),
				error && h("small", { role: "alert", style: { color: "#dc2626" } }, error),
				h("div", { className: "cpm-mcp-arg-actions", role: "group", "aria-label": "参数操作" },
					!json && h("button", { type: "button", className: "cpm-mcp-add-btn", onClick: () => write([...args, ""]) },
						h(IconPlus, { size: 15 }), "添加参数"),
					h("button", {
						type: "button", className: "cpm-mcp-add-btn", disabled: json && !canShowRows,
						onClick: () => setAsJson(!json),
					},
						h("svg", { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
							strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
							h("path", { d: json
								? "M2 4h.5M6 4h8M2 8h.5M6 8h8M2 12h.5M6 12h8"
								: "M6 2C2 2 6 8 2 8C6 8 2 14 6 14M10 2C14 2 10 8 14 8C10 8 14 14 10 14" })),
						json ? "逐项编辑" : "JSON"),
				),
			),
		);
	}

	// Hold the exact operation and command, not the latest form, while the
	// confirmation is visible. A test also starts a real process.
	function useLocalMcpConfirmation() {
		const [pending, setPending] = useState(null);
		const cancel = () => setPending(null);
		useDialogEscape(!!pending, cancel, true);
		const request = (form, run) => {
			if (form.transport !== "stdio" || !form.command?.trim()) return run();
			setPending({ command: form.command, args: form.args, cwd: form.cwd, run });
		};
		const dialog = pending && h("div", { className: "cpm-dialog", ...backdropDismissProps(cancel) },
			h(ConfirmDialogBox, {
				titleId: "cpm-run-local-mcp", title: "运行本地 MCP 命令？",
				description: h(React.Fragment, null,
					"此命令会以当前用户权限运行，不经过沙箱。仅运行你信任的命令。",
					h("pre", { className: "cpm-mcp-command-review" }, pending.command, " ", pending.args || "", pending.cwd ? "\n工作目录：" + pending.cwd : ""),
				),
				confirmLabel: "确认运行", onCancel: cancel, onConfirm: () => { cancel(); return pending.run(); },
			}),
		);
		return { request, dialog };
	}
