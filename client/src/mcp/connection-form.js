	// Manifests spell a remote transport three ways (`http`, `sse`,
	// `streamable-http`). The editor only has two modes; anything unrecognised
	// used to fall through to the stdio form and show an empty local command
	// for a connector that is actually a remote URL.
	function isRemoteTransport(transport) {
		return transport === "http" || transport === "sse" || transport === "streamable-http" || transport === "streamableHttp";
	}

	function hasUnresolvedVarPlaceholder(value) {
		if (typeof value !== "string") return false;
		const stripped = value
			.replace(/\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}|\$(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\b/g, "")
			.replace(/\$\{(?:CLAUDE_PLUGIN_DATA|PLUGIN_DATA)\}|\$(?:CLAUDE_PLUGIN_DATA|PLUGIN_DATA)\b/g, "");
		return /\$\{[^}]+\}/.test(stripped);
	}

	function isLikelySecretHeader(key, value) {
		const k = String(key || "").trim().toLowerCase();
		const v = String(value ?? "").trim();
		if (k === "authorization" || k === "proxy-authorization" || k === "x-api-key" || k === "api-key" || /token|secret|password|auth|credential/i.test(k)) {
			return true;
		}
		return /^Bearer\s/i.test(v);
	}

	function isLikelySecretEnv(key, value) {
		const k = String(key || "").trim();
		const v = String(value ?? "").trim();
		const isPluginVarTemplate = !!(v && !hasUnresolvedVarPlaceholder(v) && /\$\{(?:CLAUDE_)?PLUGIN_(?:ROOT|DATA)\}|\$(?:CLAUDE_)?PLUGIN_(?:ROOT|DATA)\b/.test(v));
		const keySensitive = /token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|(?:^|[_-])auth(?:[_-]?(?:token|key|secret|header))?(?:$|[_-])|credential|bearer|cookie|session/i.test(k);
		const valueSensitive = /^(?:sk-|ghp_|gho_|github_pat_|xox[baprs]-|AIza|AKIA|Bearer\s)/i.test(v);
		return !isPluginVarTemplate && (keySensitive || valueSensitive);
	}

	function cleanMcpErrorText(err) {
		if (!err) return "操作失败";
		const msg = String(err.message || err).replace(/^Error:\s*/i, "").trim();
		return msg.length > 50 ? msg.slice(0, 48) + "…" : msg;
	}

	// Only unconfigured plugin HTTP rows carry a hint. Never retain a template
	// as a token, and stop discovery as soon as the user chooses a mode.
	function pluginAuthDefaults(hint) {
		if (hint === "bearer") return { bearer: true, oauth: "none", discoverAuth: false };
		if (hint === "auto_register") return { bearer: false, oauth: hint, discoverAuth: false };
		return hint === "discover" ? { discoverAuth: true } : {};
	}

	function discoveredAuth(form, result) {
		if (!form.discoverAuth || form.transport !== "http" || form.bearer || form.oauth !== "none"
			|| form.headersList.some(row => !row.key.trim() || /^authorization$/i.test(row.key.trim()))) return null;
		return ["auto_register", "bearer"].includes(result?.authHint) ? pluginAuthDefaults(result.authHint) : null;
	}

	function mcpSaveTimeoutState(result) {
		return {
			status: "error", statusMessage: result.error,
			lastResult: { ok: false, timedOut: true, stage: result.stage, message: result.error, retrySave: true },
		};
	}

	function needsOAuthLogin(form, baseline, fallbackName) {
		if (!form || form.transport !== "http" || !form.oauth || form.oauth === "none") return false;
		if (!baseline?.oauthAuthenticated) return true;
		const fName = String(form.name ?? fallbackName ?? "").trim();
		const bName = String(baseline.name ?? fallbackName ?? "").trim();
		return fName !== bName
			|| String(form.url || "").trim() !== String(baseline.url || "").trim()
			|| (form.oauth || "none") !== (baseline.oauth || "none")
			|| String(form.oauthClientId || "") !== String(baseline.oauthClientId || "")
			|| (form.oauth === "custom" && !!form.oauthClientSecret)
			|| String(form.oauthCallbackPort ?? "") !== String(baseline.oauthCallbackPort ?? "")
			|| String(form.oauthScope || "") !== String(baseline.oauthScope || "");
	}

	function isKvSensitive(kind, key, value) {
		if (kind === "header") {
			// Empty header key submits as "Authorization", so treat blank header keys as sensitive until named.
			const effectiveKey = String(key || "").trim() || "Authorization";
			return isLikelySecretHeader(effectiveKey, value);
		}
		return isLikelySecretEnv(key, value);
	}

	function makeKvRow(kind, id, key = "", value = "") {
		const sensitive = isKvSensitive(kind, key, value);
		return {
			_id: id,
			key: key != null ? String(key) : "",
			value: value != null ? String(value) : "",
			isSecret: sensitive,
			secretToggleable: sensitive,
			userToggledSecret: false,
		};
	}

	function updateKvRow(kind, row, patch) {
		const next = { ...row, ...patch };
		if (Object.hasOwn(patch, "key") || Object.hasOwn(patch, "value")) {
			const sensitive = !!next.ref || isKvSensitive(kind, next.key, next.value);
			if (!sensitive) {
				return { ...next, isSecret: false, secretToggleable: false, userToggledSecret: false };
			}
			return {
				...next,
				secretToggleable: true,
				isSecret: row.userToggledSecret ? !!row.isSecret : true,
			};
		}
		return next;
	}

	function toggleKvSecret(row) {
		if (!row?.secretToggleable) return row;
		return { ...row, isSecret: !row.isSecret, userToggledSecret: true };
	}

	function McpValueInput({ input, toggleable, hidden, onToggle, subject = "值", pending }) {
		const action = pending ? "取消显示" : (hidden ? "显示" : "隐藏");
		return h("div", { className: "cpm-mcp-pw-wrap" },
			h("input", {
				className: "cpm-mcp-input", ...input,
				type: hidden ? "password" : "text",
			}),
			toggleable && h("button", {
				type: "button", className: "cpm-mcp-pw-btn",
				"aria-label": action + subject, "aria-busy": pending, onClick: onToggle,
				// Keep the selection when clicking the eye. Tab can still focus the button.
				onMouseDown: (event) => { if (event.button === 0) event.preventDefault(); },
			}, h(pending ? IconClose : (hidden ? IconEye : IconEyeOff), { size: 14 })),
		);
	}

	function KeyValueEditor({ kind, rows, bearer, onChange, onToggleSecret }) {
		const idPrefix = kind === "header" ? "h" : "e";
		const label = kind === "header" ? "请求头" : "环境变量";
		const errors = kind === "header" && bearer ? rows.map(mcpHeaderConflict) : [];
		return h(React.Fragment, null,
			rows.map((item, idx) => h("div", { key: item._id || idx, className: "cpm-mcp-list-item cpm-mcp-kv" },
				h("input", {
					className: "cpm-mcp-input" + (errors[idx] ? " is-invalid" : ""),
					"aria-label": label + "名称 " + (idx + 1),
					"aria-invalid": !!errors[idx],
					"aria-describedby": errors[idx] ? item._id + "-error" : undefined,
					placeholder: kind === "header" ? "请求头名称" : "KEY_NAME",
					value: item.key,
					onChange: (e) => {
						const updated = [...rows];
						updated[idx] = updateKvRow(kind, updated[idx], { key: e.target.value });
						onChange(updated);
					},
				}),
				h(McpValueInput, {
					toggleable: item.secretToggleable, hidden: item.isSecret,
					input: {
						"aria-label": label + "值 " + (idx + 1),
						placeholder: item.ref ? "留空保留已保存的凭据" : label + "值",
						value: item.value,
						onChange: (e) => {
							const updated = [...rows];
							updated[idx] = updateKvRow(kind, updated[idx], { value: e.target.value });
							onChange(updated);
						},
					},
					onToggle: () => {
						const updated = [...rows];
						updated[idx] = toggleKvSecret(updated[idx]);
						onToggleSecret(updated);
					},
				}),
				h("button", {
					type: "button",
					className: "cpm-mcp-del-btn",
					"aria-label": "移除" + label + " " + (idx + 1),
					onClick: () => onChange(rows.filter((_, i) => i !== idx)),
				}, h(IconClose, { size: 13 })),
				errors[idx] && h("small", { id: item._id + "-error", className: "cpm-mcp-inline-error", role: "alert" }, errors[idx]),
			)),
			h("button", {
				type: "button",
				className: "cpm-mcp-add-btn",
				onClick: () => onChange([...rows, makeKvRow(kind, `${idPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, "", "")]),
			}, h(IconPlus, { size: 15 }), "添加" + label),
		);
	}

	function McpConnectionStatus({ status, statusMessage, lastResult, authExpired, serverName, transport, url, command, args }) {
		const [diagHover, setDiagHover] = useState(false);
		const activeStatus = status || "untested";
		useEffect(() => {
			if (activeStatus !== "success" && activeStatus !== "error" && diagHover) setDiagHover(false);
		}, [activeStatus, diagHover]);
		if (transport === "http" && authExpired && activeStatus === "untested") {
			return h("span", { className: "cpm-mcp-auth-expired", role: "status" }, "凭证已过期，请重新登录");
		}
		if (activeStatus === "untested") return null;
		const httpStatus = typeof lastResult?.statusCode === "number"
			? lastResult.statusCode
			: (typeof lastResult?.status === "number" ? lastResult.status : undefined);
		const toolsCount = typeof lastResult?.toolsCount === "number"
			? lastResult.toolsCount
			: (Array.isArray(lastResult?.tools) ? lastResult.tools.length : undefined);
		const toolsSuffix = typeof toolsCount === "number" ? ` (${toolsCount} tools)` : "";
		const canInspect = activeStatus === "success" || activeStatus === "error";
		return h("div", {
			style: { position: "relative", display: "inline-flex", alignItems: "center", outline: "none" },
			tabIndex: canInspect ? 0 : undefined,
			onMouseEnter: () => setDiagHover(true),
			onMouseLeave: () => setDiagHover(false),
			onFocus: canInspect ? () => setDiagHover(true) : undefined,
			onBlur: canInspect ? () => setDiagHover(false) : undefined,
		},
			activeStatus === "testing" && h("div", {
				className: "cpm-mcp-status-pill",
				style: { background: "rgba(245, 158, 11, 0.12)", color: "#f59e0b", cursor: "default" },
			},
				h("span", { className: "cpm-spin-ring", style: { width: 8, height: 8, borderWidth: 1.5 } }),
				"Testing...",
			),
			activeStatus === "success" && h("div", {
				className: "cpm-mcp-status-pill",
				style: { background: "rgba(16, 185, 129, 0.12)", color: "#10b981", cursor: "default" },
			},
				h("span", { style: { width: 5, height: 5, borderRadius: "50%", background: "#10b981" } }),
				"Connected",
			),
			activeStatus === "error" && h("div", {
				className: "cpm-mcp-status-pill",
				style: { background: "rgba(239, 68, 68, 0.12)", color: "#ef4444", maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", cursor: "default" },
			},
				h("span", { style: { width: 5, height: 5, borderRadius: "50%", background: "#ef4444", flexShrink: 0 } }),
				statusMessage || "Connection failed",
			),
			diagHover && canInspect && h("div", { className: "cpm-mcp-diag-popover" },
				activeStatus === "success" && h(React.Fragment, null,
					h("div", { className: "cpm-mcp-diag-header is-success" },
						h("span", null, `✓ Connected successfully · ${(lastResult && lastResult.duration != null) ? `${lastResult.duration}ms` : "OK"}`),
						h("span", { style: { fontSize: 11, opacity: 0.8 } }, String(httpStatus || "200")),
					),
					h("div", { className: "cpm-mcp-diag-body" },
						h("div", { className: "cpm-mcp-diag-grid" },
							h("div", { className: "cpm-mcp-diag-item" },
								h("span", { className: "cpm-mcp-diag-k" }, "SERVER"),
								h("span", { className: "cpm-mcp-diag-v" }, serverName || lastResult?.server || ""),
							),
							h("div", { className: "cpm-mcp-diag-item" },
								h("span", { className: "cpm-mcp-diag-k" }, "TRANSPORT"),
								h("span", { className: "cpm-mcp-diag-v" }, transport === "stdio" ? "stdio" : "http"),
							),
							h("div", { className: "cpm-mcp-diag-endpoint" },
								transport === "stdio"
									? `Local stdio: ${[command, args].filter(Boolean).join(" ") || "process active"}${toolsSuffix}`
									: `HTTP ${url || lastResult?.endpoint || "endpoint"} → tools/list${toolsSuffix}`,
							),
						),
					),
				),
				activeStatus === "error" && h(React.Fragment, null,
					h("div", { className: "cpm-mcp-diag-header is-error" },
						h("span", null, `✕ ${httpStatus ? `Server returned ${httpStatus}` : "Connection failed"}`),
						httpStatus && h("span", { style: { fontSize: 11, opacity: 0.8 } }, `${httpStatus}`),
					),
					h("div", { className: "cpm-mcp-diag-body" },
						h("div", { className: "cpm-mcp-diag-desc" }, lastResult?.errorDetails || statusMessage || "Error POSTing to endpoint"),
						h("div", { className: "cpm-mcp-diag-grid" },
							h("div", { className: "cpm-mcp-diag-item" },
								h("span", { className: "cpm-mcp-diag-k" }, "SERVER"),
								h("span", { className: "cpm-mcp-diag-v" }, serverName || lastResult?.server || ""),
							),
							h("div", { className: "cpm-mcp-diag-item" },
								h("span", { className: "cpm-mcp-diag-k" }, "TRANSPORT"),
								h("span", { className: "cpm-mcp-diag-v" }, transport === "stdio" ? "stdio" : "http"),
							),
							h("div", { className: "cpm-mcp-diag-endpoint" },
								h("div", { className: "cpm-mcp-diag-k", style: { marginBottom: 3 } }, "FAILED REQUEST"),
								transport === "stdio"
									? `stdio command failed: ${[command, args].filter(Boolean).join(" ") || "default execution"}`
									: `POST ${url || lastResult?.endpoint || "endpoint"}${lastResult?.stage ? " → " + lastResult.stage : ""}`,
							),
						),
					),
				),
			),
		);
	}
