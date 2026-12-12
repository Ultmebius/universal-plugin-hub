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

	function mcpBearerTokenProblem(form) {
		if (!form.bearerToken.trim()) {
			return form.savedBearerUrl && form.savedBearerUrl === form.url.trim() ? "" : "请输入 Bearer Token";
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

	function McpAuthFields({ form, onChange, idPrefix }) {
		const issue = form.bearer && form.bearerToken.trim() && mcpBearerTokenProblem(form);
		const placeholder = !form.savedBearerUrl ? "例如 sk-abc123，无需加 Bearer 前缀"
			: form.savedBearerUrl === form.url.trim() ? "已保存，留空保持不变" : "URL 已更改，请重新输入令牌，无需加 Bearer 前缀";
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
				h("div", { className: "cpm-mcp-control" },
					h("input", {
						className: "cpm-mcp-input", type: "password", autoComplete: "off", spellCheck: false,
						id: idPrefix + "-bearer", "aria-label": "Bearer Token", value: form.bearerToken,
						placeholder, "aria-invalid": !!issue,
						onChange: (event) => onChange({ bearerToken: event.target.value }),
					}),
					issue && h("small", { role: "alert", className: "cpm-mcp-inline-error" }, issue),
				),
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
				h("div", { style: { display: "flex", gap: 8 } },
					!json && h("button", { type: "button", className: "cpm-mcp-add-btn", onClick: () => write([...args, ""]) }, "添加参数"),
					h("button", {
						type: "button", className: "cpm-mcp-add-btn", disabled: json && !canShowRows,
						onClick: () => setAsJson(!json),
					}, json ? "逐项编辑" : "JSON"),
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
