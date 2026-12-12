	// Hub remains the owner of Hub rows. These controls translate to the existing
	// Hub wire format; DSH-owned imports use the host's separate Remote below.
	function mcpBearerHeader(headers) {
		const entry = Object.entries(headers || {}).find(([key]) => key.toLowerCase() === "authorization");
		const value = String(entry?.[1] ?? "").trim();
		return /^Bearer\s+\S+$/i.test(value) && !hasUnresolvedVarPlaceholder(value) ? value : "";
	}

	function mcpBearerProblem(form) {
		if (form.transport !== "http" || !form.bearer) return "";
		if (form.headersList.some(item => item.value.trim() && (!item.key.trim() || item.key.trim().toLowerCase() === "authorization"))) {
			return "Bearer 已生成 Authorization，请移除重复的请求头";
		}
		if (!form.bearerToken.trim()) {
			return form.savedBearerUrl && form.savedBearerUrl === form.url.trim() ? "" : "请输入 Bearer Token，修改 URL 后需重新输入";
		}
		const value = form.bearerToken.trim().replace(/^Bearer\s+/i, "");
		return !value || /\s/.test(value) || /^Bearer$/i.test(value) ? "请输入有效的 Bearer Token" : "";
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
		const issue = mcpBearerProblem(form);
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
						placeholder: form.savedBearerUrl === form.url.trim() && form.savedBearerUrl ? "已保存，留空保持不变" : "只需填写令牌",
						onChange: (event) => onChange({ bearerToken: event.target.value }),
					}),
					issue && h("small", { role: "status", style: { color: "var(--cpm-muted)" } }, issue),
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
		const write = (items) => onChange({ args: JSON.stringify(items) });
		return h("div", { className: "cpm-mcp-row" },
			h("div", { className: "cpm-mcp-label" }, "Arguments"),
			h("div", { className: "cpm-mcp-control" },
				json ? h("input", {
					className: "cpm-mcp-input" + (error ? " is-invalid" : ""), "aria-label": "参数 JSON",
					placeholder: '["arg1", "arg2"]', value,
					onChange: (e) => onChange({ args: e.target.value }),
				}) : args.map((arg, index) => h("div", { key: index, className: "cpm-mcp-list-item" },
					h("input", {
						className: "cpm-mcp-input", value: arg, "aria-label": "参数 " + (index + 1),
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
