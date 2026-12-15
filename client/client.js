window.__ModuleLoader__.load({ id: "universal-plugin-hub", factory: (require) => {

	var module = { exports: {} };
	var exports = module.exports;
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

	const React = require("react");
	const { createElement: h, useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } = React;
		const SKILL_MARKDOWN_LABELS = { code: { copyLabel: "复制", copiedLabel: "已复制", toolbarLabels: { codeLabel: "代码", wrapLabel: "自动换行", unwrapLabel: "不换行" } }, footnotes: "注释" };
		// The host's own Markdown and path primitives are the preferred renderer
		// for a skill body, but they are an internal DSH package with no
		// compatibility promise: requiring it unguarded would take the whole
		// panel down on a host that renames or drops it. Fall back to this
		// plugin's own Markdown renderer and a plain path label instead.
		const NativeUI = (() => {
			try { return require("@deepseek-ai/dsh-client-ui-primitives") || {}; } catch { return {}; }
		})();
		const NativeMarkdownText = NativeUI.MarkdownText || (({ text }) => h("div", { className: "cpm-skill-content-native" }, h(SmartMarkdown, { text: String(text ?? "") })));
		const NativePathLabel = NativeUI.PathLabel || (({ path }) => h("span", { "data-path-label": true }, path));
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

	function formatHubError(err) {
		if (!err) return "操作失败";
		let msg = String(err.message || err).replace(/^Error:\s*/i, "").trim();
		if (msg.length > 50) msg = msg.slice(0, 48) + "…";
		return msg;
	}

	// A persisted change and a live one are different outcomes. The write answers
	// `scheduled` with a token because applying it can restart this plugin, so
	// the real result is read back from /apply-status instead of being assumed.
	// Returns a promise that resolves once the outcome is reported; callers must
	// not await it before refreshing, or every action pays the poll window.
	function showApplicationToast(showToast, result, title, body) {
		const toast = (t, b) => { showToast(t, b, { restart: false }); };
		const saved = () => toast(title, body);
		const failed = (message) => toast("已保存，但未即时生效", message || "DSH 未能完成运行时配置应用，请查看启动日志。");
		const application = result && result.application;
		// No runtime report at all: the host has no applicator, so neither the
		// write nor this helper can claim the change is live.
		if (!application) {
			toast("已保存", "当前 DSH 未提供运行时应用接口，请重启后确认是否生效。");
			return Promise.resolve();
		}
		if (application === "applied") {
			saved();
			return Promise.resolve();
		}
		if (application !== "scheduled" && application !== "pending") {
			failed(result.applicationError);
			return Promise.resolve();
		}
		const token = result.applicationToken;
		return (async () => {
			// Poll for this change's own outcome. A restart of the hub resets the
			// server's status to `applied` for the token it was given, and a
			// transient failure while that restart happens is retried rather than
			// swallowed — that restart is the success path for a linked plugin.
			for (let attempt = 0; attempt < 40; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, attempt < 3 ? 120 : 300));
				let status = null;
				try { status = await api("/apply-status" + (token === undefined ? "" : `?token=${encodeURIComponent(token)}`)); } catch { continue; }
				if (!status) continue;
				// Identity first: a newer change's `applied` must not be reported as
				// this change's success. `APPLIED_TOKEN` (-1) is the server telling
				// us our own change was applied by a previous, now-restarted fiber.
				const APPLIED_TOKEN = -1;
				if (token !== undefined && status.token !== undefined
					&& status.token !== token && status.token !== APPLIED_TOKEN) {
					toast("已保存", "配置已保存，更新状态已被后续操作接管。");
					return;
				}
				if (status.application === "applied") { saved(); return; }
				if (status.application === "failed") { failed(status.applicationError); return; }
				if (status.application === "restart-required") {
					toast("已保存，但未即时生效", "该变更需要重启 DSH 后才会加载。");
					return;
				}
				// `idle`/`unknown`/`pending`: the change has not been applied yet.
			}
			toast("已保存", "DSH 仍在应用配置，稍后可在列表中确认。");
		})();
	}

	async function performPluginUpdate(name, refreshState, showToast, patchPluginInState) {
		try {
			const result = await api(`/plugins/${encodeURIComponent(name)}/update`, { method: "POST" });
			if (!result || result.ok === false) {
				await refreshState();
				showToast("更新失败", result?.error || "更新未能完成，请刷新后重试", { restart: false });
				return;
			}
			clearMcpToolsCache((key) => key.startsWith(`${name}::`));
			if (result.plugin) patchPluginInState?.(result.plugin);
			await refreshState({ quiet: true });
			const summary = result.plugin?.enabled === false
				? "插件已更新，仍处于关闭状态。"
				: `${(result.skills || []).length} 个技能已实时重新就绪并生效。`;
			void showApplicationToast(showToast, result, "更新完成", summary);
		} catch (error) {
			showToast("更新失败", error.message, { restart: false });
		}
	}

	// Inline progress card shown while a browser sign-in is in flight. Rendered
	// as part of the dialog body (not a labelled grid row) so it reads as one
	// object with its own title, message and actions, using the same tokens as
	// the rest of the dialog.
	function OauthPendingCard({ pending, onCancel }) {
		return h("div", { className: "cpm-oauth-pending", role: "status", "aria-live": "polite" },
			h("span", { className: "cpm-spin-ring", style: { width: 15, height: 15, borderWidth: 2, flexShrink: 0, marginTop: 1 } }),
			h("div", { className: "cpm-oauth-pending-body" },
				h("div", { className: "cpm-oauth-pending-title" }, "等待浏览器授权"),
				h("div", { className: "cpm-oauth-pending-text" }, (pending && pending.message) || "正在准备 OAuth 授权…"),
				h("div", { className: "cpm-oauth-pending-actions" },
					pending && pending.authorizationUrl && h("a", {
						className: "cpm-oauth-link",
						href: pending.authorizationUrl,
						target: "_blank",
						rel: "noopener noreferrer",
					}, h(IconLink, { size: 12 }), "重新打开授权页"),
					h("button", { type: "button", className: "cpm-btn-ghost cpm-oauth-cancel", onClick: onCancel }, "取消"),
				),
			),
		);
	}

	function McpClientSecret({ input, saved }) {
		const [shown, setShown] = useState(false);
		return h(McpValueInput, {
			toggleable: !saved || !!input.value, hidden: !shown, subject: "客户端密钥",
			onToggle: () => setShown(!shown),
			input: {
				...input, spellCheck: false,
				onChange: (event) => {
					if (!event.target.value) setShown(false);
					input.onChange(event);
				},
			},
		});
	}

	function OauthFields({ form, onChange, idPrefix }) {
		if (form.transport === "stdio" || (form.oauth !== "custom" && form.oauth !== "auto_register")) return null;
		// Chromium exposes one spin button for both halves. Leave all stepping to the browser.
		const trackStepper = ({ currentTarget, clientY }) => {
			const { top, height } = currentTarget.getBoundingClientRect();
			const half = clientY < top + height / 2 ? "up" : "down";
			if (currentTarget.dataset.stepHover !== half) currentTarget.dataset.stepHover = half;
		};
		const input = (label, key, placeholder, type = "text") => {
			const props = {
				id: `${idPrefix}-${key}`, className: "cpm-mcp-input", type,
				value: form[key] || "", placeholder, autoComplete: "off",
				...(key === "oauthCallbackPort" ? {
					onPointerEnter: trackStepper,
					onPointerMove: trackStepper,
					onPointerLeave: (event) => { delete event.currentTarget.dataset.stepHover; },
				} : {}),
				onChange: (event) => onChange({ [key]: event.target.value }),
			};
			return h("div", { className: "cpm-mcp-row" },
				h("label", { className: "cpm-mcp-label", htmlFor: props.id }, label),
				h("div", { className: "cpm-mcp-control" }, type === "password"
					? h(McpClientSecret, { saved: form.oauthHasClientSecret, input: props })
					: h("input", props)),
			);
		};
		if (form.oauth === "auto_register") return input("Scope", "oauthScope", "可选，默认由服务发现");
		return h(React.Fragment, null,
			input("Client ID", "oauthClientId", "OAuth client ID"),
			!form.native && input("Client Secret", "oauthClientSecret", form.oauthHasClientSecret ? "已保存，留空保持不变" : "Public client 可留空", "password"),
			!form.native && input("Callback port", "oauthCallbackPort", "留空则随机；固定端口需与注册 URI 一致", "number"),
			input("Scope", "oauthScope", "可选，默认由服务发现"),
		);
	}

	function useOauthVerification({ form, verifyPath, userMcp, onFinished, onCancel, onError }) {
		const [pending, setPending] = useState(null);
		const pendingRef = useRef(null);
		const startingRef = useRef(false);
		const startControllerRef = useRef(null);
		const operationRef = useRef(0);
		const latestForm = useRef(form);
		latestForm.current = form;
		const callbacks = useRef({ onFinished, onCancel, onError });
		callbacks.current = { onFinished, onCancel, onError };
		const cancelPending = useCallback(async (notify = true) => {
			operationRef.current += 1;
			startingRef.current = false;
			const controller = startControllerRef.current;
			startControllerRef.current = null;
			const session = pendingRef.current;
			pendingRef.current = null;
			setPending(null);
			const path = userMcp ? "/mcps/oauth-status" : verifyPath.replace(/\/verify$/, "/oauth-status");
			try {
				const response = await window.fetch("/universal-plugin-hub/api" + path, {
					method: "POST", headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ sessionId: session?.sessionId || "" }), keepalive: true,
				});
				if (!session && response.ok && (await response.json()).found === false) controller?.abort();
			} catch { controller?.abort(); }
			if (notify) callbacks.current.onCancel?.();
		}, [userMcp, verifyPath]);
		const cancel = useCallback(() => cancelPending(true), [cancelPending]);
		const formFingerprint = mcpFormFingerprint(form);
		useEffect(() => {
			if (pendingRef.current || startingRef.current) void cancelPending(false);
		}, [formFingerprint, cancelPending]);
		useEffect(() => () => { void cancelPending(false); }, [cancelPending]);
		useEffect(() => {
			if (!pending) return;
			let stopped = false;
			let timer;
			const poll = async () => {
				let final = null;
				try {
					const path = userMcp ? "/mcps/oauth-status" : pending.statusPath;
					const response = await window.fetch(`/universal-plugin-hub/api${path}?sessionId=${encodeURIComponent(pending.sessionId)}`);
					const result = await response.json();
					if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
					if (stopped || pendingRef.current?.sessionId !== pending.sessionId) return;
					if (result.pending) {
						setPending((previous) => previous?.sessionId === pending.sessionId ? { ...previous, status: result.status, message: result.message, authorizationUrl: result.authorizationUrl } : previous);
						timer = window.setTimeout(poll, 350);
						return;
					}
					final = result;
				} catch (error) {
					if (stopped || pendingRef.current?.sessionId !== pending.sessionId) return;
					pendingRef.current = null;
					setPending(null);
					callbacks.current.onError?.(error);
					return;
				}
				pendingRef.current = null;
				setPending(null);
				// Outside the try: the caller's onFinished may itself reject (saving
				// the verified configuration can fail), and that is a save problem,
				// not a failed verification.
				try {
					await callbacks.current.onFinished?.(final);
				} catch (error) {
					callbacks.current.onError?.(error);
				}
			};
			timer = window.setTimeout(poll, 100);
			return () => { stopped = true; window.clearTimeout(timer); };
		}, [pending?.sessionId, userMcp]);
		const start = async (payload) => {
			if (startingRef.current || pendingRef.current) return;
			startingRef.current = true;
			const operation = ++operationRef.current;
			const controller = new AbortController();
			startControllerRef.current = controller;
			try {
				const response = await window.fetch("/universal-plugin-hub/api" + verifyPath, {
					method: "POST", headers: { "Content-Type": "application/json" },
					body: JSON.stringify(payload || latestForm.current), signal: controller.signal,
				});
				const result = await response.json();
				if (operation !== operationRef.current) {
					if (result.sessionId) {
						const path = userMcp ? "/mcps/oauth-status" : verifyPath.replace(/\/verify$/, "/oauth-status");
						void window.fetch("/universal-plugin-hub/api" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: result.sessionId }), keepalive: true }).catch(() => {});
					}
					return;
				}
				if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
				if (result.pending) {
					const session = { ...result, statusPath: verifyPath.replace(/\/verify$/, "/oauth-status") };
					pendingRef.current = session;
					setPending(session);
					return;
				}
				await callbacks.current.onFinished?.(result);
			} catch (error) {
				if (operation === operationRef.current && error.name !== "AbortError") callbacks.current.onError?.(error);
			} finally {
				if (operation === operationRef.current) {
					startingRef.current = false;
					startControllerRef.current = null;
				}
			}
		};
		return { pending, start, cancel };
	}

	const FORM_UI_KEYS = new Set(["testing", "saving", "status", "statusMessage", "lastResult", "oauthBaseline", "isSecret", "secretToggleable", "userToggledSecret"]);
	function mcpFormFingerprint(form) {
		return JSON.stringify(form, (key, value) => FORM_UI_KEYS.has(key) ? undefined : value);
	}

	function useConnectionProbe({ form, verifyPath, onSuccess, onError, onAbort }) {
		const controllerRef = useRef(null);
		const opRef = useRef(0);
		const callbacks = useRef({ onSuccess, onError, onAbort });
		callbacks.current = { onSuccess, onError, onAbort };
		const abort = useCallback(() => {
			opRef.current += 1;
			const ctrl = controllerRef.current;
			controllerRef.current = null;
			if (ctrl) {
				ctrl.abort();
				callbacks.current.onAbort?.();
			}
		}, []);
		const formFingerprint = mcpFormFingerprint(form);
		useEffect(() => {
			abort();
		}, [formFingerprint, abort]);
		useEffect(() => abort, [abort]);
		const start = async (payload) => {
			abort();
			const op = ++opRef.current;
			const controller = new AbortController();
			controllerRef.current = controller;
			try {
				const response = await window.fetch("/universal-plugin-hub/api" + verifyPath, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ ...payload, probeOnly: true }),
					signal: controller.signal,
				});
				const result = await response.json();
				if (op !== opRef.current) return;
				if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
				if (result && result.ok === false) {
					await callbacks.current.onError?.(result);
				} else {
					await callbacks.current.onSuccess?.(result);
				}
			} catch (error) {
				if (op === opRef.current && error.name !== "AbortError") {
					await callbacks.current.onError?.({ ok: false, message: error.message, errorDetails: error.message });
				}
			} finally {
				if (op === opRef.current) controllerRef.current = null;
			}
		};
		return { start, abort };
	}
	const useSafeLayoutEffect = typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

	// ────────────────────────────── Styles ──────────────────────────────
	const ICON_SHAPE_CSS = `
:root {
	--cpm-icon-corner-shape: squircle;
	--cpm-icon-badge-size: 80%;
	--cpm-icon-tile-radius: calc(100% * 15 / 38);
}
`;

	const CSS = `${ICON_SHAPE_CSS}
/* ────────────────────────────── Light Theme (Default) ────────────────────────────── */
.cpm-root {
	/* A damped spring (damping 0.62, ~8.4% overshoot) sampled into linear().
	   cubic-bezier() is structurally monotonic and cannot reproduce a settle,
	   so the knob would just ease across and stop dead. */
	--cpm-spring: linear(0 0%, 0.049 2.9%, 0.1685 5.9%, 0.3235 8.8%, 0.4877 11.8%, 0.6428 14.7%, 0.7778 17.6%, 0.8871 20.6%, 0.9694 23.5%, 1.0265 26.5%, 1.0617 29.4%, 1.0792 32.4%, 1.0835 35.3%, 1.0787 38.2%, 1.0683 41.2%, 1.0551 44.1%, 1.0414 47.1%, 1.0286 50%, 1.0176 52.9%, 1.0086 55.9%, 1.002 58.8%, 0.9974 61.8%, 0.9946 64.7%, 0.9933 67.6%, 0.993 70.6%, 0.9935 73.5%, 0.9944 76.5%, 0.9955 79.4%, 0.9966 82.4%, 0.9977 85.3%, 0.9986 88.2%, 0.9993 91.2%, 0.9999 94.1%, 1 100%);
	/* One width baseline for the whole list area: two equal columns and the
	   gutter between them. 2 × 464 + 72 = 1000. The column size derives from
	   the pair, so widening the gutter narrows both sides by exactly the same
	   amount and the bar, the rule and the columns stay on one span. */
	--cpm-grid-width: 1000px;
	--cpm-grid-gap: 72px;
	--cpm-grid-col: calc((var(--cpm-grid-width) - var(--cpm-grid-gap)) / 2);
	--cpm-bg: transparent;
	--cpm-main-bg: transparent;
	--cpm-card-bg: transparent;
	--cpm-card-hover: rgba(0, 0, 0, 0.045);
	--cpm-card-border: transparent;
	--cpm-border: rgba(0, 0, 0, 0.08);
	--cpm-text: #18181b;
	--cpm-text-sub: #3f3f46;
	--cpm-muted: #71717a;
	--cpm-search-bg: rgba(0, 0, 0, 0.035);
	--cpm-search-border: rgba(0, 0, 0, 0.09);
	--cpm-tab-bg: transparent;
	--cpm-tab-text: #71717a;
	--cpm-tab-active-bg: rgba(0, 0, 0, 0.07);
	--cpm-tab-active-text: #18181b;
	--cpm-tab-hover: rgba(0, 0, 0, 0.045);
	--cpm-btn-primary-bg: #18181b;
	--cpm-btn-primary-text: #ffffff;
	--cpm-btn-primary-hover: #27272a;
	--cpm-btn-secondary-bg: rgba(0, 0, 0, 0.05);
	--cpm-btn-secondary-text: #18181b;
	--cpm-btn-secondary-hover: rgba(0, 0, 0, 0.09);
	--cpm-btn-danger-bg: rgba(220, 38, 38, 0.1);
	--cpm-btn-danger-text: #dc2626;
	--cpm-pill-bg: rgba(0, 0, 0, 0.04);
	--cpm-pill-border: rgba(0, 0, 0, 0.08);
	--cpm-pill-text: #18181b;
	--cpm-icon-btn-bg: #ffffff;
	--cpm-icon-btn-border: rgba(0, 0, 0, 0.12);
	--cpm-icon-btn-hover: rgba(0, 0, 0, 0.05);
	--cpm-accent: #2563eb;
	--cpm-toggle-off: rgba(0, 0, 0, 0.06);
	--cpm-toggle-off-border: rgba(0, 0, 0, 0.14);
	--cpm-toggle-knob: #ffffff;
	/* Two stops: a tight contact shadow plus a soft one, which is what makes
	   the knob read as lifted off the track rather than pasted onto it. */
	--cpm-toggle-knob-shadow: 0 1px 4px rgba(0, 0, 0, 0.28), 0 1px 1px rgba(0, 0, 0, 0.18);
	--cpm-toggle-on: #2563eb;
	--cpm-toggle-on-border: #2563eb;
	--cpm-modal-bg: #ffffff;
	--cpm-modal-border: rgba(0, 0, 0, 0.12);
	--cpm-shadow: 0 10px 30px rgba(0, 0, 0, 0.12), 0 2px 8px rgba(0, 0, 0, 0.06);
	--cpm-toast-bg: #ffffff;
	--cpm-toast-text: #18181b;
	--cpm-toast-border: rgba(0, 0, 0, 0.12);
	--cpm-toast-shadow: 0 8px 30px rgba(0, 0, 0, 0.12), 0 2px 8px rgba(0, 0, 0, 0.06);
	--cpm-scroll-thumb: rgba(0, 0, 0, 0.18);
	--cpm-scroll-thumb-hover: rgba(0, 0, 0, 0.3);
	--cpm-dup-surface: rgba(15, 23, 42, 0.032);
	--cpm-dup-border: rgba(15, 23, 42, 0.08);
	--cpm-dup-new-text: #1d4ed8;

	width: 100%;
	height: 100%;
	min-height: 520px;
	display: flex;
	flex-direction: column;
	position: relative;
	background: transparent !important;
	color: var(--cpm-text);
	font-family: inherit;
	box-sizing: border-box;
	overflow: hidden;
	border-radius: 0;
}

/* ────────────────────────────── Dark Theme Overrides ────────────────────────────── */
.cpm-root.cpm-dark {
	--cpm-card-bg: transparent;
	--cpm-card-hover: rgba(255, 255, 255, 0.07);
	--cpm-card-border: transparent;
	--cpm-border: rgba(255, 255, 255, 0.1);
	--cpm-text: #f4f4f5;
	--cpm-text-sub: #d4d4d8;
	--cpm-muted: #a1a1aa;
	--cpm-search-bg: rgba(255, 255, 255, 0.05);
	--cpm-search-border: rgba(255, 255, 255, 0.12);
	--cpm-tab-bg: transparent;
	--cpm-tab-text: #a1a1aa;
	--cpm-tab-active-bg: rgba(255, 255, 255, 0.15);
	--cpm-tab-active-text: #ffffff;
	--cpm-tab-hover: rgba(255, 255, 255, 0.08);
	--cpm-btn-primary-bg: #f4f4f5;
	--cpm-btn-primary-text: #09090b;
	--cpm-btn-primary-hover: #ffffff;
	--cpm-btn-secondary-bg: rgba(255, 255, 255, 0.08);
	--cpm-btn-secondary-text: #f4f4f5;
	--cpm-btn-secondary-hover: rgba(255, 255, 255, 0.14);
	--cpm-btn-danger-bg: rgba(239, 68, 68, 0.15);
	--cpm-btn-danger-text: #f87171;
	--cpm-pill-bg: rgba(255, 255, 255, 0.08);
	--cpm-pill-border: rgba(255, 255, 255, 0.12);
	--cpm-pill-text: #f4f4f5;
	--cpm-icon-btn-bg: #202023;
	--cpm-icon-btn-border: rgba(255, 255, 255, 0.14);
	--cpm-icon-btn-hover: rgba(255, 255, 255, 0.12);
	--cpm-accent: #3b82f6;
	--cpm-toggle-off: rgba(255, 255, 255, 0.08);
	--cpm-toggle-off-border: rgba(255, 255, 255, 0.16);
	--cpm-toggle-knob: #f4f4f5;
	/* Measured off the mockup: the knob sits on a ~3px soft falloff plus a
	   tight contact line. Without it the knob reads as a flat sticker. */
	--cpm-toggle-knob-shadow: 0 1px 4px rgba(0, 0, 0, 0.45), 0 1px 1px rgba(0, 0, 0, 0.35);
	--cpm-toggle-on: #2563eb;
	--cpm-toggle-on-border: #2563eb;
	--cpm-modal-bg: #202023;
	--cpm-modal-border: rgba(255, 255, 255, 0.14);
	--cpm-shadow: 0 12px 36px rgba(0, 0, 0, 0.6);
	--cpm-toast-bg: #202023;
	--cpm-toast-text: #f4f4f5;
	--cpm-toast-border: rgba(255, 255, 255, 0.14);
	--cpm-toast-shadow: 0 8px 30px rgba(0, 0, 0, 0.6);
	--cpm-scroll-thumb: rgba(255, 255, 255, 0.22);
	--cpm-scroll-thumb-hover: rgba(255, 255, 255, 0.36);
	--cpm-dup-surface: rgba(255, 255, 255, 0.038);
	--cpm-dup-border: rgba(255, 255, 255, 0.085);
	--cpm-dup-new-text: #60a5fa;
}

.cpm-root,
.cpm-root *,
.cpm-root *::before,
.cpm-root *::after {
	box-sizing: border-box;
}

/* Main Panel */
.cpm-main {
	flex: 1;
	display: flex;
	flex-direction: column;
	width: 100%;
	height: 100%;
	min-width: 0;
	background: transparent !important;
	overflow: hidden;
	position: relative;
}

/* Top bar with clean 2-row layout matching Claude official */
.cpm-topbar {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 12px;
	/* 24px inset, matching the list's own padding. The bar is not a scroll
	   container, so it carries no scrollbar reserve of its own; the list's
	   symmetric gutter below keeps the two on one axis instead. */
	padding: 14px 24px 0;
	background: var(--cpm-bg);
	width: 100%;
	box-sizing: border-box;
}
.cpm-topbar::after {
	content: "";
	display: block;
	width: 100%;
	/* The rule runs 10px past the content span, 5px on each side, as before. */
	max-width: calc(var(--cpm-grid-width) + 10px);
	border-bottom: 1px solid var(--cpm-border);
	margin-top: 2px;
}
.cpm-topbar-row1 {
	display: flex;
	align-items: center;
	width: 100%;
	/* The same span the columns occupy below, read from the one baseline. */
	max-width: var(--cpm-grid-width);
}
.cpm-search {
	flex: 1;
	width: 100%;
	display: flex;
	align-items: center;
	gap: 8px;
	background: var(--cpm-search-bg);
	border: 1px solid var(--cpm-search-border);
	border-radius: var(--dsw-radius-md, 12px);
	padding: 7px 12px;
	transition: border-color .15s ease, box-shadow .15s ease;
}
.cpm-search:focus-within {
	border-color: var(--cpm-accent, #2563eb);
	box-shadow: 0 0 0 1px var(--cpm-accent, #2563eb);
}
.cpm-dark .cpm-search:focus-within {
	border-color: var(--cpm-accent, #2563eb);
	box-shadow: 0 0 0 1px var(--cpm-accent, #2563eb);
}
.cpm-search input {
	flex: 1;
	background: transparent;
	border: none;
	outline: none;
	color: var(--cpm-text);
	font-size: 13px;
}
.cpm-search input::placeholder { color: var(--cpm-muted); }

.cpm-topbar-row2 {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
	width: 100%;
	max-width: var(--cpm-grid-width);
	position: relative;
	z-index: 10;
}
.cpm-topbar-left {
	position: relative;
	display: flex;
	align-items: center;
	gap: 2px;
	overflow-x: auto;
	overflow-y: hidden;
	flex: 1;
	min-width: 0;
	scrollbar-width: none;
	-ms-overflow-style: none;
	scroll-padding-inline: 28px;
	padding: 4px 0;
}
.cpm-topbar-left::-webkit-scrollbar {
	display: none;
}
.cpm-topbar-left.mask-right {
	mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 24px), transparent 100%);
	-webkit-mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 24px), transparent 100%);
}
.cpm-topbar-left.mask-both {
	mask-image: linear-gradient(to right, transparent 0, #000 20px, #000 calc(100% - 24px), transparent 100%);
	-webkit-mask-image: linear-gradient(to right, transparent 0, #000 20px, #000 calc(100% - 24px), transparent 100%);
}
.cpm-topbar-left.mask-left {
	mask-image: linear-gradient(to right, transparent 0, #000 20px, #000 100%);
	-webkit-mask-image: linear-gradient(to right, transparent 0, #000 20px, #000 100%);
}
.cpm-topbar-right {
	display: flex;
	align-items: center;
	gap: 6px;
	flex-shrink: 0;
	margin-left: auto;
}

.cpm-icon-btn, .cpm-add-btn {
	width: 30px;
	height: 30px;
	border-radius: var(--dsw-radius-md, 12px);
	border: 1px solid var(--cpm-icon-btn-border);
	background: var(--cpm-icon-btn-bg);
	color: var(--cpm-text);
	cursor: pointer;
	font-size: 13px;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	transition: background .15s ease, border-color .15s ease;
	flex-shrink: 0;
	margin: 0 !important;
	padding: 0;
	box-sizing: border-box;
	line-height: 1;
}
.cpm-icon-btn svg, .cpm-add-btn svg {
	display: block;
	margin: auto;
}
.cpm-icon-btn:hover, .cpm-add-btn:hover { background: var(--cpm-icon-btn-hover); }

.cpm-filter, .cpm-sort {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 5px;
	height: 30px;
	padding: 0 9px;
	border-radius: var(--dsw-radius-md, 12px);
	border: 1px solid var(--cpm-icon-btn-border);
	background: var(--cpm-icon-btn-bg);
	color: var(--cpm-text);
	font-size: 12.5px;
	font-weight: 500;
	cursor: pointer;
	flex-shrink: 0;
	margin: 0 !important;
	box-sizing: border-box;
	line-height: 1;
	transition: background .15s ease, border-color .15s ease;
}
.cpm-filter span, .cpm-sort span {
	display: inline-flex;
	align-items: center;
	line-height: 1;
}
.cpm-filter:hover, .cpm-sort:hover, .cpm-filter.open, .cpm-sort.open {
	background: var(--cpm-icon-btn-hover);
}
.cpm-filter.has-new-updates {
	position: relative;
}
.cpm-filter.has-new-updates::after {
	content: "";
	position: absolute;
	inset-block-start: -2px;
	inset-inline-end: -2px;
	width: 7px;
	height: 7px;
	border-radius: 50%;
	background: var(--cpm-accent);
	pointer-events: none;
}
.cpm-filter-chevron {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	line-height: 1;
	color: var(--cpm-muted);
	transition: transform 0.18s cubic-bezier(0.16, 1, 0.3, 1);
	transform-origin: center center;
}
.cpm-filter-chevron svg {
	display: block;
	margin: auto;
}
.cpm-filter.open .cpm-filter-chevron,
.cpm-sort.open .cpm-filter-chevron,
.cpm-add-btn.open .cpm-filter-chevron {
	transform: rotate(180deg);
}

/* Tabs Row: Sources from state.sources + Add button */
.cpm-tab {
	position: relative;
	height: 30px;
	padding: 0 10px;
	border-radius: var(--dsw-radius-md, 12px);
	font-size: 12.5px;
	color: var(--cpm-tab-text);
	cursor: pointer;
	border: 1px solid transparent;
	background: var(--cpm-tab-bg);
	transition: background .15s ease, color .15s ease, border-color .15s ease;
	font-weight: 500;
	white-space: nowrap;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	box-sizing: border-box;
	line-height: 1;
	user-select: none;
	-webkit-user-select: none;
	touch-action: pan-x;
	flex-shrink: 0;
	will-change: transform;
}
.cpm-tab.is-placeholder {
	opacity: 0 !important;
	pointer-events: none !important;
}
.cpm-tab.is-shifting {
	transition: transform 220ms cubic-bezier(0.16, 1, 0.3, 1), background .15s ease, color .15s ease !important;
	will-change: transform;
}
.cpm-tab-drag-overlay {
	position: fixed !important;
	left: 0;
	top: 0;
	z-index: 9999999 !important;
	pointer-events: none !important;
	box-sizing: border-box !important;
	display: inline-flex !important;
	align-items: center !important;
	justify-content: center !important;
	height: 30px !important;
	padding: 0 10px !important;
	border-radius: 8px !important;
	font-size: 12.5px !important;
	font-weight: 600 !important;
	white-space: nowrap !important;
	user-select: none !important;
	transform-origin: center center;
	background: rgba(255, 255, 255, 0.98) !important;
	color: #18181b !important;
	border: 1.5px solid #2563eb !important;
	box-shadow: 0 16px 36px -4px rgba(0, 0, 0, 0.32), 0 8px 16px -2px rgba(37, 99, 235, 0.25), 0 0 0 1px rgba(37, 99, 235, 0.4) !important;
	backdrop-filter: blur(8px);
	-webkit-backdrop-filter: blur(8px);
	will-change: transform;
}
.cpm-dark .cpm-tab-drag-overlay,
.cpm-tab-drag-overlay.cpm-dark {
	background: rgba(36, 36, 39, 0.98) !important;
	color: #f4f4f5 !important;
	border: 1.5px solid #3b82f6 !important;
	box-shadow: 0 20px 42px -4px rgba(0, 0, 0, 0.75), 0 10px 22px -2px rgba(59, 130, 246, 0.4), 0 0 0 1px rgba(59, 130, 246, 0.5) !important;
	backdrop-filter: blur(8px);
	-webkit-backdrop-filter: blur(8px);
}
.cpm-topbar-left.is-dragging-mode {
	cursor: grabbing !important;
	user-select: none !important;
}
.cpm-topbar-left.is-dragging-mode .cpm-tab-del-zone {
	pointer-events: none !important;
}
.cpm-tab:hover {
	color: var(--cpm-text);
	background: var(--cpm-tab-hover);
}
.cpm-tab.active {
	background: var(--cpm-tab-active-bg);
	color: var(--cpm-tab-active-text);
}
.cpm-tab-del-zone {
	position: absolute;
	right: 0;
	top: 0;
	bottom: 0;
	width: 18px;
	display: flex;
	align-items: center;
	justify-content: center;
	cursor: pointer;
	z-index: 10;
	background: transparent;
}
.cpm-root .cpm-tab-close {
	border-radius: 50%;
	corner-shape: initial;
}
.cpm-tab-close {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 14px;
	height: 14px;
	flex-shrink: 0;
	border: 1px solid var(--cpm-border);
	background: var(--cpm-card-bg, #fff);
	color: var(--cpm-muted);
	box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15);
	padding: 0;
	margin: 0;
	opacity: 0;
	transform: scale(0.6);
	transform-origin: center center;
	pointer-events: none;
	transition: opacity 0.16s cubic-bezier(0.16, 1, 0.3, 1), transform 0.16s cubic-bezier(0.16, 1, 0.3, 1), background 0.15s ease, color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}
.cpm-tab-close svg {
	display: block;
	flex-shrink: 0;
	transform-origin: center center;
}
.cpm-dark .cpm-tab-close {
	background: #27272a;
	border-color: rgba(255, 255, 255, 0.2);
	box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
}
.cpm-tab-del-zone:hover .cpm-tab-close {
	opacity: 1;
	transform: scale(1);
	pointer-events: auto;
	background: #ef4444 !important;
	color: #ffffff !important;
	border-color: #dc2626 !important;
	box-shadow: 0 2px 6px rgba(239, 68, 68, 0.35) !important;
}

/* Floating Preview Popover */
.cpm-preview-popover {
	pointer-events: none;
	position: fixed;
	z-index: 99999;
	width: 380px;
	max-width: calc(100vw - 32px);
	padding: 14px 16px 12px;
	color: var(--cpm-text);
	box-sizing: border-box;
	display: flex;
	flex-direction: column;
}
/* Shared material. Each surface keeps its own geometry and motion. */
:is(.cpm-preview-popover, .cpm-menu-pop, .cpm-select-menu) {
	background: rgba(255, 255, 255, 0.72);
	backdrop-filter: blur(20px) saturate(180%);
	-webkit-backdrop-filter: blur(20px) saturate(180%);
	border: 1px solid rgba(0, 0, 0, 0.08);
	box-shadow: 0 16px 36px -4px rgba(0, 0, 0, 0.10), 0 2px 8px rgba(0, 0, 0, 0.04);
}
.cpm-dark :is(.cpm-preview-popover, .cpm-menu-pop, .cpm-select-menu) {
	background: rgba(32, 32, 35, 0.75);
	backdrop-filter: blur(22px) saturate(180%);
	-webkit-backdrop-filter: blur(22px) saturate(180%);
	border: 1px solid var(--cpm-modal-border);
	box-shadow: var(--cpm-shadow);
}
@keyframes cpmPopIn {
	from {
		opacity: 0;
		transform: scale(0.96) translateY(4px);
	}
	to {
		opacity: 1;
		transform: scale(1) translateY(0);
	}
}
.cpm-preview-header {
	display: flex;
	align-items: center;
	gap: 10px;
	margin-bottom: 8px;
}
.cpm-preview-header-info {
	flex: 1;
	min-width: 0;
}
.cpm-preview-title {
	font-size: 14px;
	font-weight: 600;
	color: var(--cpm-text);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
	line-height: 1.3;
}
.cpm-preview-sub {
	display: flex;
	align-items: center;
	gap: 6px;
	font-size: 11.5px;
	color: var(--cpm-muted);
	margin-top: 2px;
	flex-wrap: wrap;
}
.cpm-preview-tag {
	padding: 1px 6px;
	border-radius: 4px;
	font-size: 11px;
	font-weight: 500;
	background: var(--cpm-pill-bg);
	color: var(--cpm-pill-text);
	border: 1px solid var(--cpm-pill-border);
	line-height: 1.3;
}
.cpm-preview-desc {
	font-size: 12.5px;
	line-height: 1.65;
	color: var(--cpm-text-sub);
	word-break: break-word;
	white-space: pre-wrap;
	padding-bottom: 4px;
}
.cpm-tab-add {
	padding: 4px 10px;
	border-radius: var(--dsw-radius-md, 12px);
	font-size: 14px;
	font-weight: 500;
	color: var(--cpm-muted);
	border: 1px solid transparent;
	background: transparent;
	cursor: pointer;
	transition: all .15s ease;
	display: inline-flex;
	align-items: center;
	justify-content: center;
}
.cpm-tab-add:hover {
	color: var(--cpm-text);
	background: var(--cpm-tab-hover);
}

/* Card Grid: 2 Columns with maximized text area & Dynamic Bottom Multi-Stop Easing Gradient Feathering */
.cpm-grid, .cpm-grid-container {
	flex: 1;
	overflow-y: auto;
	/* The first row's inset scrolls away with the content. */
	padding: 20px 24px 28px;
	box-sizing: border-box;
	width: 100%;
	/* Reserve the scrollbar track on every list surface. Centered columns are
	   laid out inside the content box, so without this a source whose list is
	   short enough to be scrollbar-free sits a scrollbar-width to the right of
	   the others and every tab switch shifts the whole grid sideways.
	   "both-edges" is required, not cosmetic: a one-sided stable gutter is
	   taken from the inline-end edge only, which pushes the centered columns
	   half a scrollbar left of the top bar's 1000px baseline (and of the 1010px
	   rule under it). Reserving both edges keeps the content box symmetric and
	   the columns back on that same axis. */
	scrollbar-gutter: stable both-edges;
}
.cpm-grid {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, var(--cpm-grid-col)));
	justify-content: center;
	gap: 10px var(--cpm-grid-gap);
	align-content: start;
	contain: content;
}
.cpm-grid.mask-bottom:not(.cpm-paged-grid), .cpm-grid-container.mask-bottom {
	mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 60px), rgba(0,0,0,0.98) calc(100% - 50px), rgba(0,0,0,0.92) calc(100% - 40px), rgba(0,0,0,0.76) calc(100% - 30px), rgba(0,0,0,0.52) calc(100% - 20px), rgba(0,0,0,0.28) calc(100% - 12px), rgba(0,0,0,0.12) calc(100% - 6px), rgba(0,0,0,0.03) calc(100% - 2px), transparent 100%);
	-webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 60px), rgba(0,0,0,0.98) calc(100% - 50px), rgba(0,0,0,0.92) calc(100% - 40px), rgba(0,0,0,0.76) calc(100% - 30px), rgba(0,0,0,0.52) calc(100% - 20px), rgba(0,0,0,0.28) calc(100% - 12px), rgba(0,0,0,0.12) calc(100% - 6px), rgba(0,0,0,0.03) calc(100% - 2px), transparent 100%);
}
.cpm-grid-installed {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, var(--cpm-grid-col)));
	justify-content: center;
	gap: 10px var(--cpm-grid-gap);
	align-content: start;
}
.cpm-installed-group {
	max-width: var(--cpm-grid-width);
	margin: 0 auto 22px auto;
}
.cpm-installed-group:last-child {
	margin-bottom: 6px;
}
.cpm-installed-group-header {
	display: flex;
	align-items: center;
	gap: 10px;
	margin-bottom: 10px;
	padding: 0 4px;
	user-select: none;
}
.cpm-installed-group-title-wrap {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	flex-shrink: 0;
}
.cpm-installed-group-title {
	font-size: 12.5px;
	font-weight: 600;
	color: var(--cpm-text);
	letter-spacing: -0.01em;
	white-space: nowrap;
}
.cpm-installed-group-line {
	flex: 1;
	height: 1px;
	background: var(--cpm-border);
	opacity: 0.7;
}
.cpm-installed-group:first-child .cpm-installed-group-line {
	display: none;
}
@media (max-width: 480px) {
	.cpm-grid, .cpm-grid-installed {
		grid-template-columns: 1fr;
	}
}
.cpm-grid.cpm-paged-grid {
	display: block;
}
.cpm-grid[hidden] { display: none; }
.cpm-browse-rows { display: contents; }
.cpm-market-pages {
	display: grid;
	row-gap: 10px;
	max-width: var(--cpm-grid-width);
	margin-inline: auto;
}
.cpm-market-page {
	--cpm-market-rows: var(--cpm-market-double-rows);
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	grid-auto-rows: 52px;
	gap: 10px var(--cpm-grid-gap);
	block-size: calc(62px * var(--cpm-market-rows) - 10px);
	contain: layout style paint;
}
.cpm-market-page > .cpm-card {
	content-visibility: visible;
}
@media (max-width: 480px) {
	.cpm-market-page {
		--cpm-market-rows: var(--cpm-market-single-rows);
		grid-template-columns: minmax(0, 1fr);
	}
}

.cpm-card {
	display: flex;
	align-items: center;
	gap: 10px;
	background: transparent;
	border: 1px solid transparent;
	border-radius: var(--dsw-radius-lg, 16px);
	padding: 6px 8px;
	cursor: pointer;
	min-height: 52px;
	transition: background .18s cubic-bezier(0.16, 1, 0.3, 1), transform .12s ease;
	min-width: 0;
	width: 100%;
	box-sizing: border-box;
	position: relative;
	content-visibility: auto;
	contain-intrinsic-size: auto 52px;
	contain: layout style paint;
}
.cpm-root:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-card:hover {
	background: rgba(0, 0, 0, 0.045);
}
.cpm-dark:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-card:hover {
	background: rgba(255, 255, 255, 0.07);
}
.cpm-root:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-card:active {
	transform: scale(0.995);
}
.cpm-card-icon {
	width: var(--cpm-icon-size, 38px);
	height: var(--cpm-icon-size, 38px);
	border-radius: var(--cpm-icon-radius, var(--cpm-icon-tile-radius));
	corner-shape: var(--cpm-icon-corner-shape);
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex: none;
	position: relative;
	overflow: hidden;
}
.cpm-card-icon img {
	width: 100%;
	height: 100%;
	object-fit: contain;
	display: block;
}
.cpm-icon-underlay {
	position: absolute;
	inset: 0;
	display: flex;
	align-items: center;
	justify-content: center;
}
.cpm-card-icon .cpm-icon-badge {
	width: var(--cpm-icon-badge-size);
	height: var(--cpm-icon-badge-size);
}
[data-cpm-icon-theme="light"] { color-scheme: light; }
[data-cpm-icon-theme="dark"] { color-scheme: dark; }
.cpm-market-artwork {
	background-image: var(--cpm-local-artwork);
	background-repeat: no-repeat;
	background-position: center;
	background-size: contain;
}
.cpm-market-artwork[data-cpm-graphic] {
	background-size: var(--cpm-icon-badge-size) var(--cpm-icon-badge-size);
}
.cpm-market-artwork:has(> img[data-ready]) {
	background-image: none;
}
.cpm-card-icon > img:not(.cpm-icon-badge) {
	position: absolute;
	inset: 0;
}
.cpm-market-artwork > img:not(:nth-last-child(1 of img[data-ready])) {
	opacity: 0;
}
.cpm-card-body {
	flex: 1 1 auto;
	min-width: 0;
	display: flex;
	flex-direction: column;
	justify-content: center;
	margin-right: 6px;
}
.cpm-card-name {
	font-size: 13px;
	font-weight: 600;
	color: var(--cpm-text);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
	line-height: 1.3;
}
.cpm-card-desc {
	font-size: 12px;
	color: var(--cpm-muted);
	margin-top: 2px;
	line-height: 1.35;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.cpm-root :is(.cpm-card-pill, .cpm-toggle, .cpm-badge.is-capsule) {
	border-radius: 9999px;
	corner-shape: initial;
}
@supports (border-shape: shape(from 0 0, line to 100% 100%, close)) {
	/* Each end keeps its middle 120° of circular arc. The cubic shoulders
	   match the tangent and curvature of the straight edge and the arc. */
	.cpm-root :is(.cpm-card-pill, .cpm-toggle, .cpm-badge.is-capsule) {
		--cap-start: calc(var(--cap-radius) * 1.1);
		--cap-control-flat: calc(var(--cap-radius) * .947441);
		--cap-control-arc: calc(var(--cap-radius) * .732051);
		--cap-join-x: calc(var(--cap-radius) * .5);
		--cap-join-y: calc(var(--cap-radius) * .133975);
		border-shape: shape(
			from var(--cap-start) 0,
			line to calc(100% - var(--cap-start)) 0,
			curve to calc(100% - var(--cap-join-x)) var(--cap-join-y)
				with calc(100% - var(--cap-control-flat)) 0 / calc(100% - var(--cap-control-arc)) 0,
			arc to calc(100% - var(--cap-join-x)) calc(100% - var(--cap-join-y)) of var(--cap-radius) cw,
			curve to calc(100% - var(--cap-start)) 100%
				with calc(100% - var(--cap-control-arc)) 100% / calc(100% - var(--cap-control-flat)) 100%,
			line to var(--cap-start) 100%,
			curve to var(--cap-join-x) calc(100% - var(--cap-join-y))
				with var(--cap-control-flat) 100% / var(--cap-control-arc) 100%,
			arc to var(--cap-join-x) var(--cap-join-y) of var(--cap-radius) cw,
			curve to var(--cap-start) 0 with var(--cap-control-arc) 0 / var(--cap-control-flat) 0,
			close
		);
	}
}
.cpm-card-pill {
	/* Radius of the border's centerline: half the line-height, padding and one border edge. */
	--cap-radius: calc(.7em + 3.5px);
	display: inline-flex;
	align-items: center;
	justify-content: center;
	padding: 3px 12px;
	font-size: 12px;
	font-weight: 500;
	cursor: pointer;
	border: 1px solid rgba(0, 0, 0, 0.12);
	background: #ffffff;
	color: #18181b;
	box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
	transition: all 0.15s ease;
	flex: 0 0 auto;
	margin-left: auto;
	line-height: 1.4;
	white-space: nowrap;
}
.cpm-card-pill:hover {
	background: rgba(0, 0, 0, 0.06);
	border-color: rgba(0, 0, 0, 0.25);
}
.cpm-dark .cpm-card-pill {
	/* The mockup's pill fill, measured at rgb(42,42,45) — a touch lighter
	   than the zinc-800 it used, so the button reads as a raised chip rather
	   than a hole in the panel. */
	background: rgb(42, 42, 45);
	border: 1px solid rgba(255, 255, 255, 0.15);
	color: #f4f4f5;
	box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
}
.cpm-dark .cpm-card-pill:hover {
	background: #3f3f46;
	border-color: rgba(255, 255, 255, 0.3);
}
/* The row's trailing control owns one fixed slot. A two-character pill
   measures ~43px on its own, so every row takes that same width and pins every
   source's text column to one edge. The switch below reads this width. */
.cpm-card > :last-child {
	flex: 0 0 auto;
	margin-left: auto;
	min-width: 50px;
}
.cpm-card-pill-installed {
	background: #ffffff;
	border-color: rgba(16, 185, 129, 0.35);
	color: #059669;
}
.cpm-dark .cpm-card-pill-installed {
	background: rgb(42, 42, 45);
	border-color: rgba(16, 185, 129, 0.4);
	color: #34d399;
}
.cpm-card-pill-installed:hover {
	background: rgba(16, 185, 129, 0.1);
	border-color: rgba(16, 185, 129, 0.5);
}
.cpm-dark .cpm-card-pill-installed:hover {
	background: rgba(16, 185, 129, 0.18);
	border-color: rgba(16, 185, 129, 0.6);
}
.cpm-add-btn {
	width: 28px;
	height: 28px;
	border-radius: var(--dsw-radius-md, 12px);
	border: none;
	background: transparent;
	color: var(--cpm-text);
	cursor: pointer;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	transition: background .15s ease;
	flex-shrink: 0;
	margin-left: 2px;
}
.cpm-add-btn:hover {
	background: var(--cpm-tab-hover);
}

/* Detail Page */
.cpm-detail {
	flex: 1;
	overflow-y: auto;
	padding: 21px 24px 28px;
	width: 100%;
	display: flex;
	flex-direction: column;
	align-items: center;
	box-sizing: border-box;
	/* Reserve the scrollbar track on every detail surface, so the centered
	   content column — and the Back link at its left edge — stays put whether
	   or not the open page happens to overflow. Both edges, so the column keeps
	   the same axis as the list grid and the top bar rather than sitting half a
	   scrollbar to the left of them. */
	scrollbar-gutter: stable both-edges;
}
.cpm-detail > * {
	width: 100%;
	max-width: var(--cpm-grid-width);
}
.cpm-detail.mask-bottom {
	mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 60px), rgba(0,0,0,0.98) calc(100% - 50px), rgba(0,0,0,0.92) calc(100% - 40px), rgba(0,0,0,0.76) calc(100% - 30px), rgba(0,0,0,0.52) calc(100% - 20px), rgba(0,0,0,0.28) calc(100% - 12px), rgba(0,0,0,0.12) calc(100% - 6px), rgba(0,0,0,0.03) calc(100% - 2px), transparent 100%);
	-webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 60px), rgba(0,0,0,0.98) calc(100% - 50px), rgba(0,0,0,0.92) calc(100% - 40px), rgba(0,0,0,0.76) calc(100% - 30px), rgba(0,0,0,0.52) calc(100% - 20px), rgba(0,0,0,0.28) calc(100% - 12px), rgba(0,0,0,0.12) calc(100% - 6px), rgba(0,0,0,0.03) calc(100% - 2px), transparent 100%);
}
/* One Back affordance for every detail surface: font, size and rhythm are
   pinned here so a detail page's own typography cannot restyle it. */
.cpm-back {
	color: var(--cpm-muted);
	cursor: pointer;
	font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
	font-size: 13.5px;
	font-weight: 500;
	border: none;
	background: none;
	padding: 0 0 16px 0;
	display: inline-flex;
	align-items: center;
	gap: 4px;
}
.cpm-back:hover { color: var(--cpm-text); }
/* The top bar leaves 10px below its rule: 10 + 11 above Back matches
   the 21px below it, keeping Back centered without moving the title row. */
.cpm-detail:not(.cpm-skill-detail) > .cpm-back { padding-bottom: 21px; }
.cpm-title-row {
	display: flex;
	align-items: center;
	gap: 12px;
	flex-wrap: wrap;
}
.cpm-title-group {
	display: flex;
	align-items: center;
	gap: 12px;
	flex: 1;
	min-width: 0;
}
.cpm-title-group .cpm-card-icon {
	--cpm-icon-radius: 12px;
}
.cpm-title {
	font-size: 22px;
	font-weight: 700;
	color: var(--cpm-text);
	flex: 1;
	min-width: 0;
	line-height: 1.25;
	letter-spacing: -0.015em;
	font-optical-sizing: auto;
	overflow-wrap: break-word;
	text-wrap: balance;
}
.cpm-btn {
	min-block-size: 32px;
	padding: 6px 14px;
	border-radius: var(--dsw-radius-md, 12px);
	font-size: 13px;
	cursor: pointer;
	border: 1px solid transparent;
	outline: none;
	font-weight: 600;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	box-sizing: border-box;
	line-height: 1;
	transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease, transform 0.1s cubic-bezier(0.2, 0.9, 0.3, 1);
}
.cpm-btn:focus:not(:focus-visible), .cpm-btn:active {
	outline: none;
}
.cpm-btn:focus-visible {
	outline: 2px solid var(--cpm-accent);
	outline-offset: 2px;
}
.cpm-btn:not(:disabled):active {
	transform: scale(0.97);
}
.cpm-btn-primary {
	background: var(--cpm-btn-primary-bg);
	color: var(--cpm-btn-primary-text);
	border: 1px solid transparent;
	box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.16);
}
.cpm-btn-primary:hover { background: var(--cpm-btn-primary-hover); }
.cpm-btn-secondary {
	background: var(--cpm-btn-secondary-bg);
	color: var(--cpm-btn-secondary-text);
	border: 1px solid rgba(15, 23, 42, 0.1);
	box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), inset 0 1px 0 rgba(255, 255, 255, 0.65);
}
.cpm-root.cpm-dark .cpm-btn-secondary,
.cpm-dark .cpm-btn-secondary {
	background: rgba(255, 255, 255, 0.08);
	border: 1px solid rgba(255, 255, 255, 0.12);
	color: #f4f4f5;
	box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
}
.cpm-btn-secondary:hover { background: var(--cpm-btn-secondary-hover); }
.cpm-root.cpm-dark .cpm-btn-secondary:hover,
.cpm-dark .cpm-btn-secondary:hover {
	background: rgba(255, 255, 255, 0.14);
}
.cpm-btn:disabled {
	opacity: 0.45;
	cursor: not-allowed !important;
	pointer-events: auto;
}
.cpm-btn-secondary:disabled {
	background: var(--cpm-btn-secondary-bg);
	border: 1px solid rgba(0, 0, 0, 0.08);
	color: var(--cpm-muted);
	opacity: 0.45;
}
.cpm-root.cpm-dark .cpm-btn-secondary:disabled,
.cpm-dark .cpm-btn-secondary:disabled {
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid rgba(255, 255, 255, 0.1);
	color: #71717a;
	opacity: 0.45;
}
.cpm-btn-danger {
	background: var(--cpm-btn-danger-bg);
	color: var(--cpm-btn-danger-text);
}
.cpm-btn-danger:hover { opacity: 0.85; }
.cpm-link {
	color: var(--cpm-accent);
	cursor: pointer;
	font-size: 13px;
	background: none;
	border: none;
	padding: 0;
	text-decoration: none;
	display: inline-flex;
	align-items: center;
	gap: 4px;
}
.cpm-link:hover { text-decoration: underline; }
.cpm-by {
	color: var(--cpm-muted);
	font-size: 13px;
	margin-top: 8px;
}
.cpm-desc {
	color: var(--cpm-text-sub);
	font-size: 13.5px;
	line-height: 1.6;
	margin-top: 14px;
	white-space: pre-wrap;
}
.cpm-section { margin-top: 22px; }
.cpm-section-title {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 14px;
	font-weight: 700;
	color: var(--cpm-text);
}
.cpm-root .cpm-badge {
	border-radius: 50%;
	corner-shape: initial;
}
.cpm-badge {
	width: 20px;
	min-width: 20px;
	height: 20px;
	background: var(--cpm-pill-bg);
	border: 1px solid var(--cpm-pill-border);
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	font-size: 11.5px;
	font-weight: 500;
	line-height: 1;
	padding: 0;
	color: var(--cpm-text);
	white-space: nowrap;
}
.cpm-badge.is-capsule {
	--cap-radius: 9.5px;
	width: auto;
	min-width: 26px;
	padding: 0 6px;
}
.cpm-badge-num {
	display: block;
	line-height: 1;
	font-variant-numeric: tabular-nums;
	text-box: trim-both cap alphabetic;
}
.cpm-section-sub {
	color: var(--cpm-muted);
	font-size: 12.5px;
	margin-top: 4px;
}
.cpm-pills {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin-top: 10px;
}
.cpm-pill {
	background: var(--cpm-pill-bg);
	color: var(--cpm-pill-text);
	border: 1px solid var(--cpm-pill-border);
	border-radius: 999px;
	padding: 4px 12px;
	font-size: 12px;
	display: inline-flex;
	align-items: center;
}
.cpm-pill-more, .cpm-pill-collapse {
	background: var(--cpm-tab-hover);
	color: var(--cpm-muted);
	border: 1px solid var(--cpm-border);
	cursor: pointer;
	font-weight: 500;
	transition: all 0.15s cubic-bezier(0.16, 1, 0.3, 1);
	user-select: none;
}
.cpm-pill-more:hover, .cpm-pill-collapse:hover {
	background: var(--cpm-pill-bg);
	color: var(--cpm-text);
	border-color: var(--cpm-pill-border);
	transform: translateY(-1px);
}
.cpm-pill-more:active, .cpm-pill-collapse:active {
	transform: translateY(0);
}
.cpm-section-collapse-btn {
	margin-left: auto;
	font-size: 12px;
	font-weight: 500;
	color: var(--cpm-muted);
	background: transparent;
	border: none;
	cursor: pointer;
	padding: 0 2px;
	height: 20px;
	display: inline-flex;
	align-items: center;
	line-height: 20px;
	transition: all 0.15s cubic-bezier(0.16, 1, 0.3, 1);
	user-select: none;
}
.cpm-section-collapse-btn:hover {
	color: var(--cpm-text);
	background: transparent;
	transform: translateY(-1px);
}
.cpm-section-collapse-btn:active {
	transform: translateY(0);
}
.cpm-empty {
	color: var(--cpm-muted);
	font-size: 13px;
	margin-top: 8px;
}

/* Manage Page */
.cpm-manage {
	flex: 1;
	overflow-y: auto;
	padding: 21px 24px 28px;
	width: 100%;
	background: var(--cpm-bg);
	display: flex;
	flex-direction: column;
	align-items: center;
	box-sizing: border-box;
	scrollbar-gutter: stable both-edges;
}
.cpm-manage > * {
	width: 100%;
	max-width: var(--cpm-grid-width);
}
.cpm-manage.mask-bottom {
	mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 60px), rgba(0,0,0,0.98) calc(100% - 50px), rgba(0,0,0,0.92) calc(100% - 40px), rgba(0,0,0,0.76) calc(100% - 30px), rgba(0,0,0,0.52) calc(100% - 20px), rgba(0,0,0,0.28) calc(100% - 12px), rgba(0,0,0,0.12) calc(100% - 6px), rgba(0,0,0,0.03) calc(100% - 2px), transparent 100%);
	-webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 60px), rgba(0,0,0,0.98) calc(100% - 50px), rgba(0,0,0,0.92) calc(100% - 40px), rgba(0,0,0,0.76) calc(100% - 30px), rgba(0,0,0,0.52) calc(100% - 20px), rgba(0,0,0,0.28) calc(100% - 12px), rgba(0,0,0,0.12) calc(100% - 6px), rgba(0,0,0,0.03) calc(100% - 2px), transparent 100%);
}
.cpm-manage.mask-top {
	mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.03) 2px, rgba(0,0,0,0.12) 6px, rgba(0,0,0,0.28) 12px, rgba(0,0,0,0.52) 20px, rgba(0,0,0,0.76) 30px, rgba(0,0,0,0.92) 40px, rgba(0,0,0,0.98) 50px, #000 60px, #000 100%);
	-webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.03) 2px, rgba(0,0,0,0.12) 6px, rgba(0,0,0,0.28) 12px, rgba(0,0,0,0.52) 20px, rgba(0,0,0,0.76) 30px, rgba(0,0,0,0.92) 40px, rgba(0,0,0,0.98) 50px, #000 60px, #000 100%);
}
.cpm-manage.mask-both {
	mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.03) 2px, rgba(0,0,0,0.12) 6px, rgba(0,0,0,0.28) 12px, rgba(0,0,0,0.52) 20px, rgba(0,0,0,0.76) 30px, rgba(0,0,0,0.92) 40px, rgba(0,0,0,0.98) 50px, #000 60px, #000 calc(100% - 60px), rgba(0,0,0,0.98) calc(100% - 50px), rgba(0,0,0,0.92) calc(100% - 40px), rgba(0,0,0,0.76) calc(100% - 30px), rgba(0,0,0,0.52) calc(100% - 20px), rgba(0,0,0,0.28) calc(100% - 12px), rgba(0,0,0,0.12) calc(100% - 6px), rgba(0,0,0,0.03) calc(100% - 2px), transparent 100%);
	-webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.03) 2px, rgba(0,0,0,0.12) 6px, rgba(0,0,0,0.28) 12px, rgba(0,0,0,0.52) 20px, rgba(0,0,0,0.76) 30px, rgba(0,0,0,0.92) 40px, rgba(0,0,0,0.98) 50px, #000 60px, #000 calc(100% - 60px), rgba(0,0,0,0.98) calc(100% - 50px), rgba(0,0,0,0.92) calc(100% - 40px), rgba(0,0,0,0.76) calc(100% - 30px), rgba(0,0,0,0.52) calc(100% - 20px), rgba(0,0,0,0.28) calc(100% - 12px), rgba(0,0,0,0.12) calc(100% - 6px), rgba(0,0,0,0.03) calc(100% - 2px), transparent 100%);
}
.cpm-manage-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	margin-bottom: 21px;
}
.cpm-meta {
	display: flex;
	gap: 12px 32px;
	margin-block: 14px 0;
	padding-block-end: 14px;
	border-block-end: 1px solid var(--cpm-border);
	flex-wrap: wrap;
}
.cpm-meta > div { font-size: 13px; min-inline-size: 0; }
.cpm-meta .k {
	color: var(--cpm-muted);
	display: block;
	font-size: 11.5px;
	margin-block-end: 2px;
}
.cpm-meta .v {
	margin-inline-start: 0;
	color: var(--cpm-text);
	font-weight: 500;
	overflow-wrap: anywhere;
}
.cpm-meta .v a { color: var(--cpm-accent); text-decoration: none; }
.cpm-skill-warning { color: #c26a24; font-size: 13px; }
.cpm-card-open { border: 0; padding: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
/* The switch geometry and motion come from one place. Track 40x22 with a 16px
   knob at 2px inset; the row variant below re-states the same ratios at the
   pill's size.

   Motion is a damped spring sampled into linear(): a cubic-bezier is
   structurally monotonic, so it can overshoot once but cannot settle the way
   real spring physics does. The knob travels on the translate property rather
   than animating left, so the browser keeps the whole move on the compositor
   instead of re-laying-out the track on every frame. */
.cpm-toggle {
	/* Geometry, expressed as the mockup's ratios rather than loose numbers:
	   a 36px track, a 25px knob and a 5.5px inset -> the knob is 69% of the
	   track with the gap split evenly. An 18/24 knob (75%) with a 3px inset
	   read cramped next to it, which is most of what made the panel version
	   look like a cut-down copy. */
	--sw-w: 40px;
	--sw-h: 22px;
	--cap-radius: calc(var(--sw-h) / 2);
	--sw-knob: calc(var(--sw-h) * 0.7);
	--sw-inset: calc((var(--sw-h) - var(--sw-knob)) / 2);
	position: relative;
	width: var(--sw-w);
	flex: 0 0 var(--sw-w);
	min-width: var(--sw-w);
	max-width: var(--sw-w);
	/* Pinned on both axes: as a grid/flex child, auto sizing let the host's
	   font metrics stretch the box (one surface rendered it 81px tall in a
	   66px track). */
	height: var(--sw-h);
	max-height: var(--sw-h);
	align-self: center;
	padding: 0;
	box-sizing: border-box;
	background: var(--cpm-toggle-off);
	/* The hairline is an inset box-shadow, not a border and not an outline.
	   A border pushes the box unless border-box survives a host reset; an
	   outline renders with visibly worse corner antialiasing than a shadow
	   and cannot sit inside a rounded edge cleanly. An inset shadow paints
	   inside the element's own box, follows border-radius, and costs the
	   layout nothing. */
	border: none;
	box-shadow: inset 0 0 0 1px var(--cpm-toggle-off-border);
	appearance: none;
	-webkit-appearance: none;
	cursor: pointer;
	transition: background-color .28s ease, box-shadow .28s ease;
}
.cpm-toggle.on {
	background: var(--cpm-toggle-on);
	box-shadow: inset 0 0 0 1px var(--cpm-toggle-on-border);
}
.cpm-toggle:focus-visible {
	box-shadow: inset 0 0 0 1px var(--cpm-toggle-off-border), 0 0 0 2px var(--cpm-toggle-on);
}
.cpm-root .cpm-toggle::after {
	border-radius: 50%;
	corner-shape: initial;
}
.cpm-toggle::after {
	content: "";
	position: absolute;
	/* Centred on the track's own axis. A bare top:50% would put the knob's TOP
	   edge on the axis; the half-knob correction has to live in the same
	   property. */
	top: calc(50% - var(--sw-knob) / 2);
	left: var(--sw-inset);
	width: var(--sw-knob);
	height: var(--sw-knob);
	background: var(--cpm-toggle-knob);
	/* Two stops, the same construction as the mockup: a tight contact shadow
	   under the knob plus a soft ambient one. This is the detail that reads
	   as "lifted", and it is why the knob must not be clipped. */
	box-shadow: var(--cpm-toggle-knob-shadow);
	translate: 0 0;
	transition-property: translate;
	transition-duration: .44s;
	transition-timing-function: var(--cpm-spring);
}
/* Travel is pixels against the track's declared width.
 *
 * Never a percentage: in the translate property a percentage resolves against
 * the element's OWN width, not the containing block, so calc(100% - ...)
 * collapsed to a negative number and threw the knob out of the track. */
.cpm-toggle.on::after {
	translate: calc(var(--sw-w) - var(--sw-knob) - var(--sw-inset) * 2) 0;
}
/* Restoring a saved Skill state is not a toggle interaction. Keep both the
   track and its generated knob still until this control is used. */
.cpm-skill-toggle:not(.is-interactive),
.cpm-skill-toggle:not(.is-interactive)::after {
	transition: none;
}
/* A list row's switch restates the mockup's ratios at the pill's size: the
   pill is 24px tall, so the track is 24 and the knob 70% of it. The same
   trade at every size is what makes it read as one family with the
   manage/install button instead of a heavier block beside it. */
.cpm-card > .cpm-toggle {
	--sw-w: 48px;
	--sw-h: 24px;
	width: var(--sw-w);
	flex: 0 0 var(--sw-w);
	min-width: 0;
	height: var(--sw-h);
	margin-left: auto;
}
.cpm-menu { position: relative; }
.cpm-menu-pop {
	position: absolute;
	right: 0;
	top: 34px;
	z-index: 100;
	min-width: 120px;
	transform-origin: top right;
}
.cpm-menu-pop,
.cpm-select-menu {
	border-radius: var(--dsw-radius-lg, 16px);
	corner-shape: squircle;
	padding: 5px;
	animation: cpmPopIn 0.15s cubic-bezier(0.16, 1, 0.3, 1) forwards;
}
.cpm-menu-item,
.cpm-select-item {
	border-radius: calc(var(--dsw-radius-lg, 16px) - 5px);
	corner-shape: squircle;
}
.cpm-menu-item {
	padding: 7px 10px;
	font-size: 12.5px;
	cursor: pointer;
	color: var(--cpm-text);
	transition: background .12s ease;
}
.cpm-menu-item:hover { background: var(--cpm-tab-hover); }
.cpm-menu-item.danger { color: #ef4444; }
.cpm-top-menu-anchor {
	position: relative;
	display: flex;
}
.cpm-top-menu-anchor > .cpm-add-btn {
	width: auto;
	height: 30px;
	padding: 0 8px;
	gap: 3px;
}
.cpm-top-menu-anchor > .cpm-menu-pop {
	--menu-radius: var(--dsw-radius-md, 12px);
	--menu-padding: 5px;
	--menu-hover: var(--cpm-tab-hover);
	top: calc(100% + 8px);
	width: max-content;
	min-width: 128px;
	box-sizing: border-box;
	padding: var(--menu-padding);
	border-radius: var(--menu-radius);
	corner-shape: initial;
}
.cpm-top-menu-anchor > .cpm-filter-menu {
	min-width: 144px;
}
.cpm-dark .cpm-top-menu-anchor > .cpm-menu-pop {
	--menu-hover: #2f3032;
}
.cpm-top-menu-anchor .cpm-menu-item {
	display: flex;
	align-items: center;
	gap: 8px;
	box-sizing: border-box;
	min-height: 32px;
	padding: 6px 10px;
	margin: 0;
	width: 100%;
	border: 0;
	/* Keep the hover surface concentric with the menu's 1px border. */
	border-radius: max(0px, calc(var(--menu-radius) - var(--menu-padding) - 1px));
	corner-shape: initial;
	background: transparent;
	font: inherit;
	font-size: 13px;
	line-height: 20px;
	text-align: start;
	white-space: nowrap;
	transition: none;
}
.cpm-top-menu-anchor .cpm-menu-item:hover {
	background: var(--menu-hover);
}
.cpm-top-menu-anchor .cpm-menu-item:focus-visible {
	outline: 2px solid var(--cpm-accent);
	outline-offset: -2px;
}
.cpm-filter-count, .cpm-updates-count {
	margin-inline-start: auto;
	font-variant-numeric: tabular-nums;
}
.cpm-filter-count {
	color: var(--cpm-muted);
}
.cpm-top-menu-anchor .cpm-menu-item > svg {
	flex: none;
	color: var(--cpm-text-sub);
}
.cpm-filter-menu > .cpm-updates-menu-item {
	color: color-mix(in srgb, var(--cpm-accent) 68%, var(--cpm-text));
}
.cpm-filter-menu > .cpm-updates-menu-item > svg {
	color: inherit;
	transform-origin: center;
}
@media (prefers-reduced-motion: no-preference) {
	.cpm-filter-menu > .cpm-updates-menu-item > svg {
		animation: cpm-spin-anim 3.6s linear infinite;
	}
}
.cpm-root .cpm-updates-count {
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	box-sizing: border-box;
	inline-size: 20px;
	block-size: 20px;
	padding: 0;
	border-radius: 50%;
	corner-shape: round;
	background: color-mix(in srgb, var(--cpm-accent) 14%, transparent);
	color: color-mix(in srgb, var(--cpm-accent) 62%, var(--cpm-text));
	font-weight: 600;
	line-height: 1;
}
.cpm-root .cpm-updates-count.is-multidigit {
	inline-size: auto;
	min-inline-size: 26px;
	padding-inline: 6px;
	border-radius: 10px;
}
.cpm-tabs {
	display: flex;
	align-items: center;
	gap: 6px;
	margin-top: 18px;
	margin-bottom: 6px;
}
.cpm-tab2 {
	padding: 6px 12px;
	font-size: 13.5px;
	font-weight: 500;
	color: var(--cpm-muted);
	cursor: pointer;
	border: 1px solid transparent;
	background: transparent;
	border-radius: var(--dsw-radius-md, 12px);
	transition: all .15s ease;
}
.cpm-tab2:hover {
	color: var(--cpm-text);
	background: var(--cpm-tab-hover);
}
.cpm-tab2.active {
	color: var(--cpm-text);
	background: var(--cpm-pill-bg);
	border-color: var(--cpm-pill-border);
	font-weight: 600;
}
.cpm-tabbar-search {
	margin-left: auto;
	display: flex;
	align-items: center;
}
.cpm-tab-search-btn {
	width: 28px;
	height: 28px;
	border-radius: var(--dsw-radius-md, 12px);
	background: transparent;
	border: none;
	color: var(--cpm-muted);
	cursor: pointer;
	display: flex;
	align-items: center;
	justify-content: center;
	transition: background .15s ease, color .15s ease;
}
.cpm-tab-search-btn:hover {
	color: var(--cpm-text);
	background: var(--cpm-tab-hover);
}
.cpm-tab-search-box {
	display: flex;
	align-items: center;
	background: var(--cpm-search-bg);
	border: 1px solid var(--cpm-search-border);
	border-radius: var(--dsw-radius-md, 12px);
	padding: 4px 10px;
	gap: 6px;
	width: 210px;
	box-sizing: border-box;
	transition: border-color .15s ease, box-shadow .15s ease;
}
.cpm-tab-search-box:focus-within {
	border-color: #2563eb;
	box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.25);
}
.cpm-tab-search-input {
	flex: 1;
	background: transparent;
	border: none;
	outline: none;
	color: var(--cpm-text);
	font-size: 13px;
	font-family: inherit;
	min-width: 0;
	padding: 0;
}
.cpm-tab-search-clear {
	background: transparent;
	border: none;
	color: var(--cpm-muted);
	cursor: pointer;
	padding: 0 2px;
	display: flex;
	align-items: center;
	justify-content: center;
	font-size: 15px;
	line-height: 1;
}
.cpm-tab-search-clear:hover {
	color: var(--cpm-text);
}
.cpm-clear-btn {
	display: flex;
	align-items: center;
	justify-content: center;
	width: 18px;
	height: 18px;
	padding: 0;
	background: transparent;
	border: none;
	border-radius: 50%;
	cursor: pointer;
	color: var(--cpm-muted);
	opacity: 0.55;
	flex-shrink: 0;
	transition: opacity .15s ease, color .15s ease, background .15s ease;
}
.cpm-clear-btn:hover {
	opacity: 1;
	color: var(--cpm-text);
	background: rgba(128, 128, 128, 0.15);
}
.cpm-clear-btn:focus-visible {
	outline: 1px solid var(--cpm-accent);
	outline-offset: 1px;
}
.cpm-input-wrap {
	position: relative;
	width: 100%;
}
.cpm-input-wrap .cpm-clear-btn {
	position: absolute;
	right: 6px;
	top: 50%;
	transform: translateY(-50%);
}
.cpm-input-wrap .cpm-input { padding-right: 30px; }
.cpm-hint {
	color: var(--cpm-muted);
	font-size: 12px;
	margin-top: 12px;
	margin-bottom: 6px;
}
.cpm-agent-list {
	display: grid;
	gap: .625rem;
	list-style: none;
	margin: .25rem 0 0;
	padding: 0;
}
.cpm-agent-item {
	min-inline-size: 0;
	padding: .875rem 1rem;
	border: 1px solid var(--cpm-border);
	border-radius: .875rem;
	background: var(--cpm-card-bg);
}
.cpm-agent-header, .cpm-agent-meta {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: .375rem .625rem;
}
.cpm-agent-name {
	min-inline-size: 0;
	margin: 0;
	font-size: .9375rem;
	font-weight: 600;
	line-height: 1.4;
	letter-spacing: -.015em;
	color: var(--cpm-text);
	overflow-wrap: anywhere;
}
.cpm-agent-meta {
	min-inline-size: 0;
	max-inline-size: 100%;
	margin-inline-start: auto;
	color: var(--cpm-muted);
	font-size: .6875rem;
	line-height: 1.5;
	font-variant-numeric: tabular-nums;
}
.cpm-agent-model {
	box-sizing: border-box;
	max-inline-size: 100%;
	padding: .125rem .4375rem;
	border-radius: .375rem;
	background: var(--cpm-pill-bg);
	color: var(--cpm-text-sub);
	overflow-wrap: anywhere;
}
.cpm-agent-description {
	margin-block: .4375rem 0;
	font-size: .8125rem;
	line-height: 1.55;
	color: var(--cpm-text-sub);
	overflow-wrap: anywhere;
}
.cpm-agent-description .cpm-smart-md { font-size: inherit; line-height: inherit; color: inherit; }
.cpm-agent-tools { display: grid; gap: .375rem; margin-block-start: .625rem; }
.cpm-agent-tool-group {
	display: flex;
	align-items: baseline;
	flex-wrap: wrap;
	gap: .375rem .75rem;
}
.cpm-agent-tool-source {
	flex: 0 1 13rem;
	min-inline-size: 0;
	font-size: .6875rem;
	line-height: 1.6;
	color: var(--cpm-muted);
	overflow-wrap: anywhere;
}
.cpm-agent-tool-list {
	display: flex;
	flex: 1 1 24rem;
	flex-wrap: wrap;
	flex-wrap: balance;
	gap: .25rem .375rem;
	min-inline-size: 0;
	list-style: none;
	margin: 0;
	padding: 0;
}
.cpm-agent-tool-list > li { min-inline-size: 0; max-inline-size: 100%; }
.cpm-agent-tool {
	display: block;
	padding: .125rem .375rem;
	border-radius: .3125rem;
	background: var(--cpm-pill-bg);
	font: .6875rem/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
	color: var(--cpm-text-sub);
	white-space: normal;
	overflow-wrap: anywhere;
}
.cpm-skill-list { margin-top: 4px; }
.cpm-skill-item {
	padding: 12px 2px;
	border-bottom: 1px solid var(--cpm-border);
}
.cpm-skill-item:last-child { border-bottom: none; }
.cpm-skill-name {
	font-size: 13.5px;
	font-weight: 700;
	color: var(--cpm-text);
}
.cpm-skill-desc {
	font-size: 12.5px;
	color: var(--cpm-muted);
	margin-top: 3px;
	line-height: 1.4;
}

/* Dialog & Toast */
.cpm-dialog {
	position: fixed;
	inset: 0;
	box-sizing: border-box;
	padding-block: 16px;
	padding-left: calc(var(--cpm-dialog-inset-left, 0px) + 16px);
	padding-right: calc(var(--cpm-dialog-inset-right, 0px) + 16px);
	background: rgba(15, 23, 42, 0.38);
	z-index: 10000;
	display: flex;
	align-items: center;
	align-items: safe center;
	justify-content: center;
	justify-content: safe center;
	overflow-y: auto;
	overscroll-behavior: contain;
	backdrop-filter: blur(8px) saturate(140%);
	-webkit-backdrop-filter: blur(8px) saturate(140%);
	animation: cpm-scrim-in 0.2s cubic-bezier(0.22, 1, 0.36, 1) both;
}
.cpm-dark .cpm-dialog {
	background: rgba(0, 0, 0, 0.62);
}
@keyframes cpm-scrim-in {
	from { opacity: 0; }
	to { opacity: 1; }
}
.cpm-dialog-box {
	background: var(--cpm-modal-bg);
	border: 1px solid rgba(15, 23, 42, 0.09);
	border-radius: var(--dsw-radius-lg, 18px);
	padding: 22px 24px;
	width: 440px;
	max-width: 100%;
	color: var(--cpm-text);
	box-shadow:
		0 24px 56px -12px rgba(15, 23, 42, 0.22),
		0 8px 20px -6px rgba(15, 23, 42, 0.1),
		inset 0 1px 0 rgba(255, 255, 255, 0.85);
	overscroll-behavior: contain;
	transform-origin: center 45%;
	animation: cpm-dialog-in 0.22s cubic-bezier(0.22, 1, 0.36, 1) both;
}
.cpm-dark .cpm-dialog-box {
	background: #222226;
	border: 1px solid rgba(255, 255, 255, 0.13);
	box-shadow:
		0 28px 64px -8px rgba(0, 0, 0, 0.72),
		0 0 0 1px rgba(255, 255, 255, 0.04),
		inset 0 1px 0 rgba(255, 255, 255, 0.09);
	color: #f4f4f5;
}
@keyframes cpm-dialog-in {
	from { opacity: 0; transform: translateY(6px) scale(0.975); }
	to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes cpm-dialog-fade {
	from { opacity: 0; }
	to { opacity: 1; }
}
.cpm-dialog-title {
	font-size: 1.0625rem;
	font-weight: 650;
	letter-spacing: -0.02em;
	line-height: 1.3;
	margin: 0 0 12px;
	color: var(--cpm-text);
	text-wrap: balance;
}
.cpm-field { margin-bottom: 12px; }
.cpm-field label {
	display: block;
	font-size: 12.5px;
	color: var(--cpm-muted);
	margin-bottom: 5px;
}
.cpm-input {
	width: 100%;
	background: var(--cpm-search-bg);
	border: 1px solid var(--cpm-border);
	border-radius: var(--dsw-radius-md, 12px);
	padding: 8px 10px;
	color: var(--cpm-text);
	font-size: 13.5px;
	outline: none;
}
/* Focus is one ring, drawn once: the border turns accent and a single soft
   halo sits just outside it. The accent ring used to be added on top of a
   default focus outline, which read as two concentric blue donuts around the
   field. The halo is translucent rather than a flat second blue line so the
   panel shows through it. */
.cpm-input:focus {
	border-color: var(--cpm-accent);
	outline: none;
	box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.18);
}
.cpm-dark .cpm-input:focus {
	border-color: var(--cpm-accent);
	box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.22);
}
.cpm-check {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 13px;
	color: var(--cpm-text);
	cursor: pointer;
}
.cpm-dialog-actions {
	display: flex;
	justify-content: flex-end;
	gap: 8px;
	margin-top: 18px;
}
.cpm-form-row {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin-bottom: 12px;
}
.cpm-form-row:last-child { margin-bottom: 0; }
.cpm-source-dialog-box {
	width: 460px;
	max-width: 100%;
	border-radius: var(--dsw-radius-lg, 20px);
	padding: 22px 24px 20px 24px;
	background-clip: padding-box;
	/* The preview grows with the detected list, and the confirm buttons must not
	   be pushed out of the viewport by a long one: cap the box and scroll it,
	   then keep the action row pinned to the bottom edge. */
	max-height: calc(100dvh - 32px);
	box-sizing: border-box;
	overflow-y: auto;
	overscroll-behavior: contain;
	scrollbar-width: thin;
	scrollbar-color: var(--cpm-scroll-thumb) transparent;
	transition:
		border-color 160ms cubic-bezier(0.22, 1, 0.36, 1),
		box-shadow 180ms cubic-bezier(0.22, 1, 0.36, 1);
}
.cpm-source-dialog-box.is-dragging {
	background: #ebf3ff;
	border-color: rgba(37, 99, 235, 0.22);
	box-shadow:
		0 0 0 4px rgba(37, 99, 235, 0.14),
		0 24px 56px -12px rgba(15, 23, 42, 0.22),
		0 8px 20px -6px rgba(15, 23, 42, 0.1);
}
.cpm-source-dialog-box .cpm-dialog-actions .cpm-btn {
	min-block-size: 34px;
	padding: 6px 16px;
	border-radius: 10px;
}
.cpm-source-dialog-box > .cpm-dialog-actions {
	position: sticky;
	bottom: -20px;
	margin-top: 18px;
	padding: 12px 0 20px;
	margin-bottom: -20px;
	background: var(--cpm-modal-bg);
}
.cpm-dark .cpm-source-dialog-box > .cpm-dialog-actions {
	background: #222226;
}
.cpm-dark .cpm-source-dialog-box {
	background: #222226;
	border: 1px solid rgba(255, 255, 255, 0.13);
	box-shadow:
		0 28px 64px -8px rgba(0, 0, 0, 0.72),
		0 0 0 1px rgba(255, 255, 255, 0.04),
		inset 0 1px 0 rgba(255, 255, 255, 0.09);
}
.cpm-dark .cpm-source-dialog-box.is-dragging {
	background: #172133;
	border-color: rgba(96, 165, 250, 0.26);
	box-shadow:
		0 0 0 4px rgba(59, 130, 246, 0.2),
		0 28px 64px -8px rgba(0, 0, 0, 0.72),
		0 0 0 1px rgba(255, 255, 255, 0.04);
}
	.cpm-upload-dialog {
		display: grid;
		gap: 16px;
		padding: 22px 24px 18px;
		box-sizing: border-box;
		max-height: calc(100dvh - 32px);
		overflow-y: auto;
	}
	.cpm-upload-header {
		display: flex;
		flex-direction: column;
		gap: 4px;
		margin: 0;
	}
	.cpm-upload-dialog .cpm-dialog-title,
	.cpm-upload-dialog .cpm-dialog-actions { margin: 0; }
	.cpm-upload-subtitle {
		margin: 0;
		font-size: 0.8125rem;
		line-height: 1.45;
		color: var(--cpm-muted);
		text-wrap: pretty;
	}
	/* Override sticky preview footer rules in upload phase so bottom padding is exact (18px). */
	.cpm-source-dialog-box.cpm-upload-dialog > .cpm-dialog-actions {
		position: static;
		bottom: auto;
		margin: 0;
		padding: 0;
		background: transparent;
		gap: 10px;
	}
	.cpm-upload-dialog .cpm-dropzone {
		width: 100%;
		min-width: 0;
		margin: 0;
		padding: 26px 20px 22px;
		gap: 10px;
		font: inherit;
		color: inherit;
		appearance: none;
		border-radius: 14px;
		corner-shape: var(--cpm-icon-corner-shape);
		border: 1.5px dashed rgba(15, 23, 42, 0.22);
		background: linear-gradient(180deg, rgba(248, 250, 252, 0.92) 0%, rgba(241, 245, 249, 0.78) 100%);
		box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9), inset 0 1px 3px rgba(15, 23, 42, 0.04);
		transition: border-color 0.18s ease, background 0.18s ease, box-shadow 0.2s ease, transform 0.12s cubic-bezier(0.2, 0.9, 0.3, 1);
	}
	.cpm-upload-dialog .cpm-dropzone > * { pointer-events: none; }
	.cpm-upload-dialog.is-dragging > :not(.cpm-source-drag-overlay) { pointer-events: none; }
	.cpm-dark .cpm-upload-dialog .cpm-dropzone {
		border-color: rgba(255, 255, 255, 0.24);
		background: linear-gradient(180deg, rgba(255, 255, 255, 0.05) 0%, rgba(255, 255, 255, 0.025) 100%);
		box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05), inset 0 2px 6px rgba(0, 0, 0, 0.22);
	}
	.cpm-upload-dialog .cpm-dropzone:not(:disabled):hover,
	.cpm-upload-dialog .cpm-dropzone:not(:disabled).is-active {
		border-color: var(--cpm-accent);
		background: rgba(37, 99, 235, 0.05);
		box-shadow: 0 8px 24px -10px rgba(37, 99, 235, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.9);
	}
	.cpm-dark .cpm-upload-dialog .cpm-dropzone:not(:disabled):hover,
	.cpm-dark .cpm-upload-dialog .cpm-dropzone:not(:disabled).is-active {
		border-color: var(--cpm-accent);
		background: rgba(59, 130, 246, 0.12);
		box-shadow: 0 10px 26px -10px rgba(59, 130, 246, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.08);
	}
	.cpm-upload-dialog .cpm-dropzone:not(:disabled):active {
		transform: scale(0.985);
		transition-duration: 90ms;
	}
	.cpm-upload-dialog .cpm-dropzone-icon { margin-bottom: 2px; }
	.cpm-upload-dialog .cpm-dropzone-title {
		font-size: 0.875rem;
		font-weight: 600;
		letter-spacing: -0.01em;
		line-height: 1.4;
	}
	.cpm-upload-dialog .cpm-dropzone-sub { line-height: 1.5; }
	/* The dropzone is the only control here that needs an outline of its own —
	   it has no border to light up. */
	.cpm-upload-dialog .cpm-dropzone:focus-visible {
		outline: 2px solid var(--cpm-accent);
		outline-offset: 3px;
	}
.cpm-dropzone {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 6px;
	padding: 18px 14px;
	margin-top: 12px;
	border: 1.5px dashed rgba(15, 23, 42, 0.18);
	border-radius: var(--dsw-radius-md, 14px);
	background: var(--cpm-search-bg);
	cursor: pointer;
	transition: border-color .15s ease, background .15s ease;
	text-align: center;
}
.cpm-dropzone:hover, .cpm-dropzone.is-active {
	border-color: var(--cpm-accent);
	background: rgba(37, 99, 235, 0.04);
}
.cpm-dark .cpm-dropzone:hover, .cpm-dark .cpm-dropzone.is-active {
	background: rgba(59, 130, 246, 0.08);
}
/* :hover still matches a disabled button, so the busy upload would otherwise
   keep the accent border and the lift, promising a click it no longer takes.
   The dark hover rule carries one more class, so it needs its own. */
.cpm-dropzone:disabled,
.cpm-dark .cpm-dropzone:disabled {
	cursor: wait;
	border-color: var(--cpm-border);
	background: var(--cpm-search-bg);
	box-shadow: none;
}
.cpm-dropzone:disabled .cpm-dropzone-icon,
.cpm-dark .cpm-dropzone:disabled .cpm-dropzone-icon { color: var(--cpm-accent); transform: none; }
.cpm-dropzone-icon {
	color: var(--cpm-muted);
	display: flex;
	align-items: center;
	justify-content: center;
	transition: color .15s ease, transform .15s ease;
}
.cpm-dropzone:hover .cpm-dropzone-icon, .cpm-dropzone.is-active .cpm-dropzone-icon {
	color: var(--cpm-accent);
	transform: translateY(-2px);
}
.cpm-dropzone-title {
	font-size: 13px;
	font-weight: 600;
	color: var(--cpm-text);
}
.cpm-dropzone-sub {
	font-size: 11.5px;
	color: var(--cpm-muted);
}
.cpm-dropzone-formats {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: center;
	gap: 6px;
	margin-top: 2px;
}
.cpm-dropzone-format {
	display: inline-flex;
	align-items: center;
	padding: 2px 8px;
	border-radius: 6px;
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 0.6875rem;
	line-height: 1.5;
	font-weight: 500;
	color: var(--cpm-text-sub);
	background: rgba(255, 255, 255, 0.88);
	border: 1px solid rgba(15, 23, 42, 0.1);
	box-shadow: 0 1px 1px rgba(15, 23, 42, 0.04);
}
.cpm-dark .cpm-dropzone-format {
	background: rgba(255, 255, 255, 0.07);
	border-color: rgba(255, 255, 255, 0.12);
	color: #d4d4d8;
	box-shadow: none;
}
.cpm-upload-progress-wrap {
	display: flex;
	flex-direction: column;
	gap: 6px;
	width: 100%;
	max-width: 268px;
	margin-top: 4px;
}
.cpm-upload-progress-meta {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
	font-size: 0.75rem;
	line-height: 1.4;
	color: var(--cpm-text-sub);
	font-variant-numeric: tabular-nums;
}
.cpm-upload-progress {
	appearance: none;
	-webkit-appearance: none;
	-moz-appearance: none;
	display: block;
	width: 100%;
	height: 6px;
	border: 0 solid;
	--progress-bar-radius: 999px;
	--progress-bar-indeterminate-size: 32%;
	--progress-bar-indeterminate-animation-duration: 1.4s;
	border-radius: var(--progress-bar-radius);
	background: rgba(15, 23, 42, 0.1);
	overflow: clip;
	container-type: inline-size;
}
.cpm-dark .cpm-upload-progress {
	background: rgba(255, 255, 255, 0.12);
}
.cpm-upload-progress:dir(rtl) {
	--progress-bar-indeterminate-animation: progress-bar-indeterminate var(--progress-bar-indeterminate-animation-duration) infinite linear reverse;
}
.cpm-upload-progress:indeterminate {
	--progress-bar-animation: var(--progress-bar-indeterminate-animation, progress-bar-indeterminate var(--progress-bar-indeterminate-animation-duration) infinite linear);
}
.cpm-upload-progress::-webkit-progress-bar {
	background: transparent;
}
.cpm-upload-progress::-webkit-progress-value {
	background: var(--cpm-accent);
	border-radius: var(--progress-bar-radius);
	transition: inline-size 180ms cubic-bezier(0.22, 1, 0.36, 1);
	animation: var(--progress-bar-animation, revert-rule);
}
.cpm-upload-progress::-moz-progress-bar {
	background: var(--cpm-accent);
	border-radius: var(--progress-bar-radius);
	transition: inline-size 180ms cubic-bezier(0.22, 1, 0.36, 1);
	animation: var(--progress-bar-animation, revert-rule);
}
@keyframes progress-bar-indeterminate {
	from, to {
		inline-size: var(--progress-bar-indeterminate-size);
		margin-right: auto;
	}
	from { translate: -100%; }
	to { translate: 100cqi; }
}
.cpm-upload-status {
	margin-top: 8px;
	font-size: 0.75rem;
	line-height: 1.45;
	color: var(--cpm-muted);
	text-align: center;
	min-height: 18px;
}
.cpm-upload-inline-progress {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin: 12px 0 4px;
}
.cpm-source-drag-overlay {
	position: absolute;
	inset: 0;
	box-sizing: border-box;
	border-radius: calc(var(--dsw-radius-lg, 20px) - 1px);
	border: 2px dashed rgba(37, 99, 235, 0.68);
	background: linear-gradient(180deg, #eff6ff 0%, #e7f0ff 100%);
	box-shadow:
		inset 0 1px 0 rgba(255, 255, 255, 0.9),
		inset 0 0 32px rgba(37, 99, 235, 0.06);
	z-index: 20;
	pointer-events: none;
	opacity: 0;
	visibility: hidden;
	transition:
		opacity 160ms cubic-bezier(0.22, 1, 0.36, 1),
		visibility 0s linear 160ms;
}
.cpm-source-drag-overlay.is-visible {
	opacity: 1;
	visibility: visible;
	transition:
		opacity 150ms cubic-bezier(0.22, 1, 0.36, 1),
		visibility 0s linear 0s;
}
.cpm-dark .cpm-source-drag-overlay {
	border-color: rgba(96, 165, 250, 0.74);
	background: linear-gradient(180deg, #1b253a 0%, #151f31 100%);
	box-shadow:
		inset 0 1px 0 rgba(147, 197, 253, 0.16),
		inset 0 0 32px rgba(59, 130, 246, 0.12);
}
.cpm-source-drag-content > * {
	pointer-events: none;
}
.cpm-source-drag-content {
	position: absolute;
	/* Fallback top offset aligned to idle .cpm-dropzone-icon inside .cpm-upload-dialog. */
	inset-block-start: 110px;
	inset-inline: 24px;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: flex-start;
	gap: 10px;
	text-align: center;
	z-index: 21;
	pointer-events: none;
	opacity: 0;
	visibility: hidden;
	transform: scale(0.96);
	transition:
		opacity 150ms cubic-bezier(0.22, 1, 0.36, 1),
		transform 220ms cubic-bezier(0.22, 1, 0.36, 1),
		visibility 0s linear 160ms;
}
.cpm-upload-dialog.is-dragging .cpm-source-drag-content,
.cpm-source-drag-content.is-visible {
	opacity: 1;
	visibility: visible;
	transform: scale(1);
	transition:
		opacity 150ms cubic-bezier(0.22, 1, 0.36, 1),
		transform 220ms cubic-bezier(0.22, 1, 0.36, 1),
		visibility 0s linear 0s;
}
.cpm-source-drag-content .cpm-dropzone-icon {
	color: var(--cpm-accent);
	margin-bottom: 2px;
	transform: translateY(3px) scale(0.92);
	transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
.cpm-upload-dialog.is-dragging .cpm-source-drag-content .cpm-dropzone-icon,
.cpm-source-drag-content.is-visible .cpm-dropzone-icon {
	transform: translateY(0) scale(1);
}
.cpm-dark .cpm-source-drag-content .cpm-dropzone-icon {
	color: #93c5fd;
}
.cpm-source-drag-title {
	font-size: 0.9375rem;
	font-weight: 650;
	letter-spacing: -0.01em;
	line-height: 1.4;
	color: var(--cpm-text);
}
@supports (anchor-name: --cpm-upload-icon) {
	.cpm-upload-dialog {
		anchor-scope: --cpm-upload-icon;
	}
	.cpm-upload-dialog .cpm-dropzone > .cpm-dropzone-icon {
		anchor-name: --cpm-upload-icon;
	}
	.cpm-upload-dialog .cpm-source-drag-content {
		inset-block-start: anchor(--cpm-upload-icon top);
	}
}
.cpm-local-preview-card {
	display: flex;
	align-items: flex-start;
	gap: 14px;
	padding: 14px 16px;
	border-radius: var(--dsw-radius-md, 12px);
	background: var(--cpm-search-bg);
	border: 1px solid var(--cpm-border);
	margin: 12px 0 16px 0;
}
.cpm-local-preview-card .cpm-card-pill {
	margin-left: 0;
}
.cpm-dup-title {
	margin: 0;
	font-size: 16px;
	font-weight: 650;
	letter-spacing: -0.015em;
	color: var(--cpm-text);
}
.cpm-dup-body {
	display: flex;
	flex-direction: column;
	gap: 14px;
	margin: 16px 0 20px;
}
.cpm-dup-identity {
	display: flex;
	align-items: center;
	gap: 12px;
	padding-top: 14px;
	border-top: 1px solid var(--cpm-border);
}
.cpm-dup-name {
	font-size: 15px;
	font-weight: 650;
	color: var(--cpm-text);
	letter-spacing: -0.01em;
	line-height: 1.3;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.cpm-dup-compare {
	display: grid;
	grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
	align-items: center;
	gap: 14px;
	padding: 14px 16px;
	border-radius: 12px;
	background: var(--cpm-dup-surface);
	border: 1px solid var(--cpm-dup-border);
}
.cpm-dup-ver-col {
	display: flex;
	flex-direction: column;
	gap: 3px;
	min-width: 0;
}
.cpm-dup-ver-label {
	font-size: 12px;
	font-weight: 500;
	color: var(--cpm-muted);
	line-height: 1.3;
}
.cpm-dup-ver-value {
	font-size: 16px;
	font-weight: 650;
	color: var(--cpm-text);
	font-variant-numeric: tabular-nums;
	letter-spacing: -0.01em;
	line-height: 1.3;
}
.cpm-dup-ver-value.is-new {
	color: var(--cpm-dup-new-text);
}
.cpm-dup-ver-sub {
	font-size: 12px;
	color: var(--cpm-muted);
	font-variant-numeric: tabular-nums;
	line-height: 1.3;
}
.cpm-dup-arrow {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	color: var(--cpm-muted);
	opacity: 0.65;
	flex-shrink: 0;
}
.cpm-dup-multi-lead {
	font-size: 13px;
	font-weight: 500;
	color: var(--cpm-text-sub);
	line-height: 1.45;
	padding-top: 14px;
	border-top: 1px solid var(--cpm-border);
}
.cpm-local-dup-list {
	list-style: none;
	margin: 0;
	padding: 4px 12px;
	max-height: 180px;
	overflow-y: auto;
	background: var(--cpm-dup-surface);
	border: 1px solid var(--cpm-dup-border);
	border-radius: 12px;
	display: flex;
	flex-direction: column;
}
.cpm-local-dup-item {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
	padding: 9px 2px;
	font-size: 12.5px;
}
.cpm-local-dup-item:not(:last-child) {
	border-bottom: 1px solid var(--cpm-border);
}
.cpm-local-dup-item-name {
	font-weight: 600;
	color: var(--cpm-text);
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.cpm-local-dup-item-vers {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	flex-shrink: 0;
	font-size: 12px;
	font-variant-numeric: tabular-nums;
	color: var(--cpm-muted);
}
.cpm-local-dup-item-new {
	font-weight: 600;
	color: var(--cpm-dup-new-text);
}

.cpm-source-header {
	margin-bottom: 16px;
}
.cpm-source-header-title {
	font-size: 16px;
	font-weight: 700;
	color: var(--cpm-text);
	letter-spacing: -0.01em;
}
.cpm-source-meta-row {
	display: flex;
	align-items: center;
	gap: 7px;
	margin-top: 6px;
	font-size: 12px;
	color: var(--cpm-muted);
	flex-wrap: wrap;
}
.cpm-source-live-dot {
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: #10b981;
	box-shadow: 0 0 6px rgba(16, 185, 129, 0.6);
	flex-shrink: 0;
}
.cpm-source-repo-text {
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-weight: 600;
	color: var(--cpm-text);
	font-size: 12.5px;
	display: inline-flex;
	align-items: center;
	gap: 4px;
	opacity: 0.92;
}
.cpm-source-meta-sep {
	opacity: 0.35;
}
.cpm-source-count-text {
	color: var(--cpm-muted);
	font-size: 12px;
}
.cpm-source-prompt-label {
	font-size: 12.5px;
	color: var(--cpm-muted);
	margin-bottom: 10px;
	display: block;
}

/* ── upload preview: one frame for every kind ─────────────────────────── */
.cpm-detect-header {
	margin-bottom: 14px;
}
.cpm-detect-hint {
	margin-top: 5px;
	font-size: 12px;
	line-height: 1.5;
	color: var(--cpm-muted);
}
/* The well is the scroll container, so a 40-plugin market keeps the dialog
   inside the viewport and the confirm buttons always in reach. */
.cpm-detect-well {
	border: 1px solid var(--cpm-border);
	border-radius: 12px;
	background: var(--cpm-modal-bg);
	overflow: hidden;
	margin: 0 0 18px;
}
/* In dark mode the dialog surface is lifted off the page; the list sits on the
   page colour instead so it reads as a well, not a card on a card. */
.cpm-dark .cpm-detect-well {
	background: #151517;
}
.cpm-detect-summary {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 9px 12px;
	border-bottom: 1px solid var(--cpm-border);
	font-size: 12px;
	color: var(--cpm-muted);
}
.cpm-detect-count {
	font-weight: 650;
	color: var(--cpm-text);
	font-variant-numeric: tabular-nums;
}
.cpm-detect-sep {
	width: 3px;
	height: 3px;
	border-radius: 50%;
	background: currentColor;
	opacity: 0.4;
}
.cpm-detect-source {
	opacity: 0.85;
}
.cpm-detect-list {
	list-style: none;
	margin: 0;
	padding: 4px;
	max-height: 208px;
	overflow-y: auto;
	overscroll-behavior: contain;
	scrollbar-width: thin;
	scrollbar-color: var(--cpm-scroll-thumb) transparent;
}
/* Same three-step fade the popover body already uses, so one scroll affordance
   looks and behaves the same everywhere in the panel. */
.cpm-detect-list.mask-bottom {
	mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 24px), rgba(0,0,0,0.76) calc(100% - 14px), rgba(0,0,0,0.28) calc(100% - 6px), transparent 100%);
	-webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 24px), rgba(0,0,0,0.76) calc(100% - 14px), rgba(0,0,0,0.28) calc(100% - 6px), transparent 100%);
}
.cpm-detect-list.mask-top {
	mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.28) 6px, rgba(0,0,0,0.76) 14px, #000 24px, #000 100%);
	-webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.28) 6px, rgba(0,0,0,0.76) 14px, #000 24px, #000 100%);
}
.cpm-detect-list.mask-both {
	mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.28) 6px, rgba(0,0,0,0.76) 14px, #000 24px, #000 calc(100% - 24px), rgba(0,0,0,0.76) calc(100% - 14px), rgba(0,0,0,0.28) calc(100% - 6px), transparent 100%);
	-webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.28) 6px, rgba(0,0,0,0.76) 14px, #000 24px, #000 calc(100% - 24px), rgba(0,0,0,0.76) calc(100% - 14px), rgba(0,0,0,0.28) calc(100% - 6px), transparent 100%);
}
.cpm-detect-list::-webkit-scrollbar {
	width: 10px;
}
.cpm-detect-list::-webkit-scrollbar-track {
	background: transparent;
}
.cpm-detect-list::-webkit-scrollbar-thumb {
	border: 3px solid transparent;
	border-radius: 999px;
	background-clip: content-box;
	background-color: var(--cpm-scroll-thumb);
}
.cpm-detect-list::-webkit-scrollbar-thumb:hover {
	background-color: var(--cpm-scroll-thumb-hover);
}
.cpm-detect-list:focus-visible {
	outline: 2px solid var(--cpm-accent);
	outline-offset: -2px;
}
.cpm-detect-single {
	display: flex;
	align-items: center;
	gap: 12px;
	padding: 13px 14px;
	margin: 0 0 18px;
	border: 1px solid var(--cpm-border);
	border-radius: 12px;
	background: var(--cpm-modal-bg);
}
.cpm-dark .cpm-detect-single {
	background: #151517;
}
.cpm-detect-single .cpm-card-icon {
	--cpm-icon-size: 34px;
	--cpm-icon-radius: 9px;
}
.cpm-detect-row {
	display: flex;
	align-items: center;
	gap: 10px;
	padding: 8px;
	border-radius: 9px;
}
.cpm-detect-row + .cpm-detect-row {
	margin-top: 2px;
}
.cpm-detect-row .cpm-card-icon {
	--cpm-icon-size: 30px;
	--cpm-icon-radius: 8px;
}
.cpm-detect-body {
	flex: 1;
	min-width: 0;
}
.cpm-detect-name-row {
	display: flex;
	align-items: center;
	gap: 7px;
	min-width: 0;
}
.cpm-detect-name {
	font-size: 13px;
	font-weight: 620;
	color: var(--cpm-text);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	min-width: 0;
}
.cpm-detect-single .cpm-detect-name {
	flex: 0 1 auto;
}
.cpm-detect-desc {
	font-size: 11.5px;
	line-height: 1.45;
	color: var(--cpm-muted);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	margin-top: 1px;
}
.cpm-detect-empty {
	padding: 22px 12px;
	text-align: center;
	font-size: 12px;
	color: var(--cpm-muted);
}
.cpm-detect-meta {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin-top: 6px;
	font-size: 11px;
	color: var(--cpm-muted);
}
.cpm-detect-meta > span + span::before {
	content: "· ";
	opacity: 0.5;
}
.cpm-detect-flag {
	flex-shrink: 0;
	display: inline-flex;
	align-items: center;
	font-size: 10.5px;
	font-weight: 600;
	line-height: 1.25;
	padding: 2px 7.5px;
	border-radius: 999px;
	background: rgba(217, 119, 6, 0.12);
	border: 1px solid rgba(217, 119, 6, 0.35);
	color: #b45309;
	letter-spacing: 0.01em;
}
.cpm-detect-row .cpm-detect-flag {
	margin-left: auto;
}
.cpm-dark .cpm-detect-flag {
	color: #fbbf24;
}
.cpm-detect-flag-muted {
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
	background: rgba(15, 23, 42, 0.045);
	border-color: rgba(15, 23, 42, 0.11);
	color: var(--cpm-muted);
	font-variant-numeric: tabular-nums;
	box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.65);
}
.cpm-dark .cpm-detect-flag-muted {
	background: rgba(255, 255, 255, 0.065);
	border-color: rgba(255, 255, 255, 0.13);
	color: #a1a1aa;
	box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
}
.cpm-sr-only {
	position: absolute;
	width: 1px;
	height: 1px;
	padding: 0;
	margin: -1px;
	overflow: hidden;
	clip-path: inset(50%);
	white-space: nowrap;
	border: 0;
}
.cpm-radio-fieldset {
	border: 0;
	padding: 0;
	margin: 0 0 18px;
	min-width: 0;
}
.cpm-radio-fieldset > legend {
	padding: 0;
	width: 100%;
}
.cpm-radio-group {
	display: flex;
	flex-direction: column;
	gap: 8px;
	margin-bottom: 18px;
}
.cpm-radio-fieldset .cpm-radio-group {
	margin-bottom: 0;
}
.cpm-radio-card {
	display: flex;
	align-items: flex-start;
	gap: 11px;
	padding: 12px 14px;
	border-radius: 11px;
	background: var(--cpm-search-bg);
	border: 1.5px solid var(--cpm-border);
	cursor: pointer;
	transition: background-color 0.18s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.18s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.18s cubic-bezier(0.16, 1, 0.3, 1);
	user-select: none;
	position: relative;
}
.cpm-radio-card:hover {
	background: var(--cpm-tab-hover);
	border-color: rgba(59, 130, 246, 0.42);
}
.cpm-radio-card:is(.is-selected, :has(> input:checked)) {
	background: linear-gradient(180deg, rgba(59, 130, 246, 0.065) 0%, rgba(59, 130, 246, 0.025) 100%);
	border-color: var(--cpm-accent, #3b82f6);
	box-shadow: 0 0 0 1px rgba(59, 130, 246, 0.28), 0 6px 16px -4px rgba(59, 130, 246, 0.14);
}
.cpm-dark .cpm-radio-card:is(.is-selected, :has(> input:checked)) {
	background: linear-gradient(180deg, rgba(59, 130, 246, 0.13) 0%, rgba(59, 130, 246, 0.06) 100%);
	box-shadow: 0 0 0 1px rgba(96, 165, 250, 0.34), 0 8px 20px -6px rgba(0, 0, 0, 0.45);
}
.cpm-radio-card:has(> input:focus-visible) {
	outline: 2px solid var(--cpm-accent, #3b82f6);
	outline-offset: 2px;
}
.cpm-radio-card > .cpm-custom-radio,
.cpm-custom-radio > .cpm-custom-radio-inner {
	border-radius: 50%;
	corner-shape: initial;
}
.cpm-custom-radio {
	width: 17px;
	height: 17px;
	border: 1.5px solid var(--cpm-border);
	display: flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	margin-top: 2px;
	transition: border-color 0.15s ease, background-color 0.15s ease;
	background: transparent;
}
.cpm-custom-radio.checked,
.cpm-radio-card:has(> input:checked) .cpm-custom-radio {
	border-color: var(--cpm-accent, #3b82f6);
	background: var(--cpm-accent, #3b82f6);
}
.cpm-custom-radio-inner {
	width: 5px;
	height: 5px;
	background: #ffffff;
	transform: scale(0);
	transition: transform 0.15s cubic-bezier(0.34, 1.56, 0.64, 1);
}
.cpm-custom-radio.checked .cpm-custom-radio-inner,
.cpm-radio-card:has(> input:checked) .cpm-custom-radio-inner {
	transform: scale(1);
}
.cpm-radio-card-content {
	flex: 1;
	min-width: 0;
}
.cpm-radio-card-header {
	display: flex;
	align-items: center;
	gap: 6px;
	min-width: 0;
}
.cpm-radio-card-title {
	font-size: 13px;
	font-weight: 600;
	color: var(--cpm-text);
	line-height: 1.4;
}
.cpm-conflict-pill {
	margin-left: auto;
	flex-shrink: 0;
	font-size: 10.5px;
	font-weight: 600;
	line-height: 1.25;
	padding: 2px 7px;
	border-radius: 999px;
	background: rgba(245, 158, 11, 0.12);
	border: 1px solid rgba(245, 158, 11, 0.32);
	color: #b45309;
	font-variant-numeric: tabular-nums;
}
.cpm-dark .cpm-conflict-pill {
	background: rgba(245, 158, 11, 0.16);
	border-color: rgba(251, 191, 36, 0.32);
	color: #fbbf24;
}
.cpm-radio-rec-badge {
	font-size: 10px;
	font-weight: 700;
	padding: 1px 5px;
	border-radius: 4px;
	background: rgba(59, 130, 246, 0.12);
	color: #3b82f6;
	letter-spacing: 0.3px;
}
.cpm-radio-card-desc {
	font-size: 12px;
	color: var(--cpm-muted);
	margin-top: 3px;
	line-height: 1.45;
}
.cpm-tag-preview {
	display: inline-flex;
	align-items: center;
	padding: 1px 8px;
	border-radius: 6px;
	background: var(--cpm-pill-bg);
	border: 1px solid var(--cpm-pill-border);
	font-weight: 600;
	color: var(--cpm-text);
	margin-left: 5px;
	font-size: 11.5px;
	line-height: 1.45;
}
.cpm-source-custom-input {
	margin-top: 8px;
	border-radius: 8px;
	padding: 7px 11px;
	background: var(--cpm-bg);
	font-size: 13px;
	transition: border-color .15s ease, box-shadow .15s ease;
}
.cpm-source-custom-input:focus {
	border-color: var(--cpm-accent, #3b82f6);
	outline: none;
	box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.15);
}
.cpm-radio {
	display: flex;
	align-items: flex-start;
	gap: 8px;
	padding: 8px 10px;
	border: 1px solid var(--cpm-border);
	border-radius: 8px;
	cursor: pointer;
	font-size: 13px;
	color: var(--cpm-text);
	transition: border-color .15s ease, background .15s ease;
}
.cpm-radio.selected {
	border-color: var(--cpm-accent);
	background: var(--cpm-tab-hover);
}

/* Install Dialog */
.cpm-install-dialog {
	width: 440px;
	padding: 22px 24px;
	border-radius: var(--dsw-radius-lg, 16px);
}
.cpm-install-dialog-header {
	display: flex;
	align-items: center;
	gap: 14px;
	margin-bottom: 12px;
}
.cpm-install-dialog-header .cpm-card-icon {
	--cpm-icon-size: 44px;
	--cpm-icon-radius: 12px;
}
.cpm-install-dialog-header-info {
	flex: 1;
	min-width: 0;
}
.cpm-install-dialog-title {
	font-size: 16px;
	font-weight: 700;
	color: var(--cpm-text);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
	line-height: 1.3;
}
.cpm-install-dialog-sub {
	font-size: 12px;
	color: var(--cpm-muted);
	margin-top: 2px;
}
.cpm-install-desc {
	font-size: 13px;
	line-height: 1.55;
	color: var(--cpm-text-sub);
	margin-bottom: 6px;
	word-break: break-word;
}

/* ────────────────────────────── MCP Connector Modal Styles (Refined) ────────────────────────────── */
.cpm-mcp-modal {
	box-sizing: border-box;
	width: 540px;
	max-width: 100%;
	border-radius: var(--dsw-radius-lg, 16px);
	background: #ffffff;
	border: 1px solid rgba(0, 0, 0, 0.08);
	box-shadow: 0 20px 50px rgba(0, 0, 0, 0.16), 0 4px 16px rgba(0, 0, 0, 0.06);
	padding: 0;
	overflow: visible;
	overscroll-behavior: contain;
	transform-origin: center 45%;
	animation: cpm-dialog-in 0.22s cubic-bezier(0.22, 1, 0.36, 1) both;
	color: #18181b;
	display: flex;
	flex-direction: column;
	position: relative;
}
.cpm-dark .cpm-mcp-modal {
	background: #202023;
	border: 1px solid rgba(255, 255, 255, 0.12);
	box-shadow: 0 24px 64px rgba(0, 0, 0, 0.7);
	color: #f4f4f5;
}
.cpm-mcp-close-top {
	position: absolute;
	top: 3px;
	right: 4px;
	background: transparent;
	border: none;
	color: var(--cpm-muted);
	cursor: pointer;
	padding: 3px;
	border-radius: 8px;
	display: flex;
	align-items: center;
	justify-content: center;
	transition: all 0.15s ease;
	z-index: 20;
}
.cpm-mcp-close-top:hover {
	color: var(--cpm-text);
	background: var(--cpm-tab-hover);
}
.cpm-status-btn:hover {
	filter: brightness(1.12);
	box-shadow: 0 0 0 1px rgba(245, 158, 11, 0.35);
}
.cpm-mcp-body {
	container-type: inline-size;
	padding: 18px 22px 16px 22px;
	display: flex;
	flex-direction: column;
	gap: 12px;
	overflow: visible;
}
.cpm-mcp-command-review {
	white-space: pre-wrap;
	overflow-wrap: anywhere;
	max-height: 30vh;
	overflow-y: auto;
	text-align: left;
	font-size: 12px;
}
.cpm-mcp-row {
	display: grid;
	grid-template-columns: 120px minmax(0, 1fr);
	gap: 16px;
	align-items: flex-start;
}
.cpm-mcp-row-top {
	align-items: flex-start;
}
.cpm-mcp-label {
	font-size: 13px;
	font-weight: 500;
	color: #27272a;
	height: 34px;
	display: flex;
	align-items: center;
}
.cpm-dark .cpm-mcp-label {
	color: #f4f4f5;
}
.cpm-mcp-control {
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 8px;
}
@container (max-width: 435px) {
	.cpm-mcp-row {
		grid-template-columns: minmax(0, 1fr);
		gap: 6px;
	}
	.cpm-mcp-label {
		height: auto;
		line-height: 1.4;
	}
}
.cpm-mcp-input {
	width: 100%;
	min-width: 0;
	height: 34px;
	background: #ffffff;
	border: 1px solid rgba(0, 0, 0, 0.12);
	border-radius: 8px;
	padding: 0 10px;
	color: #18181b;
	font-size: 13px;
	font-family: inherit;
	outline: none;
	box-sizing: border-box;
	transition: all 0.15s ease;
}
.cpm-mcp-input::placeholder {
	color: var(--cpm-muted);
	opacity: 1;
}
/* Mask the native spinner's paint only. Both 15px-wide hit targets stay intact. */
@supports (mask: linear-gradient(black, black) center / contain no-repeat) {
	.cpm-mcp-input[type="number"]::-webkit-inner-spin-button {
		-webkit-appearance: none;
		width: 15px;
		height: 17px;
		margin: 0;
		cursor: pointer;
		background: var(--cpm-muted);
		mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 15 17'%3E%3Cpath d='M5 6.5 7.5 4 10 6.5 M5 10.5 7.5 13 10 10.5' stroke='black' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round' fill='none'/%3E%3C/svg%3E") center / contain no-repeat;
	}
	.cpm-mcp-input[data-step-hover="up"]::-webkit-inner-spin-button:hover {
		background: linear-gradient(var(--cpm-text) 50%, var(--cpm-muted) 50%);
	}
	.cpm-mcp-input[data-step-hover="down"]::-webkit-inner-spin-button:hover {
		background: linear-gradient(var(--cpm-muted) 50%, var(--cpm-text) 50%);
	}
}
.cpm-mcp-input:focus {
	border-color: #2563eb;
	box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.2);
}
.cpm-mcp-input::-ms-reveal,
.cpm-mcp-input::-ms-clear,
.cpm-mcp-input::-webkit-credentials-auto-fill-button {
	display: none !important;
	width: 0 !important;
	height: 0 !important;
	visibility: hidden !important;
	pointer-events: none !important;
}
.cpm-dark .cpm-mcp-input {
	background: #18181b;
	border: 1px solid rgba(255, 255, 255, 0.12);
	color: #f4f4f5;
}
.cpm-dark .cpm-mcp-input:focus {
	border-color: #3b82f6;
	box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25);
}
.cpm-mcp-input.is-invalid {
	border-color: #ef4444 !important;
}
.cpm-mcp-input.is-invalid:focus {
	border-color: #ef4444 !important;
	box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.2) !important;
}
.cpm-dark .cpm-mcp-input.is-invalid {
	border-color: #f87171 !important;
}
.cpm-dark .cpm-mcp-input.is-invalid:focus {
	border-color: #f87171 !important;
	box-shadow: 0 0 0 2px rgba(248, 113, 113, 0.25) !important;
}
.cpm-mcp-field-error-wrapper {
	display: grid;
	grid-template-rows: 0fr;
	opacity: 0;
	transition: grid-template-rows 0.18s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.15s ease, margin-top 0.18s ease;
	margin-top: 0;
	overflow: hidden;
}
.cpm-mcp-field-error-wrapper.is-visible {
	grid-template-rows: 1fr;
	opacity: 1;
	margin-top: 4px;
}
.cpm-mcp-field-error-inner {
	min-height: 0;
	display: flex;
	align-items: center;
	gap: 5px;
	font-size: 12px;
	line-height: 1.35;
	color: #ef4444;
}
.cpm-dark .cpm-mcp-field-error-inner {
	color: #f87171;
}
.cpm-mcp-list-item {
	display: flex;
	align-items: center;
	gap: 8px;
	width: 100%;
}
.cpm-mcp-kv {
	display: grid;
	grid-template-columns: minmax(0, 44fr) minmax(0, 56fr) auto;
}
.cpm-mcp-inline-error {
	grid-column: 1 / -1;
	font-size: 13px;
	line-height: 1.4;
	color: #b91c1c;
}
.cpm-dark .cpm-mcp-inline-error {
	color: #fca5a5;
}
.cpm-mcp-pw-wrap {
	position: relative;
	flex: 1;
	display: flex;
	align-items: center;
}
.cpm-mcp-pw-wrap:has(> .cpm-mcp-pw-btn) > .cpm-mcp-input {
	padding-right: 32px;
}
.cpm-mcp-pw-btn {
	position: absolute;
	right: 6px;
	background: transparent;
	border: none;
	color: var(--cpm-muted);
	cursor: pointer;
	padding: 4px 6px;
	display: flex;
	align-items: center;
	justify-content: center;
	border-radius: 4px;
	transition: all 0.15s ease;
}
.cpm-mcp-pw-btn:hover {
	color: var(--cpm-text);
	background: var(--cpm-tab-hover);
}
.cpm-mcp-del-btn {
	background: transparent;
	border: none;
	color: var(--cpm-muted);
	cursor: pointer;
	padding: 6px;
	border-radius: 8px;
	display: flex;
	align-items: center;
	justify-content: center;
	transition: all 0.15s ease;
}
.cpm-mcp-del-btn:hover {
	color: #ef4444;
	background: rgba(239, 68, 68, 0.1);
}
.cpm-mcp-add-btn {
	box-sizing: border-box;
	display: inline-flex;
	align-items: center;
	gap: 6px;
	background: var(--cpm-btn-secondary-bg);
	border: 1px solid var(--cpm-border);
	border-radius: 8px;
	min-height: 32px;
	padding: 4px 8px;
	color: var(--cpm-btn-secondary-text);
	font-family: inherit;
	font-size: 13px;
	font-weight: 500;
	cursor: pointer;
	width: 100%;
	justify-content: center;
	transition: background-color 0.15s ease;
}
.cpm-mcp-arg-actions {
	display: grid;
	grid-auto-flow: column;
	grid-auto-columns: minmax(0, 1fr);
}
.cpm-mcp-arg-actions .cpm-mcp-add-btn:not(:last-child) {
	border-start-end-radius: 0;
	border-end-end-radius: 0;
	border-inline-end: 0;
}
.cpm-mcp-arg-actions .cpm-mcp-add-btn:not(:first-child) {
	border-start-start-radius: 0;
	border-end-start-radius: 0;
}
.cpm-mcp-add-btn:enabled:hover {
	background: var(--cpm-btn-secondary-hover);
}
.cpm-mcp-add-btn:enabled:active {
	background: color-mix(in srgb, currentColor 16%, transparent);
}
.cpm-mcp-add-btn:focus-visible {
	outline: 2px solid var(--cpm-accent);
	outline-offset: -2px;
}
.cpm-mcp-add-btn:disabled {
	color: var(--cpm-muted);
	cursor: not-allowed;
}

/* Inline browser sign-in progress, shown inside the connector dialog body. */
.cpm-oauth-pending {
	display: flex;
	align-items: flex-start;
	gap: 11px;
	padding: 12px 14px;
	border-radius: 12px;
	background: rgba(0, 0, 0, 0.032);
	border: 1px solid rgba(0, 0, 0, 0.07);
	animation: cpm-oauth-card-in 0.18s cubic-bezier(0.16, 1, 0.3, 1);
}
.cpm-dark .cpm-oauth-pending {
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid rgba(255, 255, 255, 0.09);
}
@keyframes cpm-oauth-card-in {
	from { opacity: 0; transform: translateY(-3px); }
	to { opacity: 1; transform: none; }
}
.cpm-oauth-pending-body {
	min-width: 0;
	flex: 1;
	display: flex;
	flex-direction: column;
	gap: 3px;
}
.cpm-oauth-pending-title {
	font-size: 13px;
	font-weight: 600;
	line-height: 1.35;
	color: var(--cpm-text);
}
.cpm-oauth-pending-text {
	font-size: 12.5px;
	line-height: 1.45;
	color: var(--cpm-muted);
	word-break: break-word;
}
.cpm-oauth-pending-actions {
	display: flex;
	align-items: center;
	gap: 10px;
	margin-top: 6px;
}
.cpm-oauth-link {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	font-size: 12.5px;
	font-weight: 500;
	color: var(--cpm-accent);
	text-decoration: none;
	border-radius: 6px;
	padding: 3px 6px;
	margin-left: -6px;
	transition: background 0.15s ease;
}
.cpm-oauth-link:hover {
	background: var(--cpm-tab-hover);
	text-decoration: underline;
}
/* Two classes so it outranks the later cpm-btn-ghost rule for the sizing. */
.cpm-oauth-pending .cpm-oauth-cancel {
	height: 26px;
	padding: 0 8px;
	font-size: 12.5px;
	color: var(--cpm-muted);
}
.cpm-dark .cpm-oauth-link {
	color: #60a5fa;
}
@media (prefers-reduced-motion: reduce) {
	.cpm-mcp-add-btn { transition: none; }
	.cpm-oauth-pending { animation: none; }
	.cpm-tab.is-shifting, .cpm-tab-drag-overlay { transition: none !important; }
	/* The spring is decoration; the state change is the message. A user who
	   asked for less motion gets the knob in place immediately. */
	.cpm-toggle, .cpm-toggle::after {
		transition-duration: .01s;
		transition-timing-function: linear;
	}
}

/* Custom Dropdown Styles */
.cpm-custom-select {
	position: relative;
	width: 100%;
}
.cpm-custom-select.is-open {
	z-index: 100;
}
.cpm-select-trigger {
	width: 100%;
	height: 34px;
	display: flex;
	align-items: center;
	justify-content: space-between;
	background: #ffffff;
	border: 1px solid rgba(0, 0, 0, 0.12);
	border-radius: 8px;
	padding: 0 10px;
	color: #18181b;
	font-size: 13px;
	font-weight: 400;
	cursor: pointer;
	text-align: left;
	transition: all 0.15s ease;
	outline: none;
}
.cpm-select-trigger:focus, .cpm-select-trigger.open {
	border-color: #2563eb;
	box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.2);
}
.cpm-dark .cpm-select-trigger {
	background: #18181b;
	border: 1px solid rgba(255, 255, 255, 0.12);
	color: #f4f4f5;
}
.cpm-dark .cpm-select-trigger:focus, .cpm-dark .cpm-select-trigger.open {
	border-color: #3b82f6;
	box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25);
}
.cpm-select-chevron {
	color: var(--cpm-muted);
	display: flex;
	align-items: center;
	transition: transform 0.18s ease;
}
.cpm-select-trigger.open .cpm-select-chevron {
	transform: rotate(180deg);
}
.cpm-select-menu {
	position: absolute;
	top: calc(100% + 4px);
	left: 0;
	right: 0;
	z-index: 10005;
	transform-origin: top center;
}
.cpm-select-item {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 7px 10px;
	font-size: 13px;
	color: #18181b;
	cursor: pointer;
	transition: all 0.12s ease;
}
.cpm-dark .cpm-select-item {
	color: #f4f4f5;
}
.cpm-select-item:hover {
	background: rgba(0, 0, 0, 0.05);
}
.cpm-dark .cpm-select-item:hover {
	background: rgba(255, 255, 255, 0.08);
}
.cpm-select-item.selected {
	font-weight: 500;
	color: #2563eb;
}
.cpm-dark .cpm-select-item.selected {
	color: #3b82f6;
}

.cpm-mcp-footer {
	position: relative;
	z-index: 1;
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 12px 20px;
	border-top: 1px solid rgba(0, 0, 0, 0.08);
	background: rgba(0, 0, 0, 0.02);
	border-bottom-left-radius: 14px;
	border-bottom-right-radius: 14px;
}
.cpm-dark .cpm-mcp-footer {
	border-top: 1px solid rgba(255, 255, 255, 0.08);
	background: #18181b;
}
.cpm-mcp-footer .cpm-btn {
	transition: opacity 0.15s ease, background 0.15s ease, color 0.15s ease;
}
.cpm-mcp-auth-expired {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	color: #92400e;
	font-size: 11.5px;
	font-weight: 500;
	line-height: 1.5;
	overflow-wrap: anywhere;
}
.cpm-dark .cpm-mcp-auth-expired { color: #fbbf24; }
.cpm-mcp-auth-expired::before {
	content: "";
	flex: 0 0 5px;
	block-size: 5px;
	border-radius: 50%;
	corner-shape: round;
	background: currentColor;
}
.cpm-mcp-footer-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.cpm-mcp-footer:has(.cpm-mcp-auth-expired) { flex-wrap: wrap; gap: 8px; }
.cpm-mcp-footer:has(.cpm-mcp-auth-expired) > .cpm-mcp-footer-main { flex: 1 0 max-content; max-inline-size: 100%; }
.cpm-mcp-footer:has(.cpm-mcp-auth-expired) > :last-child { margin-inline-start: auto; }
/* Destructive icon control at the far left of the footer.
   Shape: corner-shape: squircle continues the corner past the arc into the
   straight edge, so the outline has no curvature seam where a circular corner
   meets a straight side. It is progressive enhancement — browsers without it
   fall back to the plain border-radius below, which is why the radius stays.
   The identity scale:1 on the base state keeps the hover scale from creating a
   stacking context only while hovered, which would re-order it against the
   footer's own layers. */
.cpm-mcp-footer-del {
	--del-size: 32px;
	--del-radius: 10px;
	flex: 0 0 auto;
	width: var(--del-size);
	height: var(--del-size);
	padding: 0;
	border-radius: var(--del-radius);
	corner-shape: var(--cpm-icon-corner-shape);
	/* The resting state already carries the squircle surface, so the control
	   reads as a button before the pointer arrives; hover only deepens it. */
	border: 1px solid rgba(0, 0, 0, 0.07);
	background: rgba(0, 0, 0, 0.045);
	color: var(--cpm-muted);
	cursor: pointer;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	box-sizing: border-box;
	line-height: 1;
	scale: 1;
	transition: color 0.2s ease, background 0.2s ease, border-color 0.2s ease,
		scale 0.2s cubic-bezier(0.34, 1.4, 0.64, 1);
}
/* The lid is its own group so it can swing while the can tips. */
.cpm-mcp-footer-del svg {
	display: block;
	margin: auto;
	overflow: visible;
}
.cpm-mcp-footer-del .cpm-del-lid {
	transform-box: fill-box;
	transform-origin: 12px 6px;
	transition: translate 0.22s cubic-bezier(0.34, 1.4, 0.64, 1), rotate 0.22s cubic-bezier(0.34, 1.4, 0.64, 1);
	translate: 0px 0px;
	rotate: 0deg;
}
.cpm-mcp-footer-del .cpm-del-body {
	transform-box: fill-box;
	transform-origin: 50% 100%;
	transition: rotate 0.22s ease;
	rotate: 0deg;
}
.cpm-dark .cpm-mcp-footer-del {
	background: rgba(255, 255, 255, 0.055);
	border-color: rgba(255, 255, 255, 0.08);
}
.cpm-mcp-footer-del:hover {
	color: #ef4444;
	background: rgba(239, 68, 68, 0.12);
	border-color: rgba(239, 68, 68, 0.32);
	scale: 1.06;
}
/* Lid lifts and tips off the can while the can rocks the other way — one
   gesture, two parts, same spring. */
.cpm-mcp-footer-del:hover .cpm-del-lid {
	translate: 0px -1.7px;
	rotate: -9deg;
}
.cpm-mcp-footer-del:hover .cpm-del-body { rotate: 3.5deg; }
.cpm-mcp-footer-del:active { scale: 0.94; }
.cpm-mcp-footer-del:active .cpm-del-lid { translate: 0px -0.8px; rotate: -5deg; }
.cpm-mcp-footer-del:active .cpm-del-body { rotate: 1.5deg; }
.cpm-mcp-footer-del:focus-visible {
	outline: 2px solid rgba(239, 68, 68, 0.55);
	outline-offset: 2px;
}
.cpm-mcp-footer-del:disabled {
	opacity: 0.4;
	cursor: not-allowed;
	scale: 1;
	color: var(--cpm-muted);
}
.cpm-mcp-footer-del:disabled:hover { background: rgba(0, 0, 0, 0.045); border-color: rgba(0, 0, 0, 0.07); }
.cpm-dark .cpm-mcp-footer-del:disabled:hover { background: rgba(255, 255, 255, 0.055); border-color: rgba(255, 255, 255, 0.08); }
.cpm-mcp-footer-del:disabled:hover .cpm-del-lid { translate: 0px 0px; rotate: 0deg; }
.cpm-mcp-footer-del:disabled:hover .cpm-del-body { rotate: 0deg; }
/* Must follow the base and :hover rules above: equal specificity means the
   later declaration wins, and the base transition shorthand re-expands
   transition-duration. Placed earlier, this block was dead CSS. */
@media (prefers-reduced-motion: reduce) {
	/* The colour change still says "destructive"; only the lift and tilt go. */
	.cpm-mcp-footer-del,
	.cpm-mcp-footer-del .cpm-del-lid,
	.cpm-mcp-footer-del .cpm-del-body {
		transition-duration: .01s;
	}
	.cpm-mcp-footer-del:hover { scale: 1; }
	.cpm-mcp-footer-del:hover .cpm-del-lid,
	.cpm-mcp-footer-del:hover .cpm-del-body { rotate: 0deg; translate: 0px 0px; }
}
.cpm-mcp-footer .cpm-btn-secondary {
	background: rgba(0, 0, 0, 0.05);
	border: 1px solid rgba(0, 0, 0, 0.08);
	color: #18181b;
}
.cpm-dark .cpm-mcp-footer .cpm-btn-secondary {
	background: rgba(255, 255, 255, 0.08);
	border: 1px solid rgba(255, 255, 255, 0.1);
	color: #f4f4f5;
}
.cpm-mcp-footer .cpm-btn-secondary:disabled {
	opacity: 0.35 !important;
	background: rgba(0, 0, 0, 0.03) !important;
	border: 1px solid rgba(0, 0, 0, 0.08) !important;
	color: var(--cpm-muted) !important;
	box-shadow: none !important;
	cursor: not-allowed !important;
}
.cpm-dark .cpm-mcp-footer .cpm-btn-secondary:disabled {
	opacity: 0.35 !important;
	background: rgba(255, 255, 255, 0.03) !important;
	border: 1px solid rgba(255, 255, 255, 0.1) !important;
	color: #71717a !important;
	box-shadow: none !important;
}
.cpm-btn-ghost {
	background: transparent;
	border: 1px solid transparent;
	color: var(--cpm-muted);
	height: 32px;
	padding: 0 12px;
	border-radius: 8px;
	font-size: 13px;
	font-weight: 500;
	cursor: pointer;
	transition: all 0.15s ease;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	box-sizing: border-box;
}
.cpm-btn-ghost:hover {
	color: var(--cpm-text);
	background: var(--cpm-tab-hover);
}
.cpm-mcp-status-pill {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	font-size: 12px;
	font-weight: 500;
	padding: 3px 8px;
	border-radius: 8px;
	transition: all 0.15s ease;
}

/* MCP Diagnostic Popover (Rich Status Inspection) */
.cpm-mcp-diag-popover {
	position: absolute;
	top: calc(100% + 8px);
	left: 0;
	width: 360px;
	max-width: calc(100vw - 40px);
	background: #ffffff;
	border: 1px solid rgba(0, 0, 0, 0.1);
	border-radius: 10px;
	box-shadow: 0 16px 36px rgba(0, 0, 0, 0.16), 0 2px 8px rgba(0, 0, 0, 0.06);
	z-index: 10005;
	overflow: hidden;
	animation: cpmDiagIn 0.16s cubic-bezier(0.16, 1, 0.3, 1) forwards;
	pointer-events: none;
}
.cpm-dark .cpm-mcp-diag-popover {
	background: #1e1e22;
	border: 1px solid rgba(255, 255, 255, 0.12);
	box-shadow: 0 16px 40px rgba(0, 0, 0, 0.65), 0 4px 12px rgba(0, 0, 0, 0.4);
}
@keyframes cpmDiagIn {
	from {
		opacity: 0;
		transform: translateY(-4px) scale(0.98);
	}
	to {
		opacity: 1;
		transform: translateY(0) scale(1);
	}
}
.cpm-mcp-diag-header {
	padding: 8px 12px;
	font-size: 12px;
	font-weight: 600;
	display: flex;
	align-items: center;
	justify-content: space-between;
	border-bottom: 1px solid rgba(0, 0, 0, 0.08);
}
.cpm-dark .cpm-mcp-diag-header {
	border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.cpm-mcp-diag-header.is-success {
	background: rgba(16, 185, 129, 0.1);
	color: #10b981;
}
.cpm-mcp-diag-header.is-error {
	background: rgba(239, 68, 68, 0.1);
	color: #ef4444;
}
.cpm-mcp-diag-body {
	padding: 10px 12px;
	display: flex;
	flex-direction: column;
	gap: 8px;
}
.cpm-mcp-diag-desc {
	font-size: 12px;
	color: var(--cpm-text-sub);
	line-height: 1.45;
	word-break: break-word;
}
.cpm-mcp-diag-grid {
	display: grid;
	grid-template-columns: 1fr 1fr;
	gap: 8px;
	margin-top: 2px;
}
.cpm-mcp-diag-item {
	display: flex;
	flex-direction: column;
	gap: 2px;
}
.cpm-mcp-diag-k {
	font-size: 9.5px;
	font-weight: 600;
	letter-spacing: 0.5px;
	text-transform: uppercase;
	color: var(--cpm-muted);
}
.cpm-mcp-diag-v {
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 11.5px;
	color: var(--cpm-text);
	word-break: break-all;
}
.cpm-mcp-diag-endpoint {
	grid-column: span 2;
	background: rgba(0, 0, 0, 0.04);
	border: 1px solid rgba(0, 0, 0, 0.06);
	border-radius: 8px;
	padding: 6px 8px;
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 11px;
	color: var(--cpm-text-sub);
	word-break: break-all;
	line-height: 1.4;
}
.cpm-dark .cpm-mcp-diag-endpoint {
	background: rgba(0, 0, 0, 0.25);
	border: 1px solid rgba(255, 255, 255, 0.06);
}

/* MCP Tools Collapse & Capability Pills */
/* The owning plugin's icon on a plugin connector row. A 24px well around a
   14px label reads as "a little bigger than the name" without touching the
   row height: the 30px action buttons on the right already set it. */
.cpm-mcp-overview { container: mcp-overview / inline-size; }
.cpm-mcp-server-row {
	display: flex;
	flex-direction: column;
	padding: 12px 18px;
}
.cpm-mcp-server-header {
	display: flex;
	align-items: center;
	gap: 10px;
}
.cpm-mcp-server-labels {
	display: flex;
	flex: 1;
	min-width: 0;
	align-items: center;
	flex-wrap: wrap;
	gap: 4px 8px;
}
@container mcp-overview (max-width: 440px) {
	.cpm-mcp-server-row { padding-inline: 12px; }
	.cpm-mcp-server-header { gap: 8px; }
	.cpm-mcp-server-labels { column-gap: 6px; }
}

.cpm-connector-owner-icon {
	--cpm-icon-size: 24px;
	display: inline-flex;
	flex: none;
}

.cpm-dsh-name {
	font: inherit;
	text-align: start;
	border: 0;
	padding: 0;
	background: transparent;
	cursor: pointer;
}
.cpm-dsh-name:focus-visible {
	outline: 2px solid currentColor;
	outline-offset: 3px;
	border-radius: 3px;
}

/* The count and chevron share a target just inside the 30px action height. */
.cpm-mcp-expand {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	box-sizing: border-box;
	min-height: 28px;
	max-width: 100%;
	border: none;
	background: transparent;
	padding: 4px 6px;
	margin-inline-start: -2px;
	border-radius: 7px;
	font: inherit;
	font-size: 13px;
	line-height: 20px;
	font-weight: 400;
	font-variant-numeric: tabular-nums;
	color: var(--cpm-muted);
	cursor: pointer;
	user-select: none;
	transition: color 140ms ease;
}
.cpm-mcp-expand:hover, .cpm-mcp-expand:focus-visible {
	color: var(--cpm-text);
}
.cpm-mcp-expand svg {
	transform: rotate(-90deg);
	transition: transform 160ms ease-out;
}
.cpm-mcp-expand[aria-expanded="true"] svg {
	transform: rotate(0deg);
}
@media (prefers-reduced-motion: reduce) {
	.cpm-mcp-expand, .cpm-mcp-expand svg { transition: none; }
}

.cpm-mcp-tools-panel {
	margin-block-start: 12px;
	padding-block: 0 4px;
	padding-inline: 0;
}
@media (prefers-reduced-motion: no-preference) {
	.cpm-mcp-tools-panel {
		animation: cpmToolsIn 0.2s cubic-bezier(0.22, 1, 0.36, 1) forwards;
	}
}
@keyframes cpmToolsIn {
	from {
		opacity: 0;
		transform: translateY(-4px);
	}
	to {
		opacity: 1;
		transform: translateY(0);
	}
}
.cpm-mcp-tools-summary {
	display: flex;
	align-items: center;
	gap: 6px;
	font-size: 12px;
	font-weight: 500;
	color: var(--cpm-muted);
	margin-bottom: 10px;
	user-select: none;
}
.cpm-mcp-tools-grid {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
	align-items: center;
}
.cpm-mcp-tool-pill-wrap {
	position: relative;
	display: inline-flex;
	isolation: isolate;
}
.cpm-mcp-tool-pill::before {
	content: "";
	position: absolute;
	/* The containing block starts inside the 1px border. */
	inset: -1px;
	z-index: -1;
	border-radius: inherit;
	corner-shape: inherit;
	box-shadow: 0 0 8px var(--cpm-tool-hover-glow);
	opacity: 0;
	transition: opacity 180ms ease-out;
	pointer-events: none;
}
.cpm-root:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-mcp-tool-pill-wrap:hover {
	z-index: 50;
}
.cpm-root:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-mcp-tool-pill-wrap:hover > .cpm-mcp-tool-pill:not(.is-disabled)::before {
	opacity: 1;
}
.cpm-mcp-tool-pill {
	--cpm-tool-pill-radius: var(--dsw-radius-lg, 16px);
	--cpm-tool-hover-outline: var(--cpm-toggle-on);
	--cpm-tool-hover-glow: rgb(75 84 140 / 0.16);
	display: inline-flex;
	align-items: center;
	gap: 6.5px;
	padding: 5px 12px;
	/* Leave room for two full radii so the browser won't scale the corners down. */
	box-sizing: border-box;
	min-width: calc(2 * var(--cpm-tool-pill-radius));
	min-height: calc(2 * var(--cpm-tool-pill-radius));
	border-radius: var(--cpm-tool-pill-radius);
	corner-shape: squircle;
	font-size: 12px;
	font-family: var(--cpm-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
	background: #ffffff;
	border: 1px solid rgba(0, 0, 0, 0.12);
	color: var(--cpm-text);
	cursor: pointer;
	/* Move a single layer, including the dot and label. The wrapper stays
	   still for hit testing and popover placement, even on rapid reversals. */
	position: relative;
	transition: transform 200ms cubic-bezier(0.22, 0.61, 0.36, 1), background-color 0.15s ease, color 0.15s ease;
	user-select: none;
	box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.cpm-dark .cpm-mcp-tool-pill {
	--cpm-tool-hover-outline: #575d79;
	--cpm-tool-hover-glow: rgb(132 143 245 / 0.20);
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid rgba(255, 255, 255, 0.14);
	color: #f4f4f5;
	box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
}
.cpm-root:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-mcp-tool-pill-wrap:hover > .cpm-mcp-tool-pill:not(.is-disabled) {
	background: #f7f8fc;
	border-color: transparent;
	color: var(--cpm-text);
	box-shadow: none;
}
.cpm-root:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-mcp-tool-pill-wrap:hover > .cpm-mcp-tool-pill:not(.is-disabled, :focus-visible) {
	outline: 1px solid var(--cpm-tool-hover-outline);
	outline-offset: 0;
}
.cpm-dark:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-mcp-tool-pill-wrap:hover > .cpm-mcp-tool-pill:not(.is-disabled) {
	background: #282c3c;
}
@media (prefers-reduced-motion: no-preference) {
	.cpm-mcp-tool-pill:not(.is-disabled) { transform: translate3d(0, 0, 0); }
	.cpm-root:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-mcp-tool-pill-wrap:hover > .cpm-mcp-tool-pill:not(.is-disabled) { transform: translate3d(0, -2px, 0); }
}
@media (prefers-reduced-motion: reduce) {
	.cpm-mcp-tool-pill, .cpm-mcp-tool-pill::before { transition: none; }
}
.cpm-mcp-tool-pill:focus-visible {
	outline: 2px solid #6366f1;
	outline-offset: 2px;
}
.cpm-dark .cpm-mcp-tool-pill:focus-visible {
	outline-color: #a5b4fc;
}
.cpm-mcp-tool-pill.is-disabled {
	opacity: 0.45;
	background: rgba(0, 0, 0, 0.02) !important;
	border: 1px dashed rgba(0, 0, 0, 0.14) !important;
	color: #94a3b8 !important;
	box-shadow: none !important;
	transform: none !important;
}
.cpm-dark .cpm-mcp-tool-pill.is-disabled {
	background: rgba(255, 255, 255, 0.02) !important;
	border: 1px dashed rgba(255, 255, 255, 0.12) !important;
	color: #71717a !important;
}
.cpm-root:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-mcp-tool-pill.is-disabled:hover {
	opacity: 0.68 !important;
	background: rgba(0, 0, 0, 0.04) !important;
	border: 1px dashed rgba(0, 0, 0, 0.24) !important;
	color: #64748b !important;
	box-shadow: none !important;
	transform: none !important;
}
.cpm-dark:not(:has(.cpm-smart-hover[data-pointer-inside="true"])) .cpm-mcp-tool-pill.is-disabled:hover {
	background: rgba(255, 255, 255, 0.04) !important;
	border: 1px dashed rgba(255, 255, 255, 0.2) !important;
	color: #a1a1aa !important;
	box-shadow: none !important;
	transform: none !important;
}
.cpm-mcp-tool-dot {
	width: 6px;
	height: 6px;
	border-radius: 50%;
	corner-shape: round;
	flex-shrink: 0;
	background: #10b981;
	box-shadow: 0 0 4px rgba(16, 185, 129, 0.4);
}
.cpm-mcp-tool-pill.is-disabled .cpm-mcp-tool-dot {
	background: #71717a;
	box-shadow: none !important;
	transform: none !important;
}
.cpm-dark .cpm-mcp-tool-pill.is-disabled .cpm-mcp-tool-dot {
	background: #52525b;
}

/* MCP Tool Detail Popover */
.cpm-mcp-tool-popover {
	position: fixed;
	z-index: 100030;
	width: 340px;
	max-width: calc(100vw - 32px);
	background: rgba(255, 255, 255, 0.72);
	backdrop-filter: blur(20px) saturate(180%);
	-webkit-backdrop-filter: blur(20px) saturate(180%);
	border: 1px solid rgba(0, 0, 0, 0.08);
	box-shadow: 0 16px 36px -4px rgba(0, 0, 0, 0.10), 0 2px 8px rgba(0, 0, 0, 0.04);
	padding: 12px 14px;
	pointer-events: auto;
	display: flex;
	flex-direction: column;
	font-family: inherit;
	box-sizing: border-box;
}
.cpm-tooltip-surface,
.cpm-smart-hover {
	border-radius: var(--dsw-radius-lg, 16px);
	corner-shape: squircle;
}
.cpm-smart-hover {
	user-select: text;
}
.cpm-root:has(.cpm-smart-hover[data-pointer-inside="true"]) .cpm-card {
	transition: none;
}
.cpm-smart-hover .cpm-preview-header,
.cpm-smart-hover .cpm-mcp-tool-popover-header { flex-shrink: 0; }
.cpm-smart-hover .cpm-preview-desc,
.cpm-smart-hover .cpm-mcp-tool-popover-body {
	min-height: 0;
	max-height: min(400px, 60vh);
	overflow-y: auto;
	overscroll-behavior: contain;
}
.cpm-dark .cpm-mcp-tool-popover {
	background: rgba(32, 32, 35, 0.75);
	backdrop-filter: blur(22px) saturate(180%);
	-webkit-backdrop-filter: blur(22px) saturate(180%);
	border: 1px solid var(--cpm-modal-border);
	box-shadow: var(--cpm-shadow);
}
.cpm-mcp-tool-popover-header {
	display: flex;
	align-items: flex-start;
	justify-content: space-between;
	gap: 8px;
	margin-bottom: 6px;
	user-select: none;
}
.cpm-mcp-tool-popover-title {
	font-size: 12.5px;
	font-weight: 600;
	color: var(--cpm-text);
	line-height: 1.35;
	flex: 1;
	min-width: 0;
	word-break: break-word;
}
.cpm-mcp-tool-popover-badge {
	font-size: 10.5px;
	font-weight: 600;
	padding: 1px 6px;
	border-radius: 4px;
	flex-shrink: 0;
	display: inline-flex;
	align-items: center;
	gap: 4px;
	cursor: default;
	transition: all 0.15s ease;
	user-select: none;
}
.cpm-mcp-tool-popover-badge.is-enabled {
	background: rgba(16, 185, 129, 0.12);
	color: #10b981;
	border: 1px solid rgba(16, 185, 129, 0.25);
}
.cpm-mcp-tool-popover-badge.is-disabled {
	background: rgba(161, 161, 170, 0.12);
	color: var(--cpm-muted);
	border: 1px solid rgba(161, 161, 170, 0.25);
}

.cpm-mcp-tool-popover-body {
	max-height: 170px;
	overflow-y: auto;
	overscroll-behavior: contain;
	scrollbar-width: none;
	-ms-overflow-style: none;
	padding-bottom: 2px;
}
.cpm-mcp-tool-popover-body::-webkit-scrollbar {
	display: none;
}
.cpm-mcp-tool-popover-body.mask-bottom {
	mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 24px), rgba(0,0,0,0.76) calc(100% - 14px), rgba(0,0,0,0.28) calc(100% - 6px), transparent 100%);
	-webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 24px), rgba(0,0,0,0.76) calc(100% - 14px), rgba(0,0,0,0.28) calc(100% - 6px), transparent 100%);
}
.cpm-mcp-tool-popover-body.mask-top {
	mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.28) 6px, rgba(0,0,0,0.76) 14px, #000 24px, #000 100%);
	-webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.28) 6px, rgba(0,0,0,0.76) 14px, #000 24px, #000 100%);
}
.cpm-mcp-tool-popover-body.mask-both {
	mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.28) 6px, rgba(0,0,0,0.76) 14px, #000 24px, #000 calc(100% - 24px), rgba(0,0,0,0.76) calc(100% - 14px), rgba(0,0,0,0.28) calc(100% - 6px), transparent 100%);
	-webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.28) 6px, rgba(0,0,0,0.76) 14px, #000 24px, #000 calc(100% - 24px), rgba(0,0,0,0.76) calc(100% - 14px), rgba(0,0,0,0.28) calc(100% - 6px), transparent 100%);
}

.cpm-mcp-tool-popover-desc {
	font-size: 12px;
	line-height: 1.45;
	color: var(--cpm-muted);
	word-break: break-word;
}
/* Smart Lightweight Markdown Styling */
.cpm-smart-md {
	font-size: 12px;
	line-height: 1.5;
	color: var(--cpm-text);
	word-break: break-word;
}
.cpm-smart-md p.cpm-md-p {
	margin: 0 0 6px 0;
	color: inherit;
	line-height: 1.5;
}
.cpm-smart-md p.cpm-md-p:last-child {
	margin-bottom: 0;
}
.cpm-smart-md .cpm-md-list {
	margin: 5px 0 6px 0;
	padding-left: 16px;
	list-style-type: disc;
}
.cpm-smart-md .cpm-md-list.is-ordered {
	list-style-type: decimal;
}
.cpm-smart-md .cpm-md-list:last-child {
	margin-bottom: 0;
}
.cpm-smart-md .cpm-md-list-item {
	margin-bottom: 5px;
	line-height: 1.45;
	color: inherit;
}
.cpm-smart-md .cpm-md-list-item::marker {
	color: #6366f1;
}
.cpm-dark .cpm-smart-md .cpm-md-list-item::marker {
	color: #818cf8;
}
.cpm-smart-md .cpm-md-list-item:last-child {
	margin-bottom: 0;
}
.cpm-smart-md .cpm-md-code {
	font-family: var(--cpm-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
	font-size: 11px;
	padding: 1px 4.5px;
	border-radius: 4px;
	background: rgba(99, 102, 241, 0.08);
	color: #6366f1;
	border: 1px solid rgba(99, 102, 241, 0.16);
}
.cpm-dark .cpm-smart-md .cpm-md-code {
	background: rgba(99, 102, 241, 0.15);
	color: #a5b4fc;
	border: 1px solid rgba(99, 102, 241, 0.28);
}
.cpm-smart-md .cpm-md-bold {
	font-weight: 600;
	color: var(--cpm-text);
}
.cpm-smart-md .cpm-md-key {
	font-family: var(--cpm-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
	font-size: 11.5px;
	font-weight: 600;
	color: #4f46e5;
	background: rgba(99, 102, 241, 0.08);
	padding: 1px 4.5px;
	border-radius: 4px;
	display: inline-block;
	margin-right: 2px;
}
.cpm-dark .cpm-smart-md .cpm-md-key {
	color: #c7d2fe;
	background: rgba(99, 102, 241, 0.18);
}
.cpm-smart-md .cpm-md-heading {
	font-weight: 600;
	margin: 8px 0 4px 0;
	color: var(--cpm-text);
}
.cpm-smart-md .cpm-md-h1, .cpm-smart-md .cpm-md-h2 {
	font-size: 13px;
}
.cpm-smart-md .cpm-md-h3, .cpm-smart-md .cpm-md-h4 {
	font-size: 12px;
}
.cpm-smart-md .cpm-md-quote {
	margin: 5px 0 6px 0;
	padding: 3px 8px;
	border-left: 2.5px solid #6366f1;
	background: rgba(99, 102, 241, 0.05);
	border-radius: 0 4px 4px 0;
	color: var(--cpm-text);
	font-style: normal;
}
.cpm-dark .cpm-smart-md .cpm-md-quote {
	border-left-color: #818cf8;
	background: rgba(99, 102, 241, 0.1);
}
.cpm-smart-md .cpm-md-pre {
	margin: 6px 0;
	padding: 8px 10px;
	border-radius: 8px;
	background: rgba(0, 0, 0, 0.04);
	border: 1px solid rgba(0, 0, 0, 0.08);
	overflow-x: auto;
	font-family: var(--cpm-mono, monospace);
	font-size: 11px;
	line-height: 1.45;
}
.cpm-dark .cpm-smart-md .cpm-md-pre {
	background: rgba(0, 0, 0, 0.35);
	border: 1px solid rgba(255, 255, 255, 0.1);
}
.cpm-smart-md .cpm-md-pre code {
	background: transparent;
	border: none;
	padding: 0;
	color: inherit;
}
.cpm-smart-md hr.cpm-md-hr {
	margin: 8px 0;
	border: none;
	border-top: 1px solid rgba(0, 0, 0, 0.08);
}
.cpm-dark .cpm-smart-md hr.cpm-md-hr {
	border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.cpm-smart-md .cpm-md-callout {
	font-weight: 600;
	color: #6366f1;
	display: inline-block;
	margin-right: 3px;
}
.cpm-dark .cpm-smart-md .cpm-md-callout {
	color: #818cf8;
}
.cpm-smart-md a.cpm-md-link {
	color: #6366f1;
	text-decoration: underline;
	text-underline-offset: 2px;
	transition: color 0.15s ease;
}
.cpm-smart-md a.cpm-md-link:hover {
	color: #4f46e5;
}
.cpm-dark .cpm-smart-md a.cpm-md-link {
	color: #818cf8;
}
.cpm-dark .cpm-smart-md a.cpm-md-link:hover {
	color: #a5b4fc;
}
.cpm-smart-md .cpm-md-cmd {
	font-family: var(--cpm-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
	font-size: 11.5px;
	font-weight: 600;
	color: #6366f1;
	background: rgba(99, 102, 241, 0.08);
	border: 1px solid rgba(99, 102, 241, 0.18);
	border-radius: 4px;
	padding: 0.5px 5px;
	display: inline-block;
	white-space: nowrap;
	line-height: 1.35;
	vertical-align: baseline;
	margin: 0 1.5px;
}
.cpm-dark .cpm-smart-md .cpm-md-cmd {
	color: #a5b4fc;
	background: rgba(99, 102, 241, 0.15);
	border-color: rgba(99, 102, 241, 0.3);
}
.cpm-smart-md .cpm-md-cmd-arg {
	opacity: 0.75;
	font-weight: 400;
}
/* Skill detail is a reading surface; compact popover Markdown stays unchanged. */
.cpm-skill-detail {
	padding-bottom: 56px;
}
.cpm-skill-detail > * { flex-shrink: 0; }
.cpm-skill-detail .cpm-back:focus-visible { outline: 2px solid var(--cpm-toggle-on); outline-offset: 2px; }
.cpm-skill-header { padding: 0 0 1.5rem; border-bottom: 1px solid var(--cpm-border); }
.cpm-skill-header .cpm-title { margin: 0; }
.cpm-skill-header .cpm-toggle, .cpm-skill-header .cpm-skill-remove { flex-shrink: 0; }
.cpm-skill-summary, .cpm-skill-location, .cpm-skill-content {
	font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
.cpm-skill-summary {
	margin: 1rem 0 0; color: var(--cpm-text-sub); font-size: .875rem;
	line-height: 1.75; overflow-wrap: anywhere; text-wrap: pretty;
}
.cpm-skill-location {
	display: flex; align-items: center; gap: .625rem; margin-top: 1.125rem;
	min-width: 0; color: var(--cpm-muted); font-size: .75rem; line-height: 1.6;
}
.cpm-skill-location-label { flex-shrink: 0; padding: .125rem .5rem; background: var(--cpm-card-hover); border-radius: .375rem; }
.cpm-skill-location [data-path-label] { min-width: 0; max-width: 100%; font-family: var(--cpm-mono, ui-monospace, monospace); user-select: text; }
.cpm-skill-content { padding-top: 2rem; min-width: 0; }
.cpm-root .cpm-skill-content > div {
	font-size: .875rem; line-height: 1.8; color: var(--cpm-text-sub);
	word-break: normal; overflow-wrap: anywhere;
}
.cpm-root .cpm-skill-content p { margin: 0 0 1.1em; line-height: inherit; text-wrap: pretty; }
.cpm-root .cpm-skill-content :is(h1, h2, h3, h4, h5, h6) {
	margin: 1.75em 0 .75em; color: var(--cpm-text); font-size: 1rem; font-weight: 650; line-height: 1.4; letter-spacing: -.015em;
}
.cpm-root .cpm-skill-content h1 { font-size: 1.375rem; }
.cpm-root .cpm-skill-content h2 { font-size: 1.125rem; }
.cpm-root .cpm-skill-content h3 { font-size: 1rem; }
.cpm-root .cpm-skill-content > div > :first-child { margin-top: 0; }
.cpm-root .cpm-skill-content :is(ul, ol) { margin: .5em 0 1.25em; padding-inline-start: 1.5em; }
.cpm-root .cpm-skill-content li { margin-bottom: .5em; padding-inline-start: .2em; line-height: inherit; }
.cpm-root .cpm-skill-content li::marker { color: var(--cpm-muted); }
.cpm-root .cpm-skill-content blockquote { margin: 1.25em 0; padding: .75em 1.1em; border-inline-start-color: var(--cpm-border); background: var(--cpm-card-hover); border-radius: 0 .625rem .625rem 0; }
.cpm-root .cpm-skill-content blockquote > :last-child { margin-bottom: 0; }
.cpm-root .cpm-skill-content pre { font-size: .78125rem; line-height: 1.65; }
.cpm-root .cpm-skill-content hr { margin: 2rem 0; border-color: var(--cpm-border); }
.cpm-root .cpm-skill-content div:has(> table) { max-width: 100%; margin-block: 1.5rem; border: 1px solid var(--cpm-border); border-radius: .75rem; }
.cpm-root .cpm-skill-content table { border-collapse: separate; border-spacing: 0; font-size: .8125rem; line-height: 1.7; }
.cpm-root .cpm-skill-content :is(th, td) { padding: .6875rem .875rem; border: 0; border-bottom: 1px solid var(--cpm-border); vertical-align: top; font-size: .8125rem; line-height: 1.7; overflow-wrap: anywhere; }
.cpm-root .cpm-skill-content td code { font-size: .75rem; }
.cpm-root .cpm-skill-content th { color: var(--cpm-text); font-weight: 600; background: var(--cpm-card-hover); }
.cpm-root .cpm-skill-content tbody tr:last-child td { border-bottom: 0; }
.cpm-root .cpm-skill-content .md-table-wide:focus-visible { outline: 2px solid var(--cpm-toggle-on); outline-offset: 3px; }
.cpm-skill-detail .cpm-skill-warning { margin: 1.5rem 0 0; font-size: .875rem; line-height: 1.6; overflow-wrap: anywhere; }
.cpm-skill-loading { margin: 2rem 0; color: var(--cpm-muted); font-size: .875rem; }
.cpm-mcp-tool-popover-params {
	display: flex;
	flex-wrap: wrap;
	gap: 4px;
	margin-top: 8px;
}
.cpm-mcp-tool-popover-param-tag {
	font-size: 10.5px;
	padding: 1px 5px;
	border-radius: 3px;
	background: rgba(99, 102, 241, 0.1);
	color: #6366f1;
	font-family: var(--cpm-mono, monospace);
}

.cpm-mcp-discovery {
	display: inline-flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 6px 8px;
	min-width: 0;
	max-width: 100%;
	color: var(--cpm-muted);
	font-size: 11.5px;
	line-height: 1.6;
}
/* Match the tool count's visual inset without moving messages in dialogs. */
.cpm-mcp-server-labels > :is(.cpm-mcp-auth-expired, .cpm-mcp-discovery) {
	margin-inline-start: 4px;
	min-height: 28px;
	font-size: 13px;
	line-height: 20px;
}
.cpm-mcp-server-labels > .cpm-mcp-auth-expired::before {
	flex-basis: 6px;
	block-size: 6px;
}
.cpm-mcp-discovery.is-error {
	color: var(--cpm-text-sub);
	flex-wrap: nowrap;
	gap: 10px;
}
.cpm-mcp-discovery-message {
	min-width: 0;
	overflow-wrap: anywhere;
	text-wrap: balance;
}
@container mcp-overview (max-width: 440px) {
	.cpm-mcp-server-labels > :is(.cpm-mcp-auth-expired, .cpm-mcp-discovery) {
		margin-inline-start: 0;
	}
}
.cpm-mcp-server-header > .cpm-icon-btn,
.cpm-mcp-retry {
	min-height: 30px;
	border-radius: 10px;
	corner-shape: var(--cpm-icon-corner-shape);
}
.cpm-mcp-retry {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex: none;
	box-sizing: border-box;
	border: 1px solid var(--cpm-icon-btn-border);
	background: var(--cpm-icon-btn-bg);
	color: var(--cpm-text);
	padding: 4px 10px;
	font: inherit;
	line-height: 20px;
	font-weight: 500;
	white-space: nowrap;
	cursor: pointer;
	transition: background 120ms ease, transform 100ms ease;
}
.cpm-mcp-retry:hover { background: var(--cpm-icon-btn-hover); }
.cpm-mcp-retry:active { transform: scale(0.97); }
.cpm-mcp-retry:focus-visible, .cpm-mcp-expand:focus-visible { outline: 2px solid #3b82f6; outline-offset: 3px; }
@media (prefers-reduced-motion: reduce) {
	.cpm-toast { animation: none !important; }
	.cpm-root .cpm-spin-ring { animation-duration: 6s; }
	.cpm-mcp-retry { transition: none; }
	.cpm-mcp-retry:active { transform: none; }
}
@media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
	.cpm-root .cpm-toast { background: var(--cpm-bg); backdrop-filter: none; -webkit-backdrop-filter: none; }
}

.cpm-toast {
	position: absolute;
	bottom: 28px;
	left: 50%;
	transform: translateX(-50%);
	background: rgba(255, 255, 255, 0.72);
	color: #09090b;
	border: 1px solid rgba(0, 0, 0, 0.08);
	border-radius: 12px;
	padding: 11px 16px;
	font-size: 13px;
	z-index: 100001;
	max-width: min(calc(100% - 32px), 500px);
	box-sizing: border-box;
	width: max-content;
	box-shadow: 0 16px 36px -4px rgba(0, 0, 0, 0.10), 0 2px 8px rgba(0, 0, 0, 0.04);
	-webkit-backdrop-filter: blur(20px) saturate(180%);
	backdrop-filter: blur(20px) saturate(180%);
	display: flex;
	align-items: center;
	gap: 20px;
	pointer-events: auto;
	animation: cpm-toast-in 0.28s cubic-bezier(0.16, 1, 0.3, 1);
	user-select: none;
}
.cpm-dark .cpm-toast {
	background: rgba(32, 32, 35, 0.75);
	color: #f4f4f5;
	backdrop-filter: blur(22px) saturate(180%);
	-webkit-backdrop-filter: blur(22px) saturate(180%);
	border: 1px solid var(--cpm-modal-border);
	box-shadow: var(--cpm-shadow);
}
@keyframes cpm-toast-in {
	from { opacity: 0; transform: translate(-50%, 14px) scale(0.97); }
	to { opacity: 1; transform: translate(-50%, 0) scale(1); }
}
.cpm-spin-ring {
	display: inline-block;
	width: 13px;
	height: 13px;
	box-sizing: border-box;
	flex: none;
	border: 2px solid rgba(59, 130, 246, 0.25);
	border-top-color: #3b82f6;
	border-radius: 50%;
	corner-shape: round;
	vertical-align: middle;
	animation: cpm-spin-anim 0.75s linear infinite;
}
progress.cpm-spin-ring { appearance: none; background: transparent; }
progress.cpm-spin-ring::-webkit-progress-bar { display: none; }
progress.cpm-spin-ring::-moz-progress-bar { display: none; }
@media (forced-colors: active) {
	.cpm-spin-ring { forced-color-adjust: none; border-color: GrayText; border-top-color: CanvasText; }
}
@keyframes cpm-spin-anim {
	to { transform: rotate(360deg); }
}
.cpm-toast-content {
	text-align: center;
	flex: 1;
	min-width: 0;
	display: flex;
	flex-direction: column;
	justify-content: center;
}
.cpm-toast-title {
	justify-content: center;
	color: #09090b;
	font-size: 13px;
	font-weight: 600;
	letter-spacing: -0.01em;
	line-height: 1.35;
	display: flex;
	align-items: center;
}
.cpm-dark .cpm-toast-title {
	color: #f4f4f5;
}
.cpm-toast-body {
	color: #71717a;
	font-size: 12px;
	line-height: 1.4;
	margin-top: 2px;
	white-space: normal;
	overflow-wrap: anywhere;
}
.cpm-dark .cpm-toast-body {
	color: #a1a1aa;
}
.cpm-toast-actions {
	display: flex;
	align-items: center;
	gap: 8px;
	flex-shrink: 0;
}
.cpm-toast-action-btn {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	padding: 5px 12px;
	border-radius: 8px;
	font-size: 12px;
	font-weight: 550;
	font-family: inherit;
	background: #18181b !important;
	color: #fafafa !important;
	border: 1px solid rgba(255, 255, 255, 0.1);
	box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12), 0 1px 2px rgba(0, 0, 0, 0.08);
	cursor: pointer;
	white-space: nowrap;
	transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}
.cpm-dark .cpm-toast-action-btn {
	background: #f4f4f5 !important;
	color: #18181b !important;
	border: 1px solid rgba(0, 0, 0, 0.1);
	box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
}
.cpm-toast-btn-label {
	color: inherit !important;
	font-weight: inherit;
	line-height: 1;
}
.cpm-toast-arrow {
	display: inline-block;
	font-size: 11px;
	line-height: 1;
	color: inherit !important;
	transition: transform 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}
.cpm-toast-action-btn:hover {
	transform: translateY(-1px);
	box-shadow: 0 4px 12px rgba(0, 0, 0, 0.18);
	opacity: 0.95;
}
.cpm-toast-action-btn:hover .cpm-toast-arrow {
	transform: translateX(2.5px);
}
.cpm-toast-action-btn:active {
	transform: translateY(0) scale(0.97);
}
.cpm-toast-close {
	width: 22px;
	height: 22px;
	border-radius: 8px;
	border: none;
	background: transparent;
	color: #71717a;
	cursor: pointer;
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 0;
	flex-shrink: 0;
	transition: all 0.15s ease;
}
.cpm-dark .cpm-toast-close {
	color: #a1a1aa;
}
.cpm-toast-close:hover {
	color: #09090b;
	background: rgba(0, 0, 0, 0.06);
}
.cpm-dark .cpm-toast-close:hover {
	color: #f4f4f5;
	background: rgba(255, 255, 255, 0.08);
}
.cpm-spin {
	display: inline-block;
	width: 13px;
	height: 13px;
	border: 2px solid var(--cpm-muted);
	border-top-color: var(--cpm-text);
	border-radius: 50%;
	animation: cpm-rot .8s linear infinite;
	vertical-align: -2px;
	margin-right: 6px;
}
@keyframes cpm-rot { to { transform: rotate(360deg); } }
.cpm-icon-btn.is-refreshing svg {
	animation: cpm-rot 0.75s linear infinite;
}
.cpm-tooltip {
	position: fixed;
	padding: 0;
	border: 0;
	background: transparent;
	color: inherit;
	overflow: visible;
	pointer-events: none;
	z-index: 999999;
	width: fit-content;
	max-width: calc(100vw - 24px);
	transition:
		display 0.09s,
		overlay 0.09s;
	transition-behavior: allow-discrete;
}
.cpm-tooltip:not(:is(:popover-open, .\\:popover-open, [data-open="true"])) {
	display: none;
}
.cpm-tooltip-surface {
	--cpm-tip-y: 4px;
	--cpm-tip-origin-x: 50%;
	max-width: min(280px, calc(100vw - 24px));
	padding: 6px 12px;
	font-size: 12px;
	font-weight: 500;
	line-height: 1.35;
	letter-spacing: 0.005em;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
	color: #18181b;
	background: rgba(255, 255, 255, 0.88);
	background-clip: padding-box;
	border: 1px solid rgba(0, 0, 0, 0.08);
	box-shadow:
		0 6px 20px rgba(0, 0, 0, 0.1),
		0 2px 6px rgba(0, 0, 0, 0.05);
	backdrop-filter: blur(20px) saturate(180%);
	-webkit-backdrop-filter: blur(20px) saturate(180%);
	transform-origin: var(--cpm-tip-origin-x) bottom;
	opacity: 0;
	transform: translateY(var(--cpm-tip-y)) scale(0.94);
	will-change: opacity, transform;
	transition:
		opacity 0.09s cubic-bezier(0.22, 1, 0.36, 1),
		transform 0.09s cubic-bezier(0.22, 1, 0.36, 1);
}
.cpm-root.cpm-dark .cpm-tooltip-surface,
.cpm-tooltip.cpm-dark .cpm-tooltip-surface {
	color: #f4f4f5;
	background: rgba(34, 34, 38, 0.88);
	border: 1px solid rgba(255, 255, 255, 0.12);
	box-shadow:
		0 8px 24px rgba(0, 0, 0, 0.5),
		0 2px 6px rgba(0, 0, 0, 0.32);
}
.cpm-tooltip:is(:popover-open, .\\:popover-open, [data-open="true"]) .cpm-tooltip-surface {
	opacity: 1;
	transform: translateY(0) scale(1);
	transition:
		opacity 0.09s cubic-bezier(0.22, 1, 0.36, 1),
		transform 0.14s cubic-bezier(0.22, 1, 0.36, 1);
	transition:
		opacity 0.09s cubic-bezier(0.22, 1, 0.36, 1),
		transform 0.14s linear(0, 0.1293 3.6%, 0.2747 7.1%, 0.4206 10.7%, 0.5566 14.3%, 0.6768 17.9%, 0.7782 21.4%, 0.8602 25%, 0.9238 28.6%, 0.9709 32.1%, 1.004 35.7%, 1.0255 39.3%, 1.0379 42.9%, 1.0435 46.4%, 1.0443 50%, 1.0419 53.6%, 1.0374 57.1%, 1.0321 60.7%, 1.0264 64.3%, 1.021 67.9%, 1.016 71.4%, 1.0118 75%, 1.0083 78.6%, 1.0056 82.1%, 1.0035 85.7%, 1.002 89.3%, 1.001 92.9%, 1.0003 96.4%, 1);
}
@starting-style {
	.cpm-tooltip:is(:popover-open, .\\:popover-open, [data-open="true"]) .cpm-tooltip-surface {
		opacity: 0;
		transform: translateY(var(--cpm-tip-y)) scale(0.94);
	}
}
.cpm-tooltip[data-placement="bottom"] .cpm-tooltip-surface {
	--cpm-tip-y: -4px;
	transform-origin: var(--cpm-tip-origin-x) top;
}
.cpm-tooltip[data-anchored="false"] {
	position-area: none;
	position-anchor: auto;
	inset: auto;
	right: auto;
	bottom: auto;
	margin: 0;
}
@supports (position-area: block-start) and (anchor-name: --cpm-tip-anchor) {
	.cpm-tooltip:not([data-anchored="false"]) {
		position-anchor: --cpm-tip-anchor;
		position-area: block-start;
		position-try-fallbacks: flip-block;
		justify-self: anchor-center;
		margin-inline: 12px;
		margin-block-end: 8px;
	}
}
@supports (container-type: anchored) {
	.cpm-tooltip:not([data-anchored="false"]) {
		container-type: anchored;
	}
	@container anchored(fallback: flip-block) {
		.cpm-tooltip-surface {
			--cpm-tip-y: -4px;
			transform-origin: var(--cpm-tip-origin-x) top;
		}
	}
}
@media (prefers-reduced-motion: reduce) {
	.cpm-tooltip {
		transition:
			display 0.1s,
			overlay 0.1s;
		transition-behavior: allow-discrete;
	}
	.cpm-tooltip-surface {
		--cpm-tip-y: 0px;
		transform: none;
		will-change: opacity;
		transition: opacity 0.1s ease;
	}
	.cpm-menu-pop,
	.cpm-select-menu {
		animation: none;
	}
	.cpm-tooltip:is(:popover-open, .\\:popover-open, [data-open="true"]) .cpm-tooltip-surface {
		transform: none;
		transition: opacity 0.1s ease;
	}
	@starting-style {
		.cpm-tooltip:is(:popover-open, .\\:popover-open, [data-open="true"]) .cpm-tooltip-surface {
			opacity: 0;
			transform: none;
		}
	}
	.cpm-dialog { animation-duration: 0.08s; }
	.cpm-dialog-box, .cpm-mcp-modal { animation-name: cpm-dialog-fade; animation-duration: 0.1s; }
	.cpm-source-dialog-box { transition: border-color 100ms ease, box-shadow 100ms ease; }
	.cpm-source-drag-overlay,
	.cpm-source-drag-content {
		transition: opacity 100ms ease, visibility 0s linear 100ms;
	}
	.cpm-source-drag-overlay.is-visible,
	.cpm-upload-dialog.is-dragging .cpm-source-drag-content,
	.cpm-source-drag-content.is-visible {
		transition: opacity 100ms ease, visibility 0s linear 0s;
	}
	.cpm-source-drag-content,
	.cpm-upload-dialog.is-dragging .cpm-source-drag-content,
	.cpm-source-drag-content.is-visible,
	.cpm-source-drag-content .cpm-dropzone-icon,
	.cpm-upload-dialog.is-dragging .cpm-source-drag-content .cpm-dropzone-icon,
	.cpm-source-drag-content.is-visible .cpm-dropzone-icon {
		transform: none;
	}
	.cpm-source-drag-content .cpm-dropzone-icon {
		transition: opacity 100ms ease;
	}
	.cpm-btn, .cpm-dropzone, .cpm-dropzone-icon, .cpm-radio-card, .cpm-custom-radio {
		transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
	}
	.cpm-custom-radio-inner { transition: none; }
	.cpm-btn:not(:disabled):active,
	.cpm-upload-dialog .cpm-dropzone:not(:disabled):active,
	.cpm-dropzone:hover .cpm-dropzone-icon,
	.cpm-dropzone.is-active .cpm-dropzone-icon,
	.cpm-radio-card:hover { transform: none; }
	.cpm-upload-progress { --progress-bar-indeterminate-animation-duration: 10s; }
	.cpm-upload-progress::-webkit-progress-value { transition: none; }
	.cpm-upload-progress::-moz-progress-bar { transition: none; }
	.cpm-upload-dialog .cpm-spin-ring { animation-duration: 3s; }
}
@media (prefers-reduced-transparency: reduce) {
	.cpm-tooltip-surface {
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
		background: #ffffff;
	}
	.cpm-root.cpm-dark .cpm-tooltip-surface,
	.cpm-tooltip.cpm-dark .cpm-tooltip-surface {
		background: #222226;
	}
	.cpm-root :is(.cpm-preview-popover, .cpm-menu-pop, .cpm-select-menu) {
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
		background: #ffffff;
	}
	.cpm-root.cpm-dark :is(.cpm-preview-popover, .cpm-menu-pop, .cpm-select-menu) {
		background: #202023;
	}
}
@media (prefers-contrast: more) {
	.cpm-tooltip-surface {
		background: rgba(255, 255, 255, 0.96);
		border-color: rgba(0, 0, 0, 0.28);
	}
	.cpm-root.cpm-dark .cpm-tooltip-surface,
	.cpm-tooltip.cpm-dark .cpm-tooltip-surface {
		background: rgba(34, 34, 38, 0.96);
		border-color: rgba(255, 255, 255, 0.34);
	}
	.cpm-root :is(.cpm-preview-popover, .cpm-menu-pop, .cpm-select-menu) {
		background: rgba(255, 255, 255, 0.96);
		border-color: rgba(0, 0, 0, 0.28);
	}
	.cpm-root.cpm-dark :is(.cpm-preview-popover, .cpm-menu-pop, .cpm-select-menu) {
		background: rgba(32, 32, 35, 0.96);
		border-color: rgba(255, 255, 255, 0.34);
	}
}
@media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
	.cpm-dialog {
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
		background: rgba(0, 0, 0, 0.68);
	}
	.cpm-source-drag-overlay {
		background: var(--cpm-modal-bg);
		border-color: var(--cpm-accent);
		box-shadow: none;
	}
	.cpm-dialog-box, .cpm-source-dialog-box, .cpm-mcp-modal { border-color: var(--cpm-text-sub); }
	.cpm-upload-dialog .cpm-dropzone { border-color: var(--cpm-text-sub); }
}
@media (forced-colors: active) {
	.cpm-tooltip-surface {
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
		background: Canvas;
		color: CanvasText;
		border: 1px solid CanvasText;
		box-shadow: none;
	}
	.cpm-root :is(.cpm-preview-popover, .cpm-menu-pop, .cpm-select-menu),
	.cpm-root.cpm-dark :is(.cpm-preview-popover, .cpm-menu-pop, .cpm-select-menu) {
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
		background: Canvas;
		color: CanvasText;
		border: 1px solid CanvasText;
		box-shadow: none;
	}
	.cpm-dialog-box, .cpm-source-dialog-box, .cpm-mcp-modal {
		border: 1px solid CanvasText;
		box-shadow: none;
	}
	.cpm-source-drag-overlay {
		background: Canvas;
		color: CanvasText;
		border: 2px dashed Highlight;
		box-shadow: none;
	}
	.cpm-source-drag-content .cpm-dropzone-icon { color: Highlight; }
	.cpm-upload-dialog .cpm-dropzone {
		border: 2px dashed ButtonBorder;
		background: ButtonFace;
		color: ButtonText;
		box-shadow: none;
	}
	.cpm-upload-dialog .cpm-dropzone:is(:hover, :focus-visible, .is-active) {
		border-color: Highlight;
		outline-color: Highlight;
	}
	.cpm-upload-progress {
		border: 1px solid ButtonBorder;
		background: ButtonFace;
	}
	.cpm-upload-progress::-webkit-progress-value { background: Highlight; }
	.cpm-upload-progress::-moz-progress-bar { background: Highlight; }
	.cpm-btn {
		border: 1px solid ButtonBorder;
		box-shadow: none;
	}
	.cpm-radio-card {
		border: 1.5px solid ButtonBorder;
		background: ButtonFace;
		color: ButtonText;
		box-shadow: none;
	}
	.cpm-radio-card:is(.is-selected, :has(> input:checked)) {
		border-color: Highlight;
		box-shadow: inset 0 0 0 1px Highlight;
	}
	.cpm-radio-card:has(> input:focus-visible) {
		outline: 2px solid Highlight;
		outline-offset: 2px;
	}
	.cpm-detect-flag, .cpm-conflict-pill {
		border: 1px solid ButtonBorder;
		background: ButtonFace;
		color: ButtonText;
		box-shadow: none;
	}
	.cpm-dup-compare, .cpm-local-dup-list {
		border: 1px solid CanvasText;
		background: Canvas;
	}
	.cpm-dup-ver-value.is-new, .cpm-local-dup-item-new {
		color: Highlight;
	}
}
`;

	function ensureCss() {
		if (typeof document === "undefined" || !document.head) return;
		const style = document.createElement("style");
		style.id = "cpm-style";
		style.textContent = CSS + catalogFallbackStyle();
		document.getElementById?.(style.id)?.remove();
		document.head.append(style);
		return () => style.remove();
	}

	function isDarkMode(ctx, rootEl) {
		// 1. Check DSH ctx.theme service
		try {
			if (ctx && ctx.theme) {
				const t = typeof ctx.theme.getTheme === "function" ? ctx.theme.getTheme() : (typeof ctx.theme.current === "string" ? ctx.theme.current : (typeof ctx.theme === "string" ? ctx.theme : null));
				if (t === "dark") return true;
				if (t === "light") return false;
				if (typeof ctx.theme.isDark === "boolean") return ctx.theme.isDark;
			}
		} catch {}

		// 2. Check HTML / Body attributes and classes
		try {
			const html = document.documentElement;
			const body = document.body;
			const htmlTheme = (html.getAttribute("data-theme") || "").toLowerCase();
			const bodyTheme = (body.getAttribute("data-theme") || "").toLowerCase();
			if (htmlTheme === "light" || bodyTheme === "light") return false;
			if (htmlTheme === "dark" || bodyTheme === "dark") return true;

			if (html.classList.contains("light") || body.classList.contains("light")) return false;
			if (html.classList.contains("dark") || body.classList.contains("dark")) return true;
		} catch {}

		// 3. Inspect computed background of settings container or parent elements
		try {
			let node = rootEl || document.querySelector(".cpm-root") || document.querySelector('[role="dialog"]') || document.querySelector(".settings") || document.body;
			while (node && node !== document.documentElement) {
				const bg = window.getComputedStyle(node).backgroundColor;
				if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
					const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
					if (m && m[1] !== undefined) {
						const lum = (parseInt(m[1]) * 299 + parseInt(m[2]) * 587 + parseInt(m[3]) * 114) / 1000;
						return lum < 150; // true if dark, false if light
					}
				}
				node = node.parentElement;
			}
		} catch {}

		// 4. Default: check document element / body text color
		try {
			const fg = window.getComputedStyle(document.body).color;
			const m = fg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
			if (m && m[1] !== undefined) {
				const lum = (parseInt(m[1]) * 299 + parseInt(m[2]) * 587 + parseInt(m[3]) * 114) / 1000;
				// If text is dark (lum < 150), then background is light!
				return lum > 150;
			}
		} catch {}

		// 5. Check OS/browser media query
		try {
			if (typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
				return true;
			}
		} catch {}

		return false;
	}


	// ────────────────────────────── API ──────────────────────────────
	/**
	 * @template {string} P
	 * @template {HubMethod} [M='GET']
	 * @param {P} path
	 * @param {HubOptions<P, M>} [options]
	 * @param {(frame: HubProgress) => void} [onProgress]
	 * @returns {Promise<HubReply<P, M>>}
	 */
	async function api(path, options, onProgress) {
		const { signal, json, ...init } = options || {};
		const ensureActive = () => {
			if (signal?.aborted) throw signal.reason || Object.assign(new Error("请求已取消"), { name: "AbortError" });
		};
		/** @param {string} message @param {number} status */
		const failure = (message, status) => Object.assign(new Error(message), { status });
		ensureActive();
		const wantsStream = typeof onProgress === "function";
		const res = await fetch("/universal-plugin-hub/api" + path, {
			...init,
			...(signal ? { signal } : {}),
			...(json === undefined ? {} : { body: JSON.stringify(json) }),
			headers: {
				"Content-Type": "application/json",
				...(wantsStream ? { Accept: "application/x-ndjson" } : {}),
				...(options?.headers || {}),
			},
		});
		ensureActive();
		/** @type {HubResult | null} */
		let body = null;
		const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
		if (res.ok && wantsStream && contentType.includes("application/x-ndjson") && res.body?.getReader) {
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			let hasResult = false;
			/** @param {string} line */
			const processLine = (line) => {
				ensureActive();
				const trimmed = line.trim();
				if (!trimmed) return;
				/** @type {HubFrame} */
				let msg;
				try { msg = JSON.parse(trimmed); }
				catch { throw failure("无效的安装进度响应", 502); }
				if (msg?.type === "progress") {
					onProgress(msg);
				} else if (msg?.type === "result") {
					if (!msg.data || typeof msg.data !== "object" || Array.isArray(msg.data)) {
						throw failure("无效的安装结果响应", 502);
					}
					hasResult = true;
					body = msg.data;
				} else if (msg?.type === "error") {
					throw failure(msg.error || "操作失败", msg.status || 500);
				}
			};
			const cancel = () => { void reader.cancel().catch(() => {}); };
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				while (true) {
					const { value, done } = await reader.read();
					ensureActive();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					const lines = buf.split("\n");
					buf = lines.pop() ?? "";
					for (const line of lines) processLine(line);
				}
				buf += decoder.decode();
				if (buf.trim()) processLine(buf);
				if (!hasResult) throw failure("连接意外中断，未收到完整结果", 502);
			} catch (error) {
				cancel();
				ensureActive();
				throw error;
			} finally {
				signal?.removeEventListener("abort", cancel);
				reader.releaseLock();
			}
		} else if (res.ok && options?.method && options.method !== "GET" &&
			(res.status === 204 || typeof res.json !== "function")) {
			// Some legacy host transports return a status-only acknowledgement.
			body = { ok: true };
		} else {
			try { body = await res.json(); }
			catch {
				ensureActive();
				if (res.ok) throw failure("无效的插件服务响应", 502);
			}
			if (res.ok && (!body || typeof body !== "object" || Array.isArray(body))) {
				throw failure("无效的插件服务响应", 502);
			}
		}
		ensureActive();
		if (!res.ok) throw failure(body?.error || `HTTP ${res.status}`, res.status);
		if (typeof document !== "undefined" && body?.ok !== false && !body?.error && /^(POST|PUT|PATCH|DELETE)$/i.test(options?.method || "") &&
			!/\/(verify|oauth-status|inspect|tools\/toggle)$/.test(path) && path !== "/sources/ensure") {
			if (/^\/(plugins|mcps)(\/|$)/.test(path)) {
				document.dispatchEvent(new Event("uph-mcp-branding-changed"));
			} else if (/^\/(sources|marketplaces|market)(\/|$)/.test(path)) {
				document.dispatchEvent(new Event("uph-at-plugins-changed"));
			}
		}
		return /** @type {HubReply<P, M>} */ (body);
	}

	// ────────────────────────────── Smart Fuzzy Search Engine ──────────────────────────────
	function normalizeSearchStr(s) {
		return String(s || "").toLowerCase().replace(/[-_.\s/]+/g, "");
	}

	const searchFields = new WeakMap();
	function calcSearchScore(query, rawItem) {
		if (!query) return 1;
		const q = query.trim().toLowerCase();
		if (!q) return 1;

		const qNorm = normalizeSearchStr(q);
		const item = rawItem || {};
		let fields = searchFields.get(item);
		if (!fields) {
			const name = String(item.name || "").toLowerCase();
			const displayName = String(item.displayName || "").toLowerCase();
			fields = {
				name, nameNorm: normalizeSearchStr(name),
				displayName, displayNorm: normalizeSearchStr(displayName),
				author: String(item.author || "").toLowerCase(),
				desc: String(item.description || "").toLowerCase(),
			};
			searchFields.set(item, fields);
		}
		const { name, nameNorm, displayName, displayNorm, author, desc } = fields;

		// 1. Exact match on raw or normalized name
		if (name === q || displayName === q) return 1000;
		if (nameNorm === qNorm || displayNorm === qNorm) return 900;

		// 2. Starts with query prefix
		if (name.startsWith(q) || displayName.startsWith(q)) return 800;
		if (nameNorm.startsWith(qNorm) || displayNorm.startsWith(qNorm)) return 750;

		// 3. Substring of normalized string (e.g. "ab" matches "a-b-testing", "airtable", "ad-be")
		if (nameNorm.includes(qNorm)) return 600 + (100 - Math.min(nameNorm.indexOf(qNorm), 99));
		if (displayNorm.includes(qNorm)) return 550 + (100 - Math.min(displayNorm.indexOf(qNorm), 99));

		// 4. Token multi-word matching (e.g. "sec audit" matches "security testing ... audit")
		const tokens = q.split(/\s+/).filter(Boolean);
		if (tokens.length > 1) {
			const allTokensMatch = tokens.every((t) => {
				const tNorm = normalizeSearchStr(t);
				return nameNorm.includes(tNorm) || displayNorm.includes(tNorm) || desc.includes(t) || author.includes(t);
			});
			if (allTokensMatch) return 500;
		}

		// 5. Subsequence fuzzy match (e.g. "ab" matches "Adobe for creativity")
		let qIdx = 0;
		for (let i = 0; i < nameNorm.length && qIdx < qNorm.length; i++) {
			if (nameNorm[i] === qNorm[qIdx]) {
				qIdx++;
			}
		}
		if (qIdx === qNorm.length) {
			return 400;
		}

		// 6. Author or Description match
		if (author.includes(q)) return 300;
		if (desc.includes(q)) return 200;
		const descNorm = fields.descNorm ?? (fields.descNorm = normalizeSearchStr(desc));
		if (descNorm.includes(qNorm)) return 150;

		return 0;
	}

	// Publisher artwork is served by the Hub only when a card or tool row uses it.
	// The Exa and ActiveCampaign marks come from their published 32px favicons.
	const BRAND_ICONS = {
	"activecampaign": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=activecampaign&v=9c9608aa9e159eba",
	"google": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=google&v=9c9608aa9e159eba",
	"bigquery": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=bigquery&v=9c9608aa9e159eba",
	"spanner": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=spanner&v=9c9608aa9e159eba",
	"alloydb": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=alloydb&v=9c9608aa9e159eba",
	"cloud sql": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=cloud%20sql&v=9c9608aa9e159eba",
	"firestore": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=firestore&v=9c9608aa9e159eba",
	"firebase": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=firebase&v=9c9608aa9e159eba",
	"aws": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=aws&v=9c9608aa9e159eba",
	"amazon": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=amazon&v=9c9608aa9e159eba",
	"s3": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=s3&v=9c9608aa9e159eba",
	"dynamodb": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=dynamodb&v=9c9608aa9e159eba",
	"oracle": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=oracle&v=9c9608aa9e159eba",
	"netsuite": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=netsuite&v=9c9608aa9e159eba",
	"sap": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=sap&v=9c9608aa9e159eba",
	"ui5": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=ui5&v=9c9608aa9e159eba",
	"fiori": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=fiori&v=9c9608aa9e159eba",
	"hana": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=hana&v=9c9608aa9e159eba",
	"microsoft": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=microsoft&v=9c9608aa9e159eba",
	"playwright": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=playwright&v=9c9608aa9e159eba",
	"pyright": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=pyright&v=9c9608aa9e159eba",
	"typescript": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=typescript&v=9c9608aa9e159eba",
	"github": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=github&v=9c9608aa9e159eba",
	"gitlab": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=gitlab&v=9c9608aa9e159eba",
	"gitkraken": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=gitkraken&v=9c9608aa9e159eba",
	"jetbrains": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=jetbrains&v=9c9608aa9e159eba",
	"discord": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=discord&v=9c9608aa9e159eba",
	"slack": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=slack&v=9c9608aa9e159eba",
	"telegram": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=telegram&v=9c9608aa9e159eba",
	"imessage": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=imessage&v=9c9608aa9e159eba",
	"apple": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=apple&v=9c9608aa9e159eba",
	"linear": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=linear&v=9c9608aa9e159eba",
	"asana": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=asana&v=9c9608aa9e159eba",
	"atlassian": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=atlassian&v=9c9608aa9e159eba",
	"jira": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=jira&v=9c9608aa9e159eba",
	"confluence": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=confluence&v=9c9608aa9e159eba",
	"shopify": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=shopify&v=9c9608aa9e159eba",
	"canva": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=canva&v=9c9608aa9e159eba",
	"miro": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=miro&v=9c9608aa9e159eba",
	"monday": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=monday&v=9c9608aa9e159eba",
	"airtable": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=airtable&v=9c9608aa9e159eba",
	"grafana": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=grafana&v=9c9608aa9e159eba",
	"crowdstrike": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=crowdstrike&v=9c9608aa9e159eba",
	"langfuse": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=langfuse&v=9c9608aa9e159eba",
	"stackhawk": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=stackhawk&v=9c9608aa9e159eba",
	"vanta": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=vanta&v=9c9608aa9e159eba",
	"sentry": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=sentry&v=9c9608aa9e159eba",
	"datadog": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=datadog&v=9c9608aa9e159eba",
	"newrelic": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=newrelic&v=9c9608aa9e159eba",
	"honeycomb": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=honeycomb&v=9c9608aa9e159eba",
	"logrocket": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=logrocket&v=9c9608aa9e159eba",
	"rootly": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=rootly&v=9c9608aa9e159eba",
	"sonarqube": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=sonarqube&v=9c9608aa9e159eba",
	"terraform": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=terraform&v=9c9608aa9e159eba",
	"hashicorp": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=hashicorp&v=9c9608aa9e159eba",
	"cloudflare": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=cloudflare&v=9c9608aa9e159eba",
	"fastly": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=fastly&v=9c9608aa9e159eba",
	"42crunch": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=42crunch&v=9c9608aa9e159eba",
	"aikido": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=aikido&v=9c9608aa9e159eba",
	"endorlabs": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=endorlabs&v=9c9608aa9e159eba",
	"endorctl": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=endorctl&v=9c9608aa9e159eba",
	"zscaler": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=zscaler&v=9c9608aa9e159eba",
	"mongodb": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=mongodb&v=9c9608aa9e159eba",
	"redis": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=redis&v=9c9608aa9e159eba",
	"clickhouse": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=clickhouse&v=9c9608aa9e159eba",
	"cockroach": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=cockroach&v=9c9608aa9e159eba",
	"duckdb": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=duckdb&v=9c9608aa9e159eba",
	"qdrant": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=qdrant&v=9c9608aa9e159eba",
	"pinecone": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=pinecone&v=9c9608aa9e159eba",
	"upstash": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=upstash&v=9c9608aa9e159eba",
	"zilliz": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=zilliz&v=9c9608aa9e159eba",
	"supabase": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=supabase&v=9c9608aa9e159eba",
	"elastic": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=elastic&v=9c9608aa9e159eba",
	"convex": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=convex&v=9c9608aa9e159eba",
	"databricks": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=databricks&v=9c9608aa9e159eba",
	"snowflake": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=snowflake&v=9c9608aa9e159eba",
	"datahub": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=datahub&v=9c9608aa9e159eba",
	"nvidia": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=nvidia&v=9c9608aa9e159eba",
	"amd": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=amd&v=9c9608aa9e159eba",
	"apollo": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=apollo&v=9c9608aa9e159eba",
	"auth0": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=auth0&v=9c9608aa9e159eba",
	"salesforce": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=salesforce&v=9c9608aa9e159eba",
	"agentforce": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=agentforce&v=9c9608aa9e159eba",
	"adobe": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=adobe&v=9c9608aa9e159eba",
	"aiven": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=aiven&v=9c9608aa9e159eba",
	"altimate": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=altimate&v=9c9608aa9e159eba",
	"amplitude": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=amplitude&v=9c9608aa9e159eba",
	"appwrite": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=appwrite&v=9c9608aa9e159eba",
	"buildkite": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=buildkite&v=9c9608aa9e159eba",
	"circle": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=circle&v=9c9608aa9e159eba",
	"ckeditor": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=ckeditor&v=9c9608aa9e159eba",
	"codspeed": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=codspeed&v=9c9608aa9e159eba",
	"confidence": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=confidence&v=9c9608aa9e159eba",
	"spotify": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=spotify&v=9c9608aa9e159eba",
	"dropbox": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=dropbox&v=9c9608aa9e159eba",
	"growthbook": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=growthbook&v=9c9608aa9e159eba",
	"jfrog": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=jfrog&v=9c9608aa9e159eba",
	"pydantic": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=pydantic&v=9c9608aa9e159eba",
	"lovable": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=lovable&v=9c9608aa9e159eba",
	"mapbox": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=mapbox&v=9c9608aa9e159eba",
	"mergify": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=mergify&v=9c9608aa9e159eba",
	"mlflow": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=mlflow&v=9c9608aa9e159eba",
	"paypal": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=paypal&v=9c9608aa9e159eba",
	"render": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=render&v=9c9608aa9e159eba",
	"resend": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=resend&v=9c9608aa9e159eba",
	"runway": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=runway&v=9c9608aa9e159eba",
	"sanity": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=sanity&v=9c9608aa9e159eba",
	"servicenow": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=servicenow&v=9c9608aa9e159eba",
	"shippo": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=shippo&v=9c9608aa9e159eba",
	"confluent": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=confluent&v=9c9608aa9e159eba",
	"twilio": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=twilio&v=9c9608aa9e159eba",
	"epic games": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=epic%20games&v=9c9608aa9e159eba",
	"unreal": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=unreal&v=9c9608aa9e159eba",
	"val town": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=val%20town&v=9c9608aa9e159eba",
	"workos": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=workos&v=9c9608aa9e159eba",
	"you.com": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=you.com&v=9c9608aa9e159eba",
	"zoominfo": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=zoominfo&v=9c9608aa9e159eba",
	"zyte": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=zyte&v=9c9608aa9e159eba",
	"qodo": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=qodo&v=9c9608aa9e159eba",
	"stripe": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=stripe&v=9c9608aa9e159eba",
	"postman": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=postman&v=9c9608aa9e159eba",
	"airwallex": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=airwallex&v=9c9608aa9e159eba",
	"higgsfield": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=higgsfield&v=9c9608aa9e159eba",
	"magnific": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=magnific&v=9c9608aa9e159eba",
	"heygen": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=heygen&v=9c9608aa9e159eba",
	"greptile": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=greptile&v=9c9608aa9e159eba",
	"laravel": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=laravel&v=9c9608aa9e159eba",
	"expo": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=expo&v=9c9608aa9e159eba",
	"fiftyone": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=fiftyone&v=9c9608aa9e159eba",
	"firecrawl": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=firecrawl&v=9c9608aa9e159eba",
	"clangd": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=clangd&v=9c9608aa9e159eba",
	"csharp": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=csharp&v=9c9608aa9e159eba",
	"gopls": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=gopls&v=9c9608aa9e159eba",
	"jdtls": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=jdtls&v=9c9608aa9e159eba",
	"kotlin": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=kotlin&v=9c9608aa9e159eba",
	"lua": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=lua&v=9c9608aa9e159eba",
	"php": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=php&v=9c9608aa9e159eba",
	"ruby": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=ruby&v=9c9608aa9e159eba",
	"rust": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=rust&v=9c9608aa9e159eba",
	"swift": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=swift&v=9c9608aa9e159eba",
	"vercel": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=vercel&v=9c9608aa9e159eba",
	"zapier": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=zapier&v=9c9608aa9e159eba",
	"zoom": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=zoom&v=9c9608aa9e159eba",
	"wordpress": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=wordpress&v=9c9608aa9e159eba",
	"wix": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=wix&v=9c9608aa9e159eba",
	"windsor": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=windsor&v=9c9608aa9e159eba",
	"vibe": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=vibe&v=9c9608aa9e159eba",
	"vsql": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=vsql&v=9c9608aa9e159eba",
	"youdotcom": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=youdotcom&v=9c9608aa9e159eba",
	"frontend": "/universal-plugin-hub/api/brand-icon?kind=plugin&name=frontend&v=9c9608aa9e159eba"
};

	function getGithubAvatarUrl(plugin) {
		if (!plugin) return null;
		const author = (typeof plugin.author === "string" ? plugin.author : (plugin.author && plugin.author.name) || "").trim().toLowerCase();

		let rawUrl = null;

		// 2. From source.url (Git repos, excluding mirror mono-repos like anthropics/claude-plugins-...)
		if (plugin.source && typeof plugin.source === "object" && typeof plugin.source.url === "string") {
			const m = plugin.source.url.match(/github\.com\/([^/]+)/i);
			if (m && m[1] && !m[1].toLowerCase().includes("anthropics")) {
				rawUrl = `https://github.com/${encodeURIComponent(m[1])}.png?size=80`;
			}
		}

		// 3. From homepage (excluding mirror mono-repos)
		if (!rawUrl && typeof plugin.homepage === "string") {
			const m = plugin.homepage.match(/github\.com\/([^/]+)/i);
			if (m && m[1] && !m[1].toLowerCase().includes("anthropics")) {
				rawUrl = `https://github.com/${encodeURIComponent(m[1])}.png?size=80`;
			}
		}

		// 4. Default author handle
		if (!rawUrl && author && /^[a-z0-9_-]+$/i.test(author) && author !== "anthropic") {
				rawUrl = `https://github.com/${encodeURIComponent(author)}.png?size=80`;
		}

		if (rawUrl) {
			return `/universal-plugin-hub/api/icon?v=2&u=${encodeURIComponent(rawUrl)}`;
		}

		return null;
	}

		const BRAND_ICON_KEYS = Object.keys(BRAND_ICONS).sort((a, b) => b.length - a.length).map((key) => ({ key, token: ` ${key.replace(/[^a-z0-9]+/g, " ")} ` }));
	function createMarketplaceIconResolver(installedByName, sources) {
		const markets = new Map(sources.map(source => [source.id, source.url]));
		const resolved = new WeakMap();
		const identity = (plugin) => {
			const source = plugin.source;
			const relative = typeof source === "string" && /^\.(?:\/|$)/.test(source);
			if (!relative && !["url", "git-subdir", "github"].includes(source?.source)) return null;
			const dir = relative ? source : (source.path ?? "");
			if (typeof dir !== "string" || /^\/|[:\\]/.test(dir) || dir.split("/").includes("..")) return null;
			try {
				const repo = new URL(relative ? markets.get(plugin.sourceId) : source.url);
				if (!/^https?:$/.test(repo.protocol) || repo.username || repo.password || repo.search || repo.hash) return null;
				const pathname = repo.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
				if (!pathname) return null;
				const repoPath = repo.hostname === "github.com" ? pathname.toLowerCase() : pathname;
				return `${repo.origin}${repoPath}\n${dir.split("/").filter(part => part && part !== ".").join("/")}`;
			} catch { return null; }
		};
		return plugin => {
			const installed = installedByName.get(plugin.name);
			if (!installed?.icons) return plugin;
			if (resolved.has(plugin)) return resolved.get(plugin);
			const own = plugin.icons;
			const missing = theme => !own?.[theme]?.length && !own?.portrait?.[theme]?.length && installed.icons[theme]?.length;
			const light = missing("light"), dark = missing("dark");
			const key = (light || dark) && identity(plugin);
			const samePlugin = installed.sourceId === plugin.sourceId || (key && key === identity(installed));
			const result = samePlugin && (light || dark) ? {
				...plugin,
				icons: {
					...own,
					...(!own && installed.icons.themed ? { themed: true } : {}),
					light: light ? installed.icons.light : own?.light,
					dark: dark ? installed.icons.dark : own?.dark,
					previews: { ...installed.icons.previews, ...own?.previews },
				},
			} : plugin;
			resolved.set(plugin, result);
			return result;
		};
	}

	const pluginBrandArtwork = new WeakMap();
	const ANTHROPIC_MARK = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 38 38"><path fill="#f4f1ea" d="M0 0h38v38H0z"/><path fill="#18181b" transform="translate(2.2 2.2) scale(1.4)" d="M11.98 5.95H8.33L3.63 18.07h3.69l.97-2.58h3.72l.97 2.58h3.69L11.98 5.95zm-2.82 7.15 1-2.66 1 2.66h-2zM16.68 5.95h-3.69l4.7 12.12h3.69l-4.7-12.12z"/></svg>');
	const CONTEXT7_MARK = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 38 38"><path fill="#09090b" d="M0 0h38v38H0z"/><path fill="#fff" transform="translate(7 7)" d="M6 5h4v2H8v3l2.5 2L8 14v3h2v2H6V5zm12 0h-4v2h2v3l-2.5 2 2.5 2v3h-2v2h4V5zm-6.75 6h1.5v2h-1.5z"/></svg>');
	// 64px derivatives of the bundled Fluent Emoji artwork. See assets/licenses/fluent-emoji.txt.
	const CATALOG_FALLBACK_ART = {
	"brain": "data:image/png;base64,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",
	"compass-tool": "data:image/png;base64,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",
	"chat-circle-dots": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAL9ElEQVR4Ae3BD+zmd2EX8Nf7+31+d7+7lnUT12rdKAIObhjssBjDn00nZG7QaXU0EEZYhpRQjRpN3Iy4lEUT41x0BRNHkEBXpqFzSqitgE1M1ML+tGPUCgNmN3FIGqAdtHf3u+d5Pm+f3/3uX69X2h5lZtm9Xi644IILLrjgggsu+AMqfg/cdtttW894xhWH9m9vH1osFs+cpumyKfnmsl9t9GjbB0f7f8d6fd/RnaP/855PfOLTr3nNa9a+weIb4LrrrvOW66//rosuuvjqrcXWyxeLxYsWi8X2PM+SSWIjTqu2Whs1xrBerx8aY/3R9Xr9kSNHDn/g0KFDn/YNEE+hO++88+mXfPO3/Oj+ffveuH//9nMXi4Vpmk3TJIkkkniU2qjaaNVGq6qtMYbl8tivrlardz3wwAM3v/CF3/Wwp0g8Be6886OXXnLJJT++f//2dfv2779oMS/M0yTTZJomEUlInFPrpCq1UXVCq63RYbVafmm5XP7zBx984GeuvPLKh3yd4utw++0f3rr88j/ytw8cOPDW/fu3v2meF+Z5NmWSaZJEEklEHBd76izVOqFOqjquNqpqjGG1Wn7h6NGjP3bXXb/6c9dee22dpzhPv/wrv/KCiw5e/N7t7e0rtxZb5nlhmiaZJlMimSQhERuJeLTWCXVKq85Up9WuttZj7dixnY88/PBDbzx06NDnnIfZebj77l+77uKLn/bvtrcPfNvWYss0L0yZTNMkiSSSiCAiHlOdUifFcUVsBLEniIRMsZgXz97a2nrD9ddff++NN974GU9SPAkf/OAHF9/+7VfcePDgwbdsLbZM88I8TZLZNEUySSKJCInYSMSuOK1aZ6hdtVEbdUocFyekTqpqh/V6NY4cOfL3b7rpvf/0hhtu8ETNnqA77rhj/+WX/7H3Hzhw0esXiy3ztDBNk2QyTZMkImISQcSuiF3xCHVcnaEoVY9Q4kwRe5KQmDJlsZhf8fzn/8lveclLXvyhW265xRMxewI+fMcd+y679LJf3N4++IOLeWGaZtM0mzJJIiYRSSQRIUHERlEboWidVBstdULVOdQpsSskgohdUybzYvFnL7v00m899J2Hbr/11ls9noXHcdNNN+WyP3zpe7b3b79ynhemaZZMIghiT2gQFUpCnaH1KK06qZQ6Ux0XFEFDCCqkiF1zZtvbB69/xSu+7wG81eOYPI4XvODKt21vH3jtPG2ZMotJBHFcQ0Npo0VROmhpaWlpaemojmppaauDFq222mppGYOWDtpSOlA0NAiZTNPswPaBf/Cbn/3NN3gcs6/h7rs//soDBw7+q8W8lWmaTZkkkyRiEpFMIogI4hEaWoraU2eoXa0T6qTaKHFC7akT4qTERuwKMk3mefqLb37zm297+zve/gWPYfYYPvrRX7rs4ouf9qHFvHXRNM2mzJJIJhHJJIIgYrIrdsVjqhPqlFK76tFKnVYbUSdFbJTYSOwKkmkxTdP3vP51P/zun33nz66cw+QxXHzx025czFvfOmUWE0JDg9Co0NBoS2lpq6WlRVGUttpqaemgRUtpaWlpq6VoaWlp6aCDDjpoaVE0iGSytbXveX/o6U//SY9hdg533/3xP7e9feCn5mkhmSSTiGSSREwkIiIkIo6rR4hHqzO0zq2KoPbEaRGnRRB7EhsRJJHkRW9605t+4R3/8h1fdJbJOezft/2PpywwidAgNDQ0NDQqlLZaWgwUpaWlpaVFUYxSWlpaWtpqUVoUpaVFaaulpaWlpaWltRHEPC+2Dhw4+I+cw+Qsd9/16y+a560XR2i0oWgoGrVRe0pLizquaGlpaWlpaWlpKVoURdHSaFEURVHHtbShKC0tLRptaLRoxGRrse8v3/s/PvUcZ5mcZWux/5p01hFtdEQbHdFGi4ZGS4uiFC0tLS1KS0tLS0tLS0tLS0sbLUpRFEVtNNSe0qIoHXRg0NJGSxvJPB3YPvhDzrJwts7P6ggJsSeIE+KkiF21kUg9Sn0tQZ1bqBOK2NUQoTSkUSfFKUWc1mB6nrMsnKXr3D+miEhICBKmCSkJcVxsBKXOR+ypxxIh9pQiQaMhpQhqowjquJbRWq/6gLNMzrJajv/YNR100DUddNRYVwcd1VZbLS2KoiiKoiiKoiiKoigaGoqiTqmNok5p47jaCI2WlpYOxqixZqxrtRx2jiw/7CyTs/zGvZ/8yGo17hmDDsZgDMZgDMaggw46aFFaWlqUNgiCIDQIQkNDUWcIgtDQ0KggNIjjaiNaFEVpaelgjFqvh2M7y8/+1n2f+bCzTM7y2jf+pbE8tv57HXTQ0kEHHYxRY1QHLS1tKGojKna1tLS0FC0tRVFR0UYbiqKo00prT20EoSgVRUtLR3UwRq1Ww5EjOz/5qr/yfWtnmZzDVS959n9aL8f7x6CDlrY6qqPGYIzqqA46qqUNRVEUDQ0NDQ0NDQ0NRVEqKioIDQ2C0CCU1kYQikZLB2MwxrBeDTtHdj72G/fe+z7nMHkMR4/u/I2OfqGlgw5axqCjxrrGmjGqgw6UFg0NDfUEBEFoKErrtKLURkODaGlp6agOOqqjxrqO7SyPPfzQkeuu/ZGrh3OYPYZ3vffth9/4hr/18XmaX0cmpYIgiF1pEEkQe2JPJEEQBEEQBEE8QoIgCCJCgjgp9tRGHddWW2MMq+XK4cNHf/xPv/TZ/8FjmHwNV73sijtWy/VbO2gx6KCjOhhrxqgxaqwZg45o0VBaWlo0NDQ0NBRFgyA0NDQUpWhpQ0PpoIMOOmoMxqj1elgt1w4f3vnAJ++556d9DbPH8cJnPO+/X/7M7/jjyfSnHBfqtEbErtQJQexKgyDOLQgJgogzBaGhoSgaLS1aLR011rVeDUePHPvEg1/+3auvfu3LdnwNs8dx63+51WuuedNt2/v3/5lkeo7aCLURJ6VBRBCExnFFg4ggCOKUok4IgiCOK0pLS1tKR7V0DGNd69XazuFj9331Kw+//Lt/4Du/6HHMnoD3/pt3rF9/7V//91tbWy9NcgWxJwiJ2EjEhNgTiobaUxRF0dDQUHsGiqK00dKiGNXSVkeNUev1sFqtHT2yvO+rX3n4e1/2/c/9nCdg9gS9++afWf7wD73lF7b27XtxkmcKEklEEEkQhAbREa09paWig5aWlqKNlpaWDlraamlpawzaGqPGqPV6WK3Wjh5ZfuKrXzn88u9+1Xd8zhM0exLe/b4bj73ur173/n379101zZ6TkJCQRBIRMSEUDYMOOmjDQKOlpaWDDjrooINR2uqgg44ag44a6xrrWq+G5XLt6MPHPvCVL3/1B//8Nc/9oichzsN/+9BnLvqmSy7+tWnKn0gmUyYxSyYxS0JDo60WrVMS1LlV64Q6qUqrNlqjw1gPy+V6Z+fosbd+6rP3/PSP/s0fqCcpztOv/9Jv/9hisfVPYmEyi1kyi0k6qTAYg45q6xFio46rE6pOql1VaqPaamuMWq/Xljurjx09euy677nminucp4XzVKv7ZCEqiZjEJJ3IJCNajOqgpa1HCupMtdHaVRulqq2OWo9htVz/9nJn9ROf/V+fvPlH/s5fGL4OC+crlglJxGQyiUnM2mhpaemggzpbEW2dVBulaKutjhqjVsv1Pavl+l88eP8Xb37Vm59/zFNg4byNRRJTJpPJZBazdpJGi1Fd0zUtbVAn1WltEW21dNQYjHX/93o9PrDcWf78zf/5H37sne98p6fSwnlK5gMRMUtmMdNJOhmDMWq9ZHXM58c6H4up4o/Sb8OlSbapttoaYyzb3t/ht8Zw7xi9a7mz/K//+va3f+o977mhvkEWzt9BJjGbzNJJx2QM1qs6dnR8enl0fcP/+Z3Pv//qv/astTO8+tWv9soX/t39z3rm87azcf+XPn/sF2/9t0fed/vb6vfYwnmK+UA6Y6azjlivarnTLxw7unrbl+7/8ru+93WXr5zDLbfc4pZbbtnBjv/PFs7XmNMxk9kYsTrWw8ud9T978MGHfuql1zz9Ib9PLJyn9TH3jk5Ww2q9XN105PDyJ676/qf9jj9I7vrI7171y7c+cLkLLrjgggsuuOCCCy74fef/AfaPhwf4TzjtAAAAAElFTkSuQmCC",
	"microscope": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAPjUlEQVR4Ae3BCZSeVXnA8f9z733f99szyUxWQhIINdSAHAwS2SGAiBAC0QQEBYkFK0jRtopUEURAkUJTRKtIWVQCCAKyY5SlCFgKnhxFxYVUCJONZDLbt73LfToTBMMwwAS/RM4pvx9vectb/l8T3qQWLlwYTZo0ac9SqfTseeed9zRbiPAmtGDBwjHlUvm/SqXSzEKxmEVhcGmapZ87//zz67SY4U2oWCxdXiyUZ+ItcT21WaqfClz4+Be+cPYutJjlTea4Yz90YqVUPtOIAy84E1IslIhyubHAR/bdZ5/HHnzwweW0iOOv6MKvXDiubfTo40ql0gG5KLedddYuf3r51Gf++CyagRGLEUe9P6ZebaKS5RLf+CywlBZx/BV85jOfcRPGT/iXSmXUGZVKpZDPF4iiiCAImDVrN6ZOmcbPH19Gs55ixBA3U+K4SZolxFm9nxZybGWf//wX8h3t7be0tY0+pFgoEUURgQuxxmGNwznHNpO2Yfz7xvOrJ5/i6d/9kSRNSNOURqOZ1pr1L9FClq1owYIF7Dhjx++OGd1+ZLFYIgpzBC7EWYc1DmcdzgYEQUgul2Py5G1oG9NG53OdVKs1ms3Gl5b84MoltJBhK3r37nssGlVpO6aQKxLaCGsCjFgEixGHNQHOhoQuIgxy5KI806dvx1EL5zJ1+ja/6K31nEeLGbaSL1/wlenlcmVxoVDCuRBjHAaLqMVgseJwNiQMIsIgIgxCAhcQuJBRlTYOes8Bk4497v2WFjNsBWeeeaatlCvfKZUq5dBFWOMwWAQDahC1GHE4E+BMgDUBRhyCRbAIBmfDjrbRY/ajxQxbwfhxE84sl0ftGYU5nHEYsYgYBIMRi2DBW/AG9YJm4FPIUiVLPD5V8IJgdqXFHFvYVy+8aLdyqfKFfK5AYAOMsRixGLEYsRixGHGIGrJYSfBoliICiuLVk/mMNPH4TNtpMccWdO4Xzy2Uy5XvlYrlIHAhxliMWIwYjBiMWKxxWGMRLD6DuJmRxh4xgHgUJdOMJE5J4rSfFnNsQZO32faiKMzNCIMIaxxGLCIWEYsRizUOaxxGHEYMqOBTJVMPKIii4sk0pdmMqdeav6LFHFvIbT+8433jOsZ/3GfQtb4LIxYjFiMGg8WIwxqHNQ4jBlRAQb3ivaLe49Xjych8Qn+11ujq6voJLebYAm644caOtkrbf5ZLoyQfFRk3ZiKdnZ00Gk0MFmMs1jiscRixCAYQVBX1oF7xXskyT5qlNJMG1Wrt6o+fvqibFjNsAe2j2y8aVRk9IQpzOBtQyJeYscNMJo6fjIjBGou1DmMsIgZBUA/qQVVRVbz3ZFlGmqSkPmHstqXxd95x1+60mNBil/zr4mk7vX3nP0zddnsbhXkCG2JNiBWHEUejXue5zhV4D9Y4BEG9oN7jvZJlHu8zsjQjSWMacYNyhyMsWDwpaRrfW6vXPn3Y4e/7JS1gabH5Ry34KCrvzRJlVHkMgY0wxmHEYY0lH0aM62gnyzyNRoxgUFW8B+8VVcV7T5qmxHGMWGVUWwVrA6yxWOt2CKPwpGOPPTY6+D0HP3TLLbd4/gKWFpt/5IJ/KORKO6WJp6e7h3xUJB8VscZixWAtOCO0lUsUcjl6eqv4zKOqqCree7IsI45jqv01xDuS2KMerHU4F+KsM0EQ7FsqFvc/av5Rd1x//XU13iBLix01b+EpubC4ncWBF3q6e0gTT6U4GmcEa8AIoBAGIW2VCrV6k0ajifcen3mSJKa/v5+1K3pJmpA2PWkzI008ghCEAYELcEEwNQyDee//wPxblyxZ0ssbYGmxIw5fsDAK8m8zWASLwdGoN+jp7qaULxO6ABFAQRVEDZVSBSOW3r4+kiShVq/T+ezqmzv/0LWyVq1PiZPUeA+aQpZ61CtBEBCGIc65dufsYUfMm3f99ddfV2MzWVrssEPnz4pcYQ+jDlGLqEXU4lOla30PooZCrgAK6sEreA9BkCefK9PVvZ5169c+tnrdikPPu/wTV8+actCVzWaSNZrNdyoagKAZqCpBEBBGIUHgOpwzu++3937X3nrbrZ7NYGmxOfsfplFQ+LBoAN5i1CLeIN4iaunvq9PbU6OYKyJiUYUsgyRVkiQhTdPqmudXHfKpc05cx4BHn7qr76e/vH3pbjscfF0cJ7My/BRrLIIwKIwcYRTinJsWFaLsmmuufpDNYGmxjo7Rq0dVJvyjs6UAb8AbRA14A96ANyRxxvqubkQsgcuRZtCME3p6u1mzbvVpR//9QUsZ4pEn79qw85Q9vydGJqnwTmcdRgRjhDAKCUKHGNnryCPn3bhkybXrGSFLi+0+e/YnGo364YXcBNQ78AZNDZoJmgmaCd4rWebp7u6mr7+KtSG1epU161bdesPSr52xbNkyhvPYUz/22287/fZcWNnWWLNr4BxGDC5wRLmQILBW8ZOvuvrKGxghS4vNnr33F5uNeHpvbx+5XDuaGXwq+ASyVMlSJU0z0jQlSRP6+ntZtbqT3t6+Zeu6nj/ynK9+usFrWPbUz9h5+uy7gzA4OAjDyYFzWGuIciFB6BBhxtwj5v7guuuWrGUELC22y67v/miWmmnV3j42rNuADSt4b0gTT5JkxHFCM05oNBrUazX6+6r0dPf8YEXnM/NPP+/oHkbgsSfv87vvsv/DLghOjqLIBs4Rho4oF2KckcynevU1V93FCFhabMaO79yhmZh9ySxpLWbts8/R09dL5oUshXqtQa1ao9pfrVb7a3f391VPO+PSY75y/2O3N9kMDz9x77p9Zh8yIQpzu0dRSBA4cvkQG1jSLN5u57fPvOSepfcor8MxQtM+co6MPeKTMwIj2SOL5/2eBx5gOL091cUqHC/ipkTikMCzdv1ynun8BYWo+Pmdpu13s8+y+oaeVc9dfsdnU/4CffXuxZW4ckqcFCVupiRxhosCoiA/drsddtgN+G9ehzACe1z5bD4cN/EO59wcBvnsEZ80F90/r/hbhnHQfn83NbP2MiNyqBVvndeVTvXc2+6/4lu02EVnX/XY+I6J7xozukL7uDbKo/Ok2mDt+lX/9J5D51zC63CMQDhm/DHOuTkM8oDaPa3L//zA25qffu43//Mfvz1jb2UTP37wimeAue/d42Ol0IWl59evWfPor29UtoDUxz9JffquzHuyJEMzRYzF2WAnRsAwEioVBikvUS8FCL8+ecd337nv93smMox7Hv1W/20PXbb60V/fqGwhqU9+6TVD1eO94j2gIJipjIBhBHxv4xafaJVBCiiggALeHhq68i8OuKl+FH8FqY9XKh5FUVVQQAWQMYyAYQQeOqHybLKhMTdr+NUooLxAAQX10mE1d/Oc7ydX7nnN6jJblY/FKCICAqqKegVVxwgYRuinxxfub67c8I6kL71VPeABBRRQUA+SuRML4dhlc77XvxdbiXWuZKzBGMGIMMir4r02GAHLZnjurq/Wnvnjmhsm7XRQp7F2jhgJUUABBRTwMtpocML2R50ZTjjgQw+tuPsyzxZ0yMFzDxxVHj23mC+QLxYIQ0emKbV6ddl3l1y1hNdh2FxPXM7DiwpX1FZ17Zr0Jz/DAwoo4AEPmmE1dZ8rlKc9etAV63ZkCwrDaFYYBDhnsdYCSpZlpGnyNCNgeYM677moqzjt8GtcaVRmjdtHEIMCCqiCKmRMEtyi6XP/uWfsrP0e73zgWlrpgx88Wbafst1lbZW2UYV8gUIhB0ZJ0iY9fd3fuuGma5fxOgx/gV//2+z0kY+Vz+1bs2avpFb/HV7Be/AevAf1aKYFzYLLKuP3uPOgrz8zkRaaOWPHOaVSeUoYBoRhgFgh8xnNuEFvX8+DjIClBVb+6OLO3N/OvyoIw3br7CwBQRVUQRW8RzP+RjQ4Yfqhpz+9/O5LfkMLHDnv6G+3j+rYvpgvkM/nsVZIsiZ91Z4nFxx3xAWMgKVF1j98ebLinovu6Ji96Anr7IHWmBJewXvwHtSD1wLeHD39vZ+cuv2Bi+5bvvQbMW/Ql8//9/njOyZ8tlIqk88XiHIhmaY0kzrdPV0X33jz9Q8zApYWW3nfpb8rzfzAd6yzM5xzM0QB9eA9eA/eo55dRcKjpx98yhPLl35tBZvpnLMv3HbCuAm3j2kbUyzk8+RzOcRAkjXoq/b0r1qz6oQ7776tzghYtoDnH/l2dcX/pte3T3/bSufMAcZIiHpUPagH79HMjxY1J0w/+NRw8t5HP/TMA1d6RuDssy7omDRh0tKx7WO3KxTy5PMRNjCkvkkjrrFhw7qLTzzpw3cwQpYtpesxVj74jZ8XZ869yVrzLuvsZFEPmoFmoB7VzKjXfZ3NHbr9gSc9tPy+b67jNVxw/sU7TJw46UdjO8bOLBTy5HIhQehIfUyc1unu7ersXNV5zL333hMzQpYt7PmfXdNVjyZdE1Uq3jn2FjKjGqMaoz5GNcb7eBJeF00/8KPdxULH42t//1M2deqpp9rjjz/p5AnjJtzU0d4+OV+IyOUigtDhNSVOm/RXe/X5dWuP+cRpp/yKzSC8iv3335/Zs/eaWyyUTnYu3M0Y2wZiQIQBqgxQBikDlJeoMkABYYAiIiAgziEioKCKMEDAiCKAEQVNEwGUl5EBThhCBAGUAaqoagIogrfWdBsrj2c+vfy22394+wMPPMBwhGGcdtrpUceYsd8tFUYtyAUFnA0xxiCAMkB5FQoIqKK8DuUVFGVYCgoIoCjDUjZSFBEQIxgHYj3NtP79rg3rjj/rrLOaDOEYxviO8d8u5toW5FwRSwiZoCkor0F5iTJIeRllWMoQqgylvEB5kYLyCsogRQEB1ApBLqCUCxcyWprA8QxhGeKLZ5+3dyEqL87ZEk4iQHgZZVjKAGUTAggggAACykbKa1ABhEHKqxFQYZAylPAi9eBTMMYSRsEue++z10+WLv3Rs2zCMEQU5E9w5LASAAYQQAABFV6NMBICCIIgvB5BEITXIgjDEUAYpF5JGh7jHVGQP4EhHEMY3DtELYJB+DPlRcKwFARlkDIMZQhBAGWQspEyDOHPlI2UTQgCKMorCYN8qmQJaCbvYAjHUJmtambwAhheSXmJMpSA8ifKppQByqsQXqAMUgYowxBAGaTKEAIom1JeIAKN/oRaLa4yhGOIuF8We+/3zSSzIsorKMNTXkYBYYCCMgzlJYoCAigbKUMoyp8oL1EGKS+nqLIJRVHitJFVk8ZihhCG8bkPfnM3Sd1c1JRFETYSXqK8nPJKygABlBep8nLKKykoL1I2UjZSBimDVPkTRRmgyosUZSMFRdX7rC/2jdsvXfqPj/OWt7zlLZv4P/ZG0Hs5+l2vAAAAAElFTkSuQmCC",
	"graduation-cap": "data:image/png;base64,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",
	"notebook": "data:image/png;base64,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",
	"translate": "data:image/png;base64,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",
	"briefcase": "data:image/png;base64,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",
	"identification-card": "data:image/png;base64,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",
	"scales": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAARrUlEQVR4Ae3BeZSdZZ3g8e/veZ73bnXrVtWthZBAQsgEGBEEVFCOjWB7tMUAI47QiArKgQwirZ524fQAE4UWXFsQ0yRR6AYZewoOKCaZo6za47Td40a3BBCUTciitdxb9777+/wmgaRPrKmEKsHKH8Pnw8te9rL/rwn7wLPfOaNcqoz912pTzygPlDDV6qiYoStlv3Up88yxDwzI+NesnXyP9YrRBpR7LkOypcB7mWeGeZbeedaBFfTsIDOYuARJH2S94PVsffyCA5lnjnkmabQIa0SzMhRVxBjQSSjF4uPGIuBp5pFjnsWJPFj1vqM+qKur4VJFonF8yXcimg8yzyzz7KrbH07/8s2Hb8269pQ89lIkShY5H8eNDzZOvvWfmWeWfeDqjb/82dvf/tFqWCx5Q9F4LdnIWz87ctpffYF9wLGPTNQXhVpvMLB0KaWeesg+YthXrMUGJawrIcayrxj2Ea96AMaACMaYA9hHDPvAP6wbfWOe5eeBgAjlcvm87m/iE9gHDPNs9IbR/sC6m1CsouyQZbm11t009kSrn3lmmGclW15dcqXFvijYQVVpT7boTHWWVIPKauaZYR7d/vffOrtSrp4FQhwlqCpePRPjEzz79LNkWXbW1G+is5lHwh9I7ztXonq43FQD1wl6Hx469HrPXtz2d7cf1FOu/bxSrvb9busY7XbrV4cctnzZ4iUH8eSvn/xVOBUtW3rIUhYduLCVF8VR/UvqT7AXT9/zPhPU48OqjSBvHLb8UZFVyh/A8gfw95x2EKVtdwW1iatcT3hRtRSfcflHXnv/p7/8b79lBqM3jLpqqfrtek/vIeqV8d+N/89avbqht7f3pL7+Pnob9Wse/rdHYmPN8lpPrVLrqb36gxdcfPOXrvuCZwZP3Hry4ZVg6/19va3/VmvEF0s28fZVHz/urk99/oFJ5kiYI11zARzy9L9QmnwtlQx6+6DeD770q5/98kMfLrSMKqgqXj1ZmlaiMD63Uq6sKLmAibGJ327euu3IRm/t/AX77//pxUuW4At/+YY7N64bGRz51yXLlgwftGwJHl0/OTl5Y7KdqqcocpI0pjW2hdeVr7um1tdaVuoTZGgQBobAlP+Fx4Lj5DVrmQvHXB00tQzPa4kNFFUI+qBUA+0ua5bb67v5QrwKCqgqhS1RCSpo4Ym6URFF0bnnffycLbetuRVhO+U5H/rUhVvWXfH1c7f8xt1pDLZvoH+FFLrCGYt6QcSTFUpPuo2eAGwSQFiBsA4VBzY+lgFZBvyKOXDMVZwZjELhwFXBC6TjQIfu+Dihr+IxKDsIqkpReOIw7nSi6Px3rjx9I9sJu1N2OP+y8zbecOXX3+OzdF1nsL9eKpcRAVWPL3KSKISpKQpTQFFBfC8iBWRbIUhJs/0Mc+SYq2TksSydekAKeRUmx8YhEkYkvvLMY48lo9hnAIMCCqgny73/dZQWd5xzyfu2sZOIIAigoPy7D1x63j+svvRv72232u+olIKDxUgAinqPL3LyKKAj5TPKQbooSHKCNMaEEakrP1BZ1HyMOXLMkZyxWsdWn3FmocEPXP74iHFg6kd2U5XTTvvoB37CLIkRQEFBUXb3wSsv3AasYQ+evvq8W2Lrv+86j/SYKUUah27LXH7mAW9ZrcyR4w/w44H3V/YfHBxoOqU1Pkn/Qct7Sr29w/C3zJaI8DxFmJtNi//z8KKR4Z5qHjPV7jC47JABV6tW4BvMlWGO1t+03tZrPWubg4PBeGYJXY3JyQmKLFu9edPWHuZCeI6IMFvfuvFbPb099dV9AwOMp0LXVJgcnwh8Xqx9atNTljkyzFGlWr5ocKD/WK88NT72u7BSKTPV6T4yNTm51AirmC0B4XkiwmzVe+qrBgebS+Mke2Sq1aJSq4StVuupbrt9rCO4iDkyzMGGWzYe2NtTv7JerxOF8Ye895kRIcnzD05OTBRJFH1ky8PbjmYWhOeJCCLCbGy4ZePRfY3GRyqVSjHRal0IirUm63TDD02MjZPG8ZXPbHr2QObAMEuqSk+tdt3wYLM3TbNbDz3h8O8ICigj+y/8cRiF106OjTmf52t/8+A2ywsQQNhJeEF33HiHrdd61g42B1ycJNc+/uSTPwFFUP7snBXf6XY6t7XGx3u18NepKrNlmKW7br3rnQN9facGzk2GUfxhnqOg4MVLGEaXdzvtJ7vt9muc1YuZJQFEhBfSU+25eLA58BqBJ8MovrwQRVTZpRNFfzHVmpwMO51Tn31oyzuZJcMsrL9lQ1+91nPtYH+DJIoveeVJr9rMTsIOom8799ROFEUXtSfHyeLkis0PbV3MXik7CCAIe/Odm9cvbvT2XtHo7SGKoouOfvMxHavC7k497x2bozC8pDU+Rp6m1z794LN9zIJhFurV2lUjg82FWhQ/7CStdfweRXjem9598oYk7I62J8bqqP+qqrJHCoKCgKDsiarS6Kl/dXioWc/TdPQVbzxyA9spOyioskvcidaFnakfTk1MLBTVq5gFwwv43uj3ju9r9K6sV8tpHMUXHPWnx3t2UXYSdgmj6MPRVGsi7nRWbHvkt+9ij5TZuHv0rnc1B/pXlAM7EUXRh9lJAOX3nXLhGT6Owgu6rfE0CcOVz2zafDwvwLAX629ZX6rXamtHBvtNniafXX7CkZvYjaIov+/N7z11SxpHn+xMjlGk6TVbHtrSz0xU2UHYQZnJ+pvX9/fW69c0+3tJ4/iTh590zBZ2ErZTUBV299ZzT98UR+FnpybHjM+ztU/94pkSe2HYi3q19vGR5sDhJeGXnW78GabxCqpsp+xusjP1tTSc+sdOa3x/gauZiYIo2ykoM2rU61ePDDX3x+f/ODmZfo1pVEFRppvqRJ+JO61fhu3W4c7Ix9kLwx7cNfrd5f299UubjZqmSbzysJOOjpnGe/AKCL/n5A+coUkSr0ymJpM0Cs/f9si2NzCdekB5njLd3aPfe8NAo3F+vVpK0iReeczJxyjTeFW85/+x4vx3xWkcrQxb45rF8aWbN21ezh4YZrDxGxult1a7fsFws0Ke3bjouFfezwwKD4UHX4gwzfFnnvJQnoZXh5NjRvN8zdO/eLrE7lQBRVRBld3dedOdpUZPfc3wUL/xeXL10uNf9RDTKOA9eGVGJ7z7P92fRt0bu63xivri+kcffVSYgWEG9Z7qucPN/jfVS3ZbGkefYA8KVbyCCsoMorB7VRZNPRxNtV5RDSqfZDeqBajyHFV212z0fXJkcOAVZasPp3F4FTMoAK/glT2Kou4n4qnJbXHYeVNv0XsOMxCmue+2u4cH+wceWnrAyGARdd7TV73xm8QepEpm2oKvk0tXio5w/6YTf7f/yH59fUPp4KL6d9tpO9OkqvR5UfUhWs55+PEVJ1R7Bu9tLlySBOXqUc3lA4+w3bdW//1l+y888NMHLl6KanH5olf/hyvY7p7Rew4dGWr+/IAFQ+UsnnyTiW/4gbMZ3aIhajLKWLpxLL944pUNkw2ODS5Y0Fo68u0h25tis6omElLVQINGik9y/vWBt5zV2xz+xuDCxWM2KP3HkUOGf8tuHNOceOANN2OiQboFkN9MN78ZzYCCQAphu8AAPZYVr38AbADOjeECqgMOnAVjwIgiytELb4K8EI3TSj5V+yZwDNtpHqFFjvqcIkvY5Yh83TfrY52KaycYl92LLRBb0GtUxClYYbBsWPzKnyKBg1LQRxBklByUHAQOAqs4ASu87uBbeU7BIEn1ZuDP2I1jujjdD1PwHDVCYcA7wAAlwIEJwAZgA3AWrIEAcAouB5uCyQSTgmbgUyTxaCgL2KlII3yRkkQhUafFLlkULtCihSkKjDUixoApg7FgArAOXADOQWAgEAiAkoeShyADFwuuAOvBFICCF0gaI0zjmCaP5B4nHIUAXsBb8AY821kQB6YExoF1YA1YBefBZuAysAnYGCQFcigMRDXiqfrd7OTzDJ9nxGGH9sQ4u0RRcHdFq+81muCsxxoQIyAOTAlsGfIArINMwCk4Dy6HoIAgB5eBy8F6MMpzihJ5FtzLNI5pkqx6rfd6USB5RVTBC3hAAbUgARgLxoEx4ASsQu7B5ZBnYBMwMUgGXiCrEnWHiqlw8IvspKqoL0jSmDDssks36/9iIObd1kxaCEELnBYggFrwAXigECgMFAo54AzkBjIDzoIDrAcB1FLk9TjxvdcyjWGa+ik3PZVk9U+lSZkitWhqITOQWsgsZAZSAymQAalC6iHLIE0gDSHpQhxClEBXSNt9tKeGvnLAO7/yADsJBlWlyHOKImeXV3306w900/6vhGmVLPcUPsL7LmgIPgKfQJFBUUCukAGZQCqQGkgtJBZiB1EJwgq+2yCJBj5VP/b6p5jGMYPEND+nydQb1Idvt5ph1CMKogZBwAgYoFCwHmwKPgLbBdMBEwIpFAFJ0qAVL/zf7Xz4EnYjxrKLirC7qBi+xMYca6R7vNDGuBQhQ0zBc7yACnjAW/AKXsAbKAxYB1YBi9cyse/bEErv55iBYQbDp3/Jp77vzKRo3pdldfKsTJEF+MyhuYFUIAXSAtIU0giSDsQtiNsQdvGdgrDdZKK97KedaMEph7zv8oTdiLWICCKCsY7dvfpjn0nSYuSUbnzQT6Osn7QoKLQLOgXaBu2Aj6DIIC8gA1KBxEDiIClBVKMI+4jC/e5Lk4Ezh998lWcGhj0YPvsL3awYfFvq91ub5kPkWZ08K5OnJXxq0QRIPCQJxB2IWhC2KToRcTugNXkwE+2jRqNk8YnLzrtsnGmMcYgYjDU455juiL/86/GkWHJimBw5GqVLSfOAvIjAt8G3wXehSCDzkAjEFuIADSv4Ti/x1DDdcOHaKBp628CKK7rsgWUvPv/t+4vP3vm/1n/ilNN/qEXtFVqUFmpu8blFc4svFM1TijwiTxOStEQYL6KbHPFgnB+28oALP3dl8zV/kjKDP3/bqW+s1+snVapVkiS97+9u/x8/YJqvfve+9G82/p/bxv7poQfQ5hGoGwFFVMCXkKKK5jXIK/i8QpHVSPN+0nz4x6lvntN/9l9d+/lb7y7YC2GW7lu1iqOHh19nivQdUuSvxxcHo2ndE4sn7hYUT+SU/jmT/m+HOvT9Qz+2UtmLO65Zc9l+I/t9utHfz8Rk6/I/Oeu0K9iLZ9askbLf+sbAtk5zkh1ncAeJVnrwFVUtdTzu116Cf8qlckf/5s0/klWrmA3HLJ20ahXb/Qj4ES+BoigofAECYoQXsmjlSgXuB+7nJSTMI121ip8s3da0Ll/w+ObBi3v7FvyX/uYQSTp+/WBj01dU3ZbRHw+Or1q1ivki/JH9Yu05C40N32Fd9lYb6HE20BETeJAEay0uqGADA0ZR9ahnG8iP1Je/57V++8K3fH0zf0TCH4EqPLrmz09yduqj1nVPLpW7Nih7XNlhAoc4AaMY57AuwDqDmAyIgRQBVB1FUS+8r29QGl+qvf7m7/NHILzEHl939jGO1hcDN3FiqdQmKKeYkmJLDhOUEBeAFcQaxFqMC8ABJgOJQVIwOYgCFrQMeQPV5r3Q/zFzxA0/4yUkvESeufGCqvjxvw7MxF+Ug3HrShE2yDAlxQQWCQLEBWAdWAPGgDPgLFjA5GAyMBmYAkwBoiACWgJfA98sYPDLuOalsuSamJeA8BLYdtP7DzY6eUfZjB0ZBFPYIMYEBeJAAgFnwDpwFqwFI+AMWAPWgAWsB1OAKcB6MApGwSiIAA60Cr4Bfujn0He6HHDd47xIwos08d/ff4T1rXtKdnLYBRHGpYgrwHmwgAWsgBMwBqyAFbACzoAVsAIWsIAFrIAFDGAFjICxgAMtga9A3rcV+v5Uhq95kBfB8SI54i9XXDZsXQ2xVRAP3kNWQO7BeDCAEbAC1oKz4Cw4C85CYAALYsEaMAJWwAEWsIBREAUUvIcs2Y84/BvgLbwIjhcpmVg86jO72JKWreZiKERERVARAdkOeR7GgDGCETCAETCABYyCVTCqGAXrFaOKUcUoGFFEFLGqBKpSiaUmt/Kyl73sZS/C/wUgGWpd4tk58QAAAABJRU5ErkJggg==",
	"handshake": "data:image/png;base64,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",
	"magnifying-glass": "data:image/png;base64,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",
	"puzzle-piece": "data:image/png;base64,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",
	"presentation-chart": "data:image/png;base64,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",
	"image-square": "data:image/png;base64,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",
	"pen-nib": "data:image/png;base64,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",
	"code-block": "data:image/png;base64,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D5xh8BRra+v3I8LDTz7x/ge/tba+YWNz02JR9vf3bW9vi0x7e3si0ubmhkWV/b09W1tbJpOJvf09ja3NLVVld2/X1uaWyTCxf7Cvq21tbWlld3fX5samYW1wcHBgsVjY2tpyZGd3x8b6hmFtMJ1Ozedz29vbaDs7OzbW162vrZnODsynUzde/oa1zS3CffzAGdJTTIbJ2yLs7u6YL+YuX7zglds3XX3+ksVi7tbN61599abJJFw4v+327RuuXXvefD53/fo3vPLKTRsba7Y2N9y+dd3LL1+zWMxdu/aCV27fdO7clmGYuHXrups3XrZYLFy9ctnt2zc8d/G8I7duXvfqKzdVLVy8eMErt264euWixWLu5vWXvfbKLRmc295269Z1L734vPlibm9vT2TKyLc9RTjDv/nX/3a499a3HnQ795Of/sTBdGZjfd2wtma+KLP5wtbmuoiwdzA1ybS2NqgqB9OZzY11mWF/OhdYXx90t/2DmY31wWQyMZ3NVZWN9TVH9g6m1oaJYZiYLxZm84Wt9TWRYfdgasi0NkwsqhzMZrbW12WE/dlUNGvDRHebTqcuPnfB7du3BTvv/ebdS3/n731v7hTpDK+9fuebk8nkXFXZ2dkxn83cuXvXvbfeMqwNLpw/586du1597TWz2czNGzfcu3fPpcuXHXnzzl13772lauHS5cvu3L3n+o0bZrOpV1993d2792yf37a2tu7NO3e9efeO2XzmhRevuXP3rmvXrpnNZn7v999099496+uD7e1z7ty56/XXXzOfzb388nV3791z9eoV1dy5c9cf/uEfoD385KFARJx74cWXvukMgzNsbG68HRF2dj41m88Mk8Evf/Ezk2Hi448/trmx5uc/+7HpfG42m3rvvV/76KMPfPzJp2bTqV+882M5Sfv7ex589Fs123MwnZnPZ/7XX//csDZ4+PCh+Wzu5+/8mGA+n3n/vV/b/eSBvYN9s9mBn7/zE5NJ2t/dtbez652fztHm86l3//oXfvfBpt39Pbu7n3rnpz82ybRYzM3ncwcH+7a2tk0ma2/jvzvF4AzDZLgfwcOHD81ncxefu+jylasOplN7e+966cXbnrt00fsffGA2m7ly9QXDMHj/dx+ZDIOLl68qZfrur5w7d95zl66K4MVr3yCICJeuPE8QjoQrV18gCPzNb35jOp3a2D7n3Lltn+7ve/DgYxcvXTEZ0t+8/4F5tYuXr9qc7nv/t78zGdZduvScWc299957Hj58aHv7nBD38S+cIp0hM+879ODBR2azqbVhIqPNpvsO9g9srE1MlOnBvprPTZSJsr+3R5VULGam0ym1MIkyiTaJMkSbKBNlUCbKRJlEm2iTaBFtf//A4uBALhZS293ZZTGXtRDa3s6uWMxtDhPTgwN7O7ssysawZjad+ejBhyIQcd8Zwin+01/917/1wvMv/Go+L//5h//RJ598ShBooRE+E6GbiHakJVpohBZopwpP1YhuNBEa0e1IR6BFtyMdIbqFQ0FEeOmla/74238igr3dT1/+5rfv/toJg1NcfO7i/cg0rIXvffd7ZrO5pUAbhUe6EZZCaEcaYbVGoC2FUSMc1z7TCLRjwlIYra+vC0SEza3t+/i+EwanmAzD2yFEBJOUk8EXhUeCdpbwTKI9u3aa8FiEYyLybXzfCYNTTDLvR1hqIRzXTgrhsdl85pe/fFe3UfjqggheuX3LJNMoPNYeCcJj4bEI951icMIP/t1fbuZk8i0RjoTjGiGcpbHz6Y4PP/yQCKcKtFE41Fa5du0FF85fQHtSCCdFeEILhyK/9V9++N82/+Rvf3vfEwYnXL9+848yYt1n2pNCeKx9UeDBgwc+3flUhLMF2ijQdBBobakRlh48eOC58xc8TYRjwpFwJML65UvP/xF+6AmDE9bW1+4Lj4RDTfuicFwbvf/BBz755KFTBRrhVO1z7UkffPC+mzdu0IF2UngsnKLJzPv4oScMTujqt7taRDjSntSOC59rj/3BW3e98for/k/aPrdNty9qhNZCONJGoX2um6p+2wmDE370ox9deeON37O1tS0yBNqTwiqTyeDcuQu+lHBcI4y6HTk4OPAFjSCcEEbdutt0OrWz88kVJwxO+OXPfnXwi5++6/yF8yaTiSOtHQnhc61FhG7CZyIc6W60EATdlsJjbdTdIsKRiKBbe1LTCM+sHeoWEWiEjc11L33jxQMnDE6YWPvTyPzzmk7eFFIEwpNCaCe0Q40ggiYCTTsUaKNAe6SNIgKtfaaNwqibCI81Am2pEZa6ibCUEbW2tfU/pnuLP/O1r33ta0/430iOi5Xyv7RWAAAAAElFTkSuQmCC",
	"tree-structure": "data:image/png;base64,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",
	"question": "data:image/png;base64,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",
	"ticket": "data:image/png;base64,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",
	"blueprint": "data:image/png;base64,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",
	"kanban": "data:image/png;base64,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",
	"sliders-horizontal": "data:image/png;base64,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",
	"terminal-window": "data:image/png;base64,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",
	"database": "data:image/png;base64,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",
	"cloud": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAKn0lEQVR4Ae3BX8j3930X4Ov1/vyebfmjLglqU4ticbOdrk6qjKKIiljtzpyMeTLmsBMP3IkKgkyKzCFMBA90/tmYTPGkJyKoeCB4UCJiy5KnCS3titscqMGurV3S5Hnu7+fl776fpEnu/G2XsYL3dblx48aNGzdu3Lhx48aN/x/FN7DPfvazp1u3bj261vrNOZuZLyf5n48++ugdb5P4BvLpT3/61sz8qbXW98zMH51Z711rvmkyMmNmJLlI8tkkjyX+A/79I4888hVfp/gG8OSTT37rWqcfWWv+ylqnd8wsa8asMbPMjJkxicyYRCaSoF/ET++9//5DDz30v3yN4jfQxz/+8XzLt9z34bXWj69Zj8xa1iyzxswyM9aMzJgZk5gZmTGJTCTOgj7T9u8mfuLBBx+88BbFb5Dbt28/MrN+dmZ9aM0ya1kzZpaZMWuZGTNjMmbGTMyMTEwiMxKSSFzp3v+1+n0PPPDAL3kL4tfB5z73ueAPnNbp/bPWw2utX53JU+38l0cf/W13b9++/e5k/uOa9XtmllnLmmVmmRkzY2bMLDMxM2ZGMmZiJpIxE0lkIiEJqt3/e+/+2fvvv+/nvIl4G7X1qU99+s+fTqe/czqd3rvWstYyM2bGJE/fuXvnn3zhC1/8ocm8a+ZkZswsay0zY2aZGTNjMjJjZszEzEhiZsxEEpmYRBIJ4kq7v7D38cfvu+++295AvE1u3759Wmv987VOP3haJ2uNzJK40la7PfvsV3Qzs8wsM2NmmVlmxsyYGTNjZkxGZszEZGRiJiYjE0nMRBIJSYiz2vv45eM43n///fc97XWMt0ky/zTJDyZxaZe9DxcXF55/7jnPPPOML3/5V+2jksFgxIgRERGDQWgQhAZBaFRoEBoEQUQkMbPetdb62c9//vPxOsbb4PHHn/he/BBxqWrv7e7dC88995znnn/excWFGMlgJCMJGRIEg4hgEIQGUWeNCqXOStE6i5dEMmbWBx944MEf8DrGr9Hjjz8+iR+Le9rae7u4e9fzzz/nzp079t4mIxnJSEYEI4JgEISGOguNe0LjSoPQqNAgWpQWJUhiMj/+7LPP3uc1nHwdPvOZz906neb3rbXefRzHe+7cufOehCSIvbdjXziOw6WZkSzJiBGDEcGIQRAaTURoNJFGS0QbCS0JSkPqSkPcU5ciM++cvf4i/rFr4i36yEc+4vu//y/8idNp/eW1Th9aa/2mtZaZMTNedByHO3fuuPP88+7evWvvkjFZkoWIkYyZZWZMRmbMjMnIxGTMjEwkYxKZmEQmJpGJJGYiiQwJCQmJK1XHcfHJb/7mW+9L4uVO3oKnnnrq22fWT661/uSak7VO1iwzy1pjMjJxaa2TNcvMknne3bsXuklGMogYySA0JAiNJtKQaEnjUkMaTaTRhEYSbVwp8ZIicRZJvvPZZ597Lz7lZU7exJNPPvW9yfyLtdaDM0tmxEjGZCQjs0wiiapkMDT0juM4tCMGwSAIgtAQFImWJFqS0GhIKVJXWlfirNRLgronRpIP4lNe5uQNfPKTn/yBJD8zsyZGjBjJSEYyYklGMpKYEOU09ubYtHd1OxuEBiMNiTaSaCOJliTaSKJ1JaXOQhtXSlBn9SpB0br03a45eR1PPHH7j8X8VMzEkCGDwYjBSEaMZCSRMOMsTqe6dVF7cXTTICSIijQkFIk2IjSENiKINojs6BCh1AvqDbW+3TUnr+Hxx28/GPmX5BaDiBERI4IRg4gRI4kkgkx0cZzq4ti6D3s7C417glAq0riSaEnjUp0FJWhQGtRLSrykXlK0HnXNyWv7a+R3MggGoYNgEASDIGJEiLOYibW2NdsRYmPUWUNog0iiJYmWJFqEOKsrdbbJ0DqLF6XUPUW8pEU94JqTaz7xiSfuI3+VQTAIHQSDIHRo6GBoSBBJzbDmZOYwORQVEXVWJIiWJFpn0ZKERgVBXAktNsaVoPUqLUJbe/fCNSfXzPggeYTQIDQIRhtttKNCo0KjiTTEWbBkas3JzHbkgu0svqrOgmidRdBGN8ZXxVlCqRfUlTrbCA0ZFEGrre7+imtOrmv+NEFIaGhotEHo0NBoQ6ONNIq4J4iRLMkSW1UbV0oTikQalypSGpS4p87qLIgrG0NdsxGUqrb27i+65uRV8p0E0Q6NGm1oaLTR0qLRRhutV2iJkYwIRrups7jSkFDqUlxqsTHUy2yMV9p0XCninhYprd3ae992zck1bd4RURHRhkYbbXRHQ3c0sRPZNLS+Ks7qSgSD0CgiWtfEpaB1FnZ04hU2xivsTUKC0BDVlNbuduz9n11z8io5tRHRBNGGRhtttNFGG9000U2dBUFoaZ0NoqUtouJFbRCXggqNF+3NJIyX7JKQMvFyLUk11Va77X08s4/9n1xzcl3zRYk20uiOhja6aaI7ih0idgg2JgiNKy1tEATRkjgL9QoVVzbGlaDONoLxSrskGhKSaouqrd2OvT/6jnc+9IxrTl4lP6/5LomWiu6oaKKboonu2EjYGOyQkFC0rkRMxk5RBPGiNohX2Ah7CMYLdklINZGQVEJDUhRV295Hd/c/9BrGNa2PVbTRRksbLd3RHW3szd50szd7szd7szd70003LTJmljVLshDqLNpoaemmm25aWrrprr3Zm132Zm/a6mbv2rv2rn3U3nUc23Fsx3F89J3v+tbHvYZxTbd/o7aGRhtKd3SzN3vTTTd7sw/2wT7Ym73ZB/tgH3RHjJll1smaZTIYGoRGS0tLSzfddFc3LW11s1u77M3etTd71z7q2HUc27G34+L4v8c+/rrXsVzzz37qH33phz/8I39I5vcyYmHIkMGIIcEgCKJ1T2kpWrqps1JndRZXGhoEcU9UaBBXEvfEPVFndaXOWlVt7W57H4598Zd+17sf/pjXcfJa6kfxIbLqnm6Khu0FLS2tNmZoSUhcaWmrpSIiGckW1KW61MaVIoizIuySaCoiqYSGxFlJUWy1tRf/4Hd/20P/yhsYr+H93/1tT5SfcNbS0s3e7M3etTd7sw+Oo/ZRx8E+OA6Og+PgONibvbHRIBgykiDauFJaWrprb/auvdlH7YO9a+86du2jjmM7ju04tuPYjmM7Li5+Zs/+G97EyesIP9r6rvBnWnaYzU5dabXVqSltzaYTiZcpqs5KG3VWUuplSp0VpSGlISoJqTgLSV1JRTWlR2v/vdN+/m+9+z2/vd5EvIFPPPYL92e+6aPJ+hBLjMmSjMyYjJmRxEwkkUQS4qxeUpfaUqq6aWu3WrrrUusVEi+IxFkliLOSYqv9NPvD733fQ//WWxRv4r899j/Wyq2PyPqbsU7JiJGMyUgiE0lMwkSQBHVdlVJnrZa2WtpS6qzO6hXiBZU4K6r2V6Q/qfvHfv/7H/6Cr0G8RR9/7OnvmMzfjvXnkrnFSCKJiCSSSEJciVerUl/VVp2Vti61zurl6lLdU5T0Sfqvk/3T7/vDDz/t6xBfo0987PO/NWu+J+aPMN8Rfgd5OHEfWWJjkx3qnlQT1D0pJTT1girqrFR7iK+oL9H/g18Wn6FPsB/7gx946Jf8GsXbpE/Vv/vvX8rDD/8WH/iAJvFm2rouiRs3bty4cePGjRs3bty48evs/wElzZznac6ObwAAAABJRU5ErkJggg==",
	"shield-check": "data:image/png;base64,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",
	"music-notes": "data:image/png;base64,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",
	"film-strip": "data:image/png;base64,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",
	"globe": "data:image/png;base64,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",
	"robot": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAUiklEQVR4Ae3BebDdZ33f8ffn+zy/c869V5Il7wuWbYwgYzaz2MakGBwIDJM2AZqS0hgCXaCZSe0MtDBM/2DJpEvotJQUJhOGhJJOMYlZJoHCQE0SSoshgIPBZgkFL3jHlizd7Zzze76fnnslI+nYF1kk/2Tq14tHPepR/18TD2P8kle+uu5b+XWN2KVB+wxnnvcm/c477+NvkZte+ZqTTrzztn+/qw1+tls6da8Wdr5Tf/TO9zOnMGf88tf+yuDuA+/XPf3pWpmewEI+nYWTnvPWf/Su33/bZ95r/hb40lvfHTu+/pVrd91xx88vHFg8QW376Ww/8SVvveylN7/tK5/+GkeozCmr7SrWOmgDOPtEeNzJsLL/Um5dvRi4juNw02+/8JXbd67/2uKOcmYpCgVSgAIUIIECFCCBAhSgwCrKWOru0HDxv+j8j/wBxyG+t3Lx0tras2hn4HoKevxjYftOWOVK4L9yhMqc6bTszH6I+kK9O2D5XuiT3HPnTo7Dt97xon+2oLt/dxjrDKgUiRBIoAAJFKAABSgAAQEEUAWDEx7D9sUP+N7XjHTK77+XR0j7H9jZT09gwoDBdAfdt1cgEi8t7mJOZc794/LpeqC8rq4NWZyKwfKEPHW0f33n5DqOQ82VN4bHZAN7G3ZgCwwkEIABA8kmicMyIE6Hbgfk+huB9/IIjSvXrdQd+2Ox7Ciri/iuoI7MZLs+zZxgzj2j4ZvvX9r++Qfo2Nv33L9raf++k3f88vb3/Mo+jkPf96dOejOZDBivBeO1YH1NjNfEeE2M18R4TYxXxXhNjNfEZF1M10RbE14FDuyFB26B5btO5Tg8+5rf3Le+uOuXl5dO3H8AsS877j1l4fN3n1HezJxgztM+9c69e1+w+7LtZ51y/wl7nka75KILT/n4b36c47Q85dqVdbG2ZlZWJyyvrLOyss7yyjrLy+ssL6+zvLzO8so6KyvrrKyss7yyzsrKOiurY9ZW18kD98O++8kH8lqO01P+9Lc/vrbnvAupp7HjqU++/57Ldl927h+8YS9zKg/j2f/p9V656N/kQl2gjEbL/AQeGA+vjNX6hNF0fMFwfYyKUIAEEaAABUSAAiJAARFQihgMxLSv1PGOm7LuvJKfRLe+MiiFoWo+5d+93DyMyhaCHrUxUNnKn3/sw4sJf6/U7gWl654cpZwuxYLdCtNx5Hittn6NtQCJg8RBAjEjNklCAiQiRERQu0oZLO52Xfz69de9IZNoilhVlLuluAHpfxLxJxdeeOEqD0MkgSGnbKWyBTEFjwmGzPvc1f99CfGvwr5qMBztrMMRpRsQtaIIQGADZoPYYB5kjiQQR5MQMxIpbZOCoqAgogQR5Zwo5WKF/mlm7v3m17/xLpt3XPCUJ61wlB4B0oStBFuaQFsjmXCk//2B33tm1/qvjWr3luFwYWc3GFHKkIgOqUPqiOiIMiTqiKgjVEeoLkBdgLqA6gKqC6guoDpCZYTKCJURKiMUQxxDrCEwwHTggijgAhSkQomO0XBh12i0+JZR133t/974zWdwBCmJmIInbCXY0oScLDPNVR70xfe/70UD6c8Hw+H5ZThCZYDUAQVTgQIu2AUo4AIu2BW7giu4gCu4gCu4gCu4Ylfsil3BFVywC3aAAzvAAQ7kQARSoXZDhotL53fD4edu/uZ3XsQhgZGmoAlbCbaQTJhODzD2Ghu+8r7ffXoVH6mj0SLdCGuAXUkX0gVn4AzsgAycgTNwBqQghVM4C87AWXAGzsApnIIUpCAFKZzCGdACZ+AMnAEpcCACUYgolDpguLi02I1GH7n1pu88nZkgCU2BMVsJttBYZ73fzzjX+OrvvGfB4atjOFx0DEgqzYXmIFuQTWQTrQXZi9ZE66H1ovWi9aL1InuRPWQP2UP2kL3IXmQvWi9aL1ovWi+yF9lD66H1kD1kD62H1kM2gQMcSIVSBgwWFxfLaHj1bTfcuEA0gjF4na1UttAYszpdYWW6k1ZOekPpBnusjuZKn4UksAUBYVAatUQKwIAAcxQB5scyW5OEwpRisgkspEJEwUVQghJBt7C4ZzztXx/K9wZjYJ2tVLbQvMZaW2H/8KyRa70KVZoL0yz0Fk3GGCtBPZBIjU0SB4lHzmAwMwbEQ0hCIaIEtSsMRx2tGSwkEQrUBVE6Yjj49XLGSR8IfgCssZXKFhprTPoDTHef9uIa9eTmyjQL04Spzbjv+caN3+DrX7+RO26/g5WVFVo2zIyEECDEjDmaOcT8OMZsMGaTQEBEYdv2bew+ZzcXP/tiLn3OpWz3EkJARQVUByeX51z8Yn30C6BVtlLZglmj5TI5GDwfF1oGU4txwvduvY0Pf+RPuPfe+xGBBCaxEyuBQCqECiIQAnMM5kjG2GAS07AbmyTkxv3jfdz3w7189cvX88cf+WP++ZWv44lPvYBRDqhdYCCXlp4vrwArbKWypVXsVax4UhL0GUwNN9z0bT50zcdxikE3QgJjTE86SYxkQiJUCAoiODbzINtssJOkp7knnSAjCuEAAhLSwZ23383b//VvcNUbr+RZf+cShgsdUUxGPAnvh37EVipbqB5T+h47zkgHDfGDO+/lmo9+ioiO0hUUAoxpJEkrI5bPvQBt38G2W75Dt+8BigoQiK2YecZgY0RzY7Kwk5VzfgqRbPvuDcR4iiycQmmUorXGu/7Duzjp5LfyuCecTzcMsvcZMZ1Cv5+tFB7GD17z9sezuu1fxPr53crTz1zIhQWmVP7bNZ9ieWVCNxhQu0qUQCFMsq7krp+5Aj/n5xk843LGz7icwS3fZrCyTESgCCKCiCAiiAgigoggIogIFEIRhIQkTLK8dAL3/txriUt+lsEznsvqngtZ+OaXKWkiAsSMANG3xi03f5+fvuynUYjBA23hxP+xG048l7e88LXXvO3LH7qPOcGcO3/1356x/c7Vz/nA9sWJOgxYwc0/uJs77t5HNxzSDQdEKSiEBX3reeCUx7H9MRdw0gln8PiTT+OJ557L+PJ/gKISUYmoKCqKiqKiKCgKioKioChEVKSComDEtJ+yvOdSTjz1fE7ZeSZPOv0sznniRaxd+FyiVKJ0lFoptRAliCj81Xe+x7du+hb9ZIptWBxC272o/fVzfvPHz2BOMGd038qb2NdOW18WkyZsQQTf+u5t1MGQbjAkSgUFJrBFaw0vnshCXaRohC0swUlnouhQdCg6IjoiKhGViI6IjoiOiIqiIlUUBQgMtD7RtlMZxAKFEQ1RuyGcdCYRHVE6ogyI2lFKRVFQFL765evpWwMbTq+wZxucsHga+/wm5lTmxHq7fDIW0x4awsxEcM/9B6jdgNJVnInSSAYEBERBBBAkEICioOgQQgIMyPyImTE/YoMTq2EaEEgFKECQgEKodETpECKVoMAWkSbd+MFtd9Baw5mwfw0OdBAF2uRy5lTmtJbbWzNpMAdJYtqb0g2IEjR6UIAKqAGBEJIAgQCBIojokITYYA4zmB8RxjY4wSAVUAHEgySQQKWi6BAilIDIMIoCGayP1wFjG9ansHcVUlD77cypzLFTJoEEkk2CxaVF4oF1ogY2ZBgMqIAKSBxkMAdJKCpSIMxB5ig2G4yRjZ3IgBqKAhJHEUgFRYeYcSKDIiECJBaXlpCEMLhB9tAE0TOvMs8JbkACiTECzjz9JG658wEiCq6gZmSQCooChtaS0kzrIXugJYoOSYgN5jCzycwYMLZRNghQNFCBlrglNDPtYRIgm4jKJjfkBAVIIHHOuWcTESgEauAGCEjmVR4iDQkk0MAGmwuecDb/5/pbsApRRFSTTohAKtR99/HAvhVOWFphbwxYH4m4+fsoKhKIeWaTwRhhyIQQMkgFRYUf3sny/lXKaJW7WeSAxmy//VYUBWyMsYIEzAZz0SVPp9aKNAb3QA8IaMyrPEQKGpBAwzZOc+Zpuzhv96ncdudeoojSdaRNZBK1Y+mem1m/8Trum4q6fx/D8f2c9YVrUQSS2CAeZB5kjAzGSMIJcqBSKLWy7a++yH07HsP66jraPmTp7m+x47s3gQJIMKRN2qSTp1z4RM597Ll0XSVCwBSoQACNeZU5dgMaogENbJzGzbz4BU/j9z74v+hbA0HpTNoMbBCc+u1r6W//OoNtJ3KCJxQFKgVJPJTZIAwGY7BAAokiM/ACjNc47S+upn37dEbDEdtyjBS4QLak2bRMWiaLiyNe9epfYjgYUmohJFAP9ICAZF7lIdLQgIZIsCETMtm1fYmXv+RSPvSxLzLphSRKV1B0lMEiIKJ0VHpUKlIgBAKxQYA5zGywjTB2ICWhAAWKjjJYZAGIEhQaRMUk2UxL07ektcbiQseVV/1jzjzrTLpBRymBQsAU6AABybzKQzTkHpGIhm0wOIGEs884mX/yyufzic/8JTffeg+ioOiIACGkIC2UARJCIGbEBnEks8E2YLAxgTFWRcWUAAS2aQY7cUK2pG9Jaz179uzmiiteyu7dZzEaDqm1gIzEzBSYAgLMvMpDJNCARPSAwYY0JJDipJ0n8OpXvIDb77qfG791K7ffeR8rq+tkGhCSAIGEEAcJxMMwmBmzwTZgNpgZGzC2wQYMJKNR4czTdvHUpzyePXvOY3FpgeFwSK2VEsJKxIynwBQIwMyrzHMT9EACPTZgsAGDLOQgVDj37DM575yz2GAb2xwmNhizQQizwRwvc4g5TBAKaq0MhwMG3ZBaO0oJIkRiEDNToAfEw6nMMQnuEQk0wJhDzCYhgkKoECpI/Ij5m2HmmMPEjIgQtRa62lFKoZRCRCAZEWzSBBgAAsS8yjz3QA8k0LBB5ggChBBBEAokgZgRx8scYmYMAizAIA4yIA4SM0KAQkQUIgoRBUkIIQEGMeMpMAUEBPMqc0za9EAiEjBmxgKEDEKAQEISUiAxIw4yIMwRbECAOZI4RMyITWJG/IiYEYjDBCERCiQhCUlIAoEswKApMAUEBPMqc1o22z2QQGKDzBHEJgkhhJDEBiHMBrFBbDAbjDhIHBdxiBCHiE2SkIQQIITYII7gCfRjmAJRzZzKnLW+3RV9e2w6sdhkQMyYhyE2CLFBHGQOsTBmk8EcyTyU2CBxkIXEYWJGSMyITRISM0ISmwTGMBnDfT00YLDtLuZU5ix39ZohenY/MRmFRARgQDxIgBBigxAgEGAOMRhsYxsDtnkIM2MMiA0CgQSSkMAWEjNig9ggQIAQG8QmA2JG2MD+MRRgWJnuqNcwpzJnZfcZ757ujV+Ilb3PzUlPSshCFiBAYMBsEkcwhxlsk5lkmswkbTBHMRvMkSQRISKCiCDEjEAgNogNEoitWeDxmBx2rJ+x688OPPa0dzOnMOd911/XXvWiV3yQWFxuw8Vd6xeefZqGC0EZoNKhUolSidpRSiGiIAVHMsY2mUnfNyaTCZPxlMl4ymQ8ZTqZMp1MmUwmTMdTpuMp0/GEyXjKdNLTT3syzQZJSEISkhAzEhJIQURQaqHUQpQgAhDYyXR9rW+f/+b1y+ed9a79T33cr539jn85YY44hk++5/231LKwO+oS6hYogxF1OKIOF+gGQ2opKAIQBxnbpJO+b6ytrvLhD3+QL3zh86wsL2OMLB5kNhgw2CCzsLDIsy59Di992SvYtrRE1w2IEoQCSSCQhCRKDbphpRt11K5QCiDT3LM+Wbn1sU84+xx+jMoxJEpbGAHCgC0wYLZmSCcf/8RH+exnP4MUlDJggxAIbHOQsQ1O0sna+jqf/ewnGQwqL3vZFZRaCQeIhyFAYMBgs8k2No1jqBxDJuPGTEIkOIUtbGEbG2RAHCLAmBmZv/zaDSxs34kQTnMUgzHYpBNno7WezCkt4SvXf4lfeMk/xDbmSOIgIWYMNjiNBZZJm0yPOYbKMbTUvbKeQAAFlOBmnMYJNtggZsQhQoKQWNy2i/VegGktOYqNMXaSrZE5xdMJ2Se4MRgM2WSOIDAzQgIsnOBmmhJbOJKWSfZ5L8cQHEPfuLFv0DfResjeZDPZm2wmm7EBAxaYTUJIhedd/jysBawRaIQ1gliAWMCxiLWANcIxxBrg6DCBgcsvfyG1VKRACBCYGQEChC2ckL1pfdL3jTZt9NNG37ebOIbKMSRxbd/7dchIoIAIE2EiTMgIQxEKZsQmB4F59iUX0w2GfOkvbmB5dQVbCIHAzDhxJpk92SZkm7AwKlzyzIu4+BmXUusAKcDCZpPYILCwIRNoSVgQxkqmfU/f2rUcQ+UYIson+gn7BDuFkYxkFImUiAQH2CiEBEjYgINwxzOfciFPe9KTyWw4jTGYGWNmzEEGY0CUKNTSEVSUgRGysAQSCNIiDGlDgsMQJmlMptO9KX+CYygcwx9+6sPTv/+CX1pyq8+FDihAQQRSIAc4AEEKW7iBUziFU5CBHIQrQUdQCXUEHYWOoo6ijlBH0YCqjkJHqCIKcmALW5ACCyywsAGDDU7ITKbTKZPp5LeecdkTPsMxVB6BqN1vtXVeiX0uNjiREzkhE2fiFkQBCSRAgIUBuwCBbcAIMDPmKOJIwhJINAlJbJBAAZJRgAIyQDLINDembfr9jPYOHoHCI3DNp6+e/OLzX/XF7HUFWSou4AIOcIADUriBm8gG7kX24B6ygZtwg2zCvXATbsJNuAk34SbchJtwE06RDdyLbJA9uIGbcYLTOI3TtJb008ZkPF3LbH/30hf/1M08AuI4XP0bf/Zz7uOPIupC7Tpq11G7jtpValeIUpCEJBAz4jDzY5mjiSMIMSOQQCEUoBASWMZOkraK2i8+5+V7PskjJI7TH779uouy1wdFnF9qpdZK6Sq1FqIEEYEESGwQB5m/HomDJBQggQKMMUbh70bHK557xflf5jiIn8DHfvNri/3Ur3fqKqyTSy2UUogIFEIIiUPET84cRSAJApBBUKp+GJ3+82AY//Gy15y7ynESfw2fesf3hpP19qJs/hmhJwqdJDREKgIB4jBxFBnMYQLMEcxhtmygl5go+KGKbqyD8qeDhfLp5/3qY8Y86lGPetRP4P8BlYvrLoocYxcAAAAASUVORK5CYII=",
	"calendar-blank": "data:image/png;base64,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",
	"chart-line-up": "data:image/png;base64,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",
	"stack": "data:image/png;base64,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",
	"book-open-text": "data:image/png;base64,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",
	"cpu": "data:image/png;base64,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",
	"bug": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAUwklEQVR4Ae3BC5TfZX3n8ff3eZ7f/zKXXCYBAokoSAlVtCi1sG6hRUHBwnrFeunWy67HtQZ3uSlg5QSleqRV5KgoWOp6QRCPQhfXdmG9AUUWrVgLKigkmMskJJmZTGb+l9/v93w/O5OAm6Y4zLDHnLNneb14ylOe8v+1yH5w0bvXHrli8dP//qTfP/mA7//oe7czh//wJ3/2ttWHPveaU1586o/u+sEdm/gNC+wH3enuCeM7dv6uRd5/3pqLjuHXeO97Ln7atq3bPtbv94/ZvmXsJewHgf1gaNHQ9YOLWxs3bRiNQh8766yzeDwbfzn64eldvYGyX05Wubya/SCwH3zgQ++bXnnoigsmxnaya3LqD4o8+Br2ce5/ec+/3bLpkdc1igYxhkuv/2+f3cp+ENhPDhxe8qVlBy393ob1m6lz/ZfnnnVRm0d94M8/EDas23RFrmSG/XzpQYuuYD8J7CdrL1+rVU9f8Z/7Zc8nxnY+o9ftnsujNo5uffMjozuOjSFSNNN5n7v+6pL9JLIf3fX9Ozc/+6jnrt46uu05g8Pt44495gWTzz/mBb+3bcuOtf1uORRj+oeTzjj+gltuuYX9xdgP3vG2dx3Zne7+abfTO2Pn2K7nlP3KBgZbxJQIZkjQne5hZiweWTQ6MNi6pdluXrf8kANuvfTS9zm/QcZv0NlnvfuoXrf3oc509+XTuzrW7fSo+jXuwphhRjDDzADDzEgpkoqCopFoths/aw+0Lj62efRX3n712/lNMBbo3DUXnrDp4S2vXDKy5BOf/tzlD/E4zjrrLIaai8+Zmpr+0MTYZGNy5xT9bp+qysgFAjMwC4QQCMEIIRBCIIRAiJEYAzFFUkq0B1s3LxoZetPlH//wOI/jbW9+x+Hbt4yvWbJk6Y2fvf5Tt7MAgQXa/sjYdbnW2XJdxuNYu3atjSw+8OOdTu8j2x8Zb4xtn2B6skO/V5HrjNwBgRkWjBCNmCKpSBSNgkarQbPVoNlq0Gg2KBoFcp3Rmezdfu5ZFx7I45jcOXVZd7p/dnugdR0LFFigsqyH6yozOTG1iMfRiO1zJ3fuWrNl81bGd0zQmepSlTWeHbkQM8wwM0IIxBiJKZKKRNEsaDQLWq0GrYEWAwNtBgZatNttipSeXfWrmy5576UF++hMdRZ5djrT3WEWKPCkCPfMvj76V1es3jkx+RebN25hYmySbqdPrh13IYlZhmFmBDNCMEIwYgzEFEgxkFIiNQqKoqDRLGi0GjTbDZqtJmbh34yPTZ7LPjw7u4kFCzxJnjP7mpqcuujhdRsaEzsm6HX75Drj7oD4V8wwMzADM8wMM8OCYQYhGCEYIQRiiMQUiTHS75XnX/yeSwbYi2c3nqTAwkVJ1FXt7OWqT/1Nc8f2sVeP75ig1yvJdUYuhJCEJGYJAQKEJJCQhFy4hNxxd9yd7I67kz3jOSOJql+NjI1NnMpevK4zghBDZIECCya3YAwMtxffcMMNPKYsu0fv2DE2WFUlOde4Z0RGcoQDQnKQkIRcSI7Lcc9kz2TP1LmmrmvquqKqKqqypCr7lGWfqirJnul0usfxqDPPvIFYpMXM6HX7zgIlFqjZat69fXTixUtGho+/+YZbLgI+eMvFlzSmN21+VycYTxscoE+PbDVWiyAIbkSMaIGUjZgNBfgZYmtnmpObQxTRidGxZBBrQhJEJ8QIMWBmmCD3YHEKf/SWt//55SdcdemW5Ddf1J3uH99uDTE1OX03C5RYoANWLL9o68bt3926eXtrybKhS//09Nf3NTbxsubErhc9u1eimFDRQNkwdyyLIMNkBIxAwDwQQmBqpM3o1ileKEgxEKMRgxGCEQOEACFACBDMMAtIkXo6P7vX33XXOae+4Qv3rN/63kbRpi6912yFi1igyALdeddtm04+6SX3b98y9uq6LMMLJ3a8ZEm/PMy6JaHbxzoloV8TaydmEd1IMiJGIhDNSBaIIfDzoYIt09Oc3BikiIkUIylFihgpUiKlRCoiKSWKIpJSpEiRRkoUPV8ysqU88b5GttIttwZab/zbb113KwsUeRJ+8E93/eTkk07e8rxd42c8a7hNihErK6xXYWWN1ZmQnegQBBEIZkSMLSlwRwO+2YTJRW3GJnfx4HCT7YUxHCMjIRFTJKZISpGYIjFFYoqklIgpkYpE0WoyMjzE4TTZ3Lbzv/Sta6/hSYg8Sde84bWvWLmofSJ1jff6qFdCv4IqY1kEBwMChmG4Gbc2jP/ZgO0R6mA0BtvsnNhJe3CA8RT4aQMmknFESBQpElMkxEhMiZgiIUVijMQikYpI0W6wfHiQ40aWFe98+auu/cR3/k4sUOBJuObjn37hL8r6wrGpDrnbQ90+9CuoMpYdc2ECE5hAGF9rGD9O7GZmGIaZAYYFw4Jhwbi/EF9p1uRgWAhYDFgKhBgJKRCKSCgCsYikFOk0A/eG6kXf2PHI2TwJgQX63DWfS92yvuqHE7viTVN9bu9l6n6JyhpqBxdIgDD2uKMw1kcDDMzADAzMDAzMDDPDzDAzRiN8u5GxYFgIWDAsGhYDFgMhBoiB21sVnx/ocXcrs9XrSy559/ufzgIFFqjslW+dnNx19M7xnUzt6vDjMvNtjyg7SODCBIjdpgy+n4xZZmAGxgwzzAzD2M0MM8PMwOCfkzMWBAEwAzMww8wgBL7brPjHRoYQiCESLAz0e/1LWaDEHM5+53ue98jojj/uTndfUNf1qjpXYdPGzcs7Ux2md03T7/Wpypr7ZByFsdIdw5hl7PGTaGQgGI8ywPgVAzNjb2aGgHuT84cCDDADAwy2BeeelDEzdjMIBMqyfP0ZJ515vEXzGNPGokjfbw+0vvy5G66+h18j8Tg+9pEri4fuX/fRdfdveGevU5oE2TNl2WXr5q24i26nR92vybXjLu63yEocBBgIw4CNIWAYYIBhzDAwHmPMMh5l/MomcxC7CTFLwP2hRgjDeIxheFYMbkd0uxWx8CO96S+KMb77La97xycXLR0+54pPXVaxj8A+PnH5Vc1f/PTBrz1w3/o1vV3Z+jud/jid3rjf5/2q253u0pnqUPZK6jojd+RiHAOxh/iVKeNfEHsTuwnEHhJIIGAKgUASCCR2GzMHgSQeIyCYEd2Y2tH/2dSWfmf7wzvZsXWnSVpTdsuvnbvmgib7iOxl7dpvs2n93df//L71r7CcyNP1tkVDS//9s49+3lvPePNx/7XTmXp3r9dPZb+k7FXkKuPZQbBM4qicAcMwzAyzwE9SYFcwzAwzw8wwMzCjMdBiYmKS4YE2IQTMAsECwQwLxrAFnucFFgJmhplhGOtiZltwDOMxkvCcqeuKZx698rUHLzrizyYnJu+ZHtv5ok63Nzi0ZPDIGMNR511w9ldm8JjAXg47dHTZxvVbX0MdoZtHR0ZGTrjxf11z40euPa/q9/snpCK1PGfqssZzxt1BIMQhnhH/2ojYQzzKeIwkdpOQQBJCSICLpRkkIXfkQi7kzsHZkAt3x93x7MgdCRrNBnVZn3zFV99X/Y97r79xyeKlJ+SJ7uiGB0YZ3z75mu/eetcy9hLYy5ve+oYdDRv8YOy1vjWyZOSUL9/2mft5VFVWx0vCBTk77kICSbQknpVr9iXgmVn8C2IPgRwQSIAEArmQhEsclgNyIRdyR+64i9VVpF0Lz07OTnYnZ8flxBSR63ge9d//6cv3L116wCk23fjW2Oj0Bz/5mY/uYC+JfVz391e+l8ch5+gYIwbIHblAIgEvrfq0xKMMAQJM8MwsljqMR0BgBojdJLGbQAK5UBCSGHJYXQcUhUy4CcMRRhKcTsFXG30qQIAkPDshBAyOZi83/uO19wEv5nEE5ulwr5+xKAZmSQKJVTnz6rLDoZ6RQICYZYABRsA4tRJBxm4CCSRwd8CQhFy4hBxwcUo/kVzIhbKj7Hh2vHY8OwdXxhs7LQ6rDNWZXGc8O0s8cFLZOvCn77tikHlIzNNKrw44OffYVneYrqZpl32alWMOwjBmCDD2EMhAwCqH0yvxjUbADUzsJhcIJJCEXJiJU+rIYRiKQjjCEI4EkiEHD7AU45VVk4omk3KKWgxW0AtOb1d/OTDNE0jMl2gbMCCn8IwkxB4mYw9DAhkIMGYIBBxVw4jgmw3YnNjNXQiQhBwOlPHSOvE0AgrCcZABjglcBu4QRHDhBAKQ3FjmIAevHYJjVW4zD4l5MpGZZcwwhGEIMAQIEGAYyMBAAhkYIOAghzf2jUdy4OFo3JvFNsHvl4HDLbGKRIyGghBCCMkRhksEdxSEewADQyADgWVQFp4dJSE8Mw+J+TImLYSDzAIYu4k9jFlGz4wOgQGMYRlmBjKEYYAAAw7Kxgo3Nmf4pYzjqkgKhoKQCUkIIQkhJGc6ik7IDCkyDLgJk4EMBJZBWbgLBSDFXcxDYp7MwmhI6bcIASyAGWDM2hIid8Umm0MEDAOWAy+sxWoHEzMMMMQMAQLPziy5EAKEAAUhHAVYH5zbUs1ocrBAMFhB4qSqyZG5gQtwMAcc3EVuhSoMFduZh8A8WQg/j0WBxQjBAEMYD4aCG4s2mywiHmNsJ3BzEfleCgiQQAJk4IAMuZAABznIQS7koCx+RM21ocsG1eRaeM7k7GzKJdeGKb5HB68d1Y7XTq4cz44b6377L86tmYfEfMVwT2y1CEWBxYiCMW2Bb8UWWYYxQwYYGHvIuDMaqzI8XYYJxP/hLhBIIAcBQkhiexR/F0rcDZMwM8wNTMwyjG/YNKtyYGWdwEGCbCJH+yHzFJgnYbcVA21is4mlhIXAfalBhbGH8SsykDFLMn4QDQTCkEACCZQFMuQgF3KhDMribquoXHh2PAvPImfHa8drJ9dOXTt3WBevHa+FZ5ENcjPczjwl5qnTjPemZuuXaaB9aGg0IPbZ6glzQwLEDAMMAWaAjFmbgiGxm2GAIYE7IJADAeQgAxlskONZmIEZYMLMmGXMEkKsU4nXA4BwM6pGUF7c+gbzFJin333720VMNxRDQ4RmE1LCQwSMPQxk7GEgAzHDqGWIGTIkkAAZcjFLDsogBznIoXShLJTBs1AWXjueHc/Cs+NZ9LPjLrKLbKJup7uP/Zu165mnwAK42V8XQ0OKrSZWJBYHMDMMA7GHDGQgEAYyljggQwLJkEACOUiGBBIog7JQFkuzIQd3IReeQQ7KwrPjWSiLkTqQXWRBlYx6MF3NAgQW4Mtbth35wwfX9+uyBAscjjACYICBDAkQMwxkIFhdgwSSIYFkSCAXCHCQGxLIQQ7PKiNyIQdlkAt34Q5ykINcHF0WZBeVO1tTxRcHpiZZgMg8XHbZJ8NzVj9n7QP3Pnjlj9dtLY7YNk4qEouyM+aBnTJwYzcZhmHMMpYLTqlEJAAGBJABgXuTM1ZXnKg2poBhGAETHOCBjUFMmIOM3cRuEjPEypx4WW8Ad9Hrlnx9WcmuwfSaY3/n9+K/O/WPbvvOnd8RTyDyBK7+xNXhoQfWffGnP35wTb+TzesmRWXVwQMxkp1Dq8y0AmMEkIEMAwxjpcMZpWhhGAYEwIAAGPdGZyzXnOgtjIARMBkmMAKr68SYie1BIDBmiN2OqAvO7A4RHcrs/KTqcku5CwW39mDrD3r96sjTTzv1xu/c8R0xh8QT2LBx6zt+9s8PvZ46EavIYHPw1mW/c8h/Giomvzn90C+fEatpTiwrjs41D5PoEGgDhzoc6hAICHCMwCxj1qTBJCILxg2WCSQQ4GYEQWHwqm6T0Sh+ETNTQQwSOCInDs0JCSpEf2mzjActPb21bvT88U1Tp1Rl5rCjVr1+aqr6B+CTzCHwBEY3PHKWl5BUsGhw6VVHHLX6tAuuveShYvHS17dXHtK3wQEUIiMynp8zJ1Y1x1WZlVlIhgSSIYFkSDBq8PmGsx2oBF9o1Gw0IYEL5OACuSEZB9eRE8sGL+u1+MNek1V1IgsqM8qhBtWK4fPe8vUP33rk4b992tLFI1dNj3fZvnUcz1rDEwjM4fOfvW5kcmJqdbPVJEbvHnDYwNkfufa8zIyXXnHxXcXwyH9srlihMDiAYkQEhCEZkuECl+ECyXCBy7gzilIgCWSUgjuS4wIJXCCBC9zBBdkNl5ExaowqBMqBgnLF4k+ffGzj48y44uYL89Ofe8DZg8OpOzk+RWe6e9T577pohDkE5lBX1aKyrEgpkhKPXPnFv+yyl9OuvuSLxfCyNY1lyxUGBiAlZBEn4BiSIYHLcIHLkGAnM2TIQQIEEwgXuEACF7ggC7LAgSyoMeoQKAcaVCuWfCGuHFlja9fymI995kNdi3ok1zW9bo/OdG8RcwjMTYaBGRaD8ThO//wHriwWLf+TYmR5LwwMQEooRIThGI4hgcuQwAUHZ0MCBAgk45A64DJckAVZRhY4RpaRZdQhUKVIOdymPmTko+XhB775RZ85J7OPEMzAcBeSizkk5mAx1BYMOYQYCn6NM2649Es3v3rtA6i4rtb4Eer0UOWAcBlgGAYYhnF8beww8csACA7IxguriAuEEcwwAWYYM8xQjKiR8KVDkywffsdLb7rwS/waFkNBLWbFlCrmEJiDYWUIAQQWYoM5nPHVtT9oH7TqmMZBh1weFy+raLRRaCCLuAXcAhkjYzRkvLKMrMyBpgKv6he03MhAxqgxajOyBaoQqYqCctEA9arlX+fQg5770psu/BJzsBAaZsasEK1kDok5hBCqEAK1MhYs8QRedt3508A5N7/iQ1fV4zsvrid3vdanO4k6I3dMYMyQMStaIIZE9gAEghnBAljAQkApwVCbsGTotjCy6P2nfeXsbzIPFiyZGQY0Go2aOSTmIMQsr4Unq5mnM2668H7gjV8/86MX1GM735Q73T/2Tu9o9fooZ3AhoN0uGJLI3YgsEixgKWKtJmFoYFMYbH0tjSz+7GnXrbmHBQixqL3uU9eOXMwlMYd1Dz8wEauBm6rxzssHlw1fwwKd/pVzNgCXApd+43VXrqomJ0/Mnd7zvcqHyX3Fc0aaX1g+2LjfNk5dZjFutSKtj+3mj9Pi4TsbT1t23ykffq14EkJ3+Jp60s+fivXfDh3TmOD/jjjnzI8N8v+Ys8/8q0EhnvKUp8zpfwOn0JAqr7nvOgAAAABJRU5ErkJggg==",
	"git-branch": "data:image/png;base64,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",
	"link-simple": "data:image/png;base64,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",
	"lock-key": "data:image/png;base64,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",
	"sparkle": "data:image/png;base64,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",
	"currency-circle-dollar": "data:image/png;base64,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",
	"shopping-bag-open": "data:image/png;base64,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"
};
	const VERIFIED_BRAND_ART = ((artwork) => Object.fromEntries(Object.entries({"informatica-for-claude-platform":0,"intercom":1,"hostinger":2,"hunter":3,"hubspot-sales":4,"incident-io":5,"idmp-plugin":6,"huggingface-skills":7,"intuit-quickbooks":8,"linq-alpha":9,"leadfeeder":10,"outputai":11,"pendo-analytics":12,"pendo-guides":12,"pendo-orchestrate":12,"setup-agent-analytics":12,"pagerduty":13,"learn-with-coursera":14,"legalzoom":15,"posthog":16,"planetscale":17,"prisma":18,"brightdata-plugin":19,"postiz":20,"preset-cli-skills":21,"pigment":22,"pixeltable":23,"atlan":24,"tavily":25,"figma":26,"hyperframes":27,"azure-cosmos-db-assistant":28,"azure-cosmosdb":28,"exa":29,"ppt-master":30}).map(([name, index]) => [name, artwork[index]])))([{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Informatica&v=940b3f1f126d8386","repositories":["https://github.com/forcedotcom/informatica-claude-plugins"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Intercom&v=940b3f1f126d8386","repositories":["https://github.com/intercom/claude-plugin-external"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Hostinger&v=940b3f1f126d8386","repositories":["https://github.com/hostinger/claude-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Hunter&v=940b3f1f126d8386","repositories":["https://github.com/hunter-io/claude-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=HubSpot&v=940b3f1f126d8386","repositories":["https://github.com/hubspot/hubspot-mcp-plugins"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=incident.io&v=940b3f1f126d8386","repositories":["https://github.com/incident-io/skills"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=TDengine&v=940b3f1f126d8386","repositories":["https://github.com/taosdata/agent-skills"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=HuggingFace&v=940b3f1f126d8386","repositories":["https://github.com/huggingface/skills"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=QuickBooks&v=940b3f1f126d8386","repositories":["https://github.com/intuit/quickbooks-claude-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=LinqAlpha&v=940b3f1f126d8386","repositories":["https://github.com/linq-lab/linq-alpha-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Leadfeeder&v=940b3f1f126d8386","repositories":["https://github.com/leadfeeder/leadfeeder-mcp-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Output.ai&v=940b3f1f126d8386","repositories":["https://github.com/growthxai/output"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Pendo&v=940b3f1f126d8386","repositories":["https://github.com/pendo-io/claude-pendo-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=PagerDuty&v=940b3f1f126d8386","repositories":["https://github.com/pagerduty/claude-code-plugins"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Coursera&v=940b3f1f126d8386","repositories":["https://github.com/coursera/skills"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=LegalZoom&v=940b3f1f126d8386","repositories":["https://github.com/legalzoom/claude-plugins"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=PostHog&v=940b3f1f126d8386","repositories":["https://github.com/posthog/ai-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=PlanetScale&v=940b3f1f126d8386","repositories":["https://github.com/planetscale/claude-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Prisma&v=940b3f1f126d8386","repositories":["https://github.com/prisma/claude-plugin"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=BrightData&v=940b3f1f126d8386","repositories":["https://github.com/brightdata/skills"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Postiz&v=940b3f1f126d8386","repositories":["https://github.com/gitroomhq/postiz-agent"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Preset&v=940b3f1f126d8386","repositories":["https://github.com/preset-io/agent-skills"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Pigment&v=940b3f1f126d8386","repositories":["https://github.com/gopigment/ai-plugins"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Pixeltable&v=940b3f1f126d8386","repositories":["https://github.com/pixeltable/pixeltable-skill"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Atlan&v=940b3f1f126d8386","repositories":["https://github.com/atlanhq/agent-toolkit"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=TavilySvg&v=940b3f1f126d8386","repositories":["https://github.com/tavily-ai/skills"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Figma&v=940b3f1f126d8386","repositories":["https://github.com/figma/mcp-server-guide"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=HyperFrames&v=940b3f1f126d8386","repositories":["https://github.com/heygen-com/hyperframes"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=AzureCosmosDB&v=940b3f1f126d8386","repositories":["https://github.com/azurecosmosdb/cosmosdb-claude-code-plugin","https://github.com/azurecosmosdb/cosmosdb-agent-kit"]},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=Exa&v=940b3f1f126d8386","repositories":["https://github.com/exa-labs/exa-mcp-server"],"sources":["anthropic","anthropics-knowledge-work-plugins"],"directory":true},{"src":"/universal-plugin-hub/api/brand-icon?kind=verified&name=PPTMaster&v=940b3f1f126d8386","repositories":["https://github.com/hugohe3/ppt-master"]}]);
	function catalogFallbackStyle() {
		return Object.entries(CATALOG_FALLBACK_ART)
			.map(([name, image]) => `\n.cpm-market-artwork[data-cpm-graphic="${name}"] { --cpm-local-artwork: url("${image}"); }`).join("");
	}
	function getVerifiedPluginArtwork(plugin, name) {
		if (!Object.hasOwn(VERIFIED_BRAND_ART, name)) return null;
		const entry = VERIFIED_BRAND_ART[name];
		const repository = String(plugin.source?.url || "").toLowerCase().replace(/\/$/, "").replace(/\.git$/, "");
		const matches = entry.repositories.includes(repository)
			|| (entry.directory ? !repository && entry.sources?.includes(plugin.sourceId) : plugin.sourceId === "anthropic");
		return matches ? entry : null;
	}

	function getBundledPluginBrand(plugin) {
		if (!plugin || typeof plugin !== "object") return null;
		if (pluginBrandArtwork.has(plugin)) return pluginBrandArtwork.get(plugin);
		const name = String(plugin.name || "").toLowerCase();
		const author = String(typeof plugin.author === "string" ? plugin.author : plugin.author?.name || "").toLowerCase();
		const nameText = ` ${name.replace(/[^a-z0-9]+/g, " ")} `;
		const authorText = ` ${author.replace(/[^a-z0-9]+/g, " ")} `;
		const authorKey = author.replace(/[^a-z0-9]/g, "");
		const brand = BRAND_ICON_KEYS.find((k) => nameText.includes(k.token))
			|| BRAND_ICON_KEYS.find((k) => authorText.includes(k.token) || authorKey === k.key.replace(/[^a-z0-9]/g, ""));
		const anthropic = (plugin.sourceId === "anthropic" || !plugin.sourceId) && (author === "anthropic" || name.startsWith("anthropic"));
		const official = getVerifiedPluginArtwork(plugin, name);
		const image = official?.src || (brand ? BRAND_ICONS[brand.key] : name === "context7" ? CONTEXT7_MARK : anthropic ? ANTHROPIC_MARK : null);
		pluginBrandArtwork.set(plugin, image);
		return image;
	}

	function getPluginIconCandidates(plugin, isDark, composer = false) {
		const theme = isDark ? "dark" : "light";
		const declared = listingIconCandidates(plugin, isDark);
		const inputIcons = composer ? plugin?.icons?.composer?.[theme] || [] : [];
		const otherInputIcons = composer ? plugin?.icons?.composer?.[isDark ? "light" : "dark"] || [] : [];
		const otherDeclared = plugin?.icons?.themed ? listingIconCandidates(plugin, !isDark) : [];
		const verified = getVerifiedPluginArtwork(plugin || {}, String(plugin?.name || "").toLowerCase());
		const directoryIcon = verified?.directory ? verified.src : null;
		const brand = getBundledPluginBrand(plugin);
		if (plugin?.iconsDeferred && !plugin.icons) return brand ? [brand] : [];
		let favicon = null;
		try {
			const home = new URL(plugin?.homepage);
			if (/^https?:$/.test(home.protocol) && !/(^|\.)github\.com$/i.test(home.hostname)) favicon = `/universal-plugin-hub/api/icon?u=${encodeURIComponent(home.origin + "/favicon.ico")}`;
		} catch {}
		// Display standalone tile artwork before logotypes meant for wider layouts.
		const portrait = [...(plugin?.icons?.portrait?.light || []), ...(plugin?.icons?.portrait?.dark || [])];
		return [...new Set([...inputIcons, directoryIcon, ...declared, ...otherInputIcons, ...otherDeclared, brand, ...portrait, favicon, getGithubAvatarUrl(plugin)].filter((url) => typeof url === "string" && (url.startsWith("/universal-plugin-hub/api/") || url.startsWith("data:image/"))))];
	}

	function listingIconCandidates(plugin, isDark) {
		const icons = plugin?.icons;
		if (isDark && icons?.themed && icons.dark?.length) return icons.dark;
		return icons?.light?.length ? icons.light : icons?.dark || [];
	}

	function catalogIconIdentity(plugin) {
		return JSON.stringify([plugin?.sourceId, plugin?.name, plugin?.source, plugin?.version]);
	}

	function catalogImageCandidates(plugin, artwork, isDark) {
		const { icons } = plugin;
		const installed = listingIconCandidates(plugin, isDark).flatMap(src => [icons?.previews?.[src], src]);
		const publisher = artwork?.publisher ? artwork.src : icons?.previews?.[getGithubAvatarUrl(plugin)];
		const bundledBrand = getBundledPluginBrand(plugin);
		const verified = getVerifiedPluginArtwork(plugin, String(plugin.name || "").toLowerCase());
		const authored = artwork?.publisher ? [] : isDark ? [artwork?.dark, artwork?.src] : [artwork?.src, artwork?.dark];
		const alternate = icons?.themed ? listingIconCandidates(plugin, !isDark).flatMap(src => [icons.previews?.[src], src]) : [];
		return [...new Set([
			verified?.directory ? verified.src : null,
			...(artwork?.product ? [...installed, ...authored] : [...authored, ...installed]),
			...alternate, bundledBrand, publisher,
		].filter(isCatalogImageSource))];
	}

	// Keep the last painted source across navigation. Only the open preview,
	// detail or install dialog subscribes, never the grid or its other cards.
	const WAITING_FOR_LISTING_ICON = Symbol("waiting for listing artwork");
	function catalogIconDisplay(displays, key) {
		if (!displays) return;
		if (displays.has(key)) return displays.get(key);
		let current, listeners;
		const display = {
			read: () => current,
			subscribe(listener) {
				(listeners ??= new Set()).add(listener);
				return () => listeners.delete(listener);
			},
			publish(src) {
				if (current === src) return;
				current = src;
				listeners?.forEach(listener => listener());
			},
		};
		displays.set(key, display);
		return display;
	}

	function SharedCatalogIcon({ display, ...props }) {
		const src = React.useSyncExternalStore(display.subscribe, display.read);
		// On a theme change the card publishes in this same layout pass.
		// Avoid mounting a competing image before that commit finishes.
		const [checked, setChecked] = useState(null);
		useLayoutEffect(() => {
			if (src === undefined) setChecked(display);
		}, [display, src]);
		if (src === undefined && checked !== display) return null;
		if (src === WAITING_FOR_LISTING_ICON) return h(CatalogPluginIcon, { ...props, artworkPending: true, preparedIcon: null });
		// null is a deliberate badge. Only undefined needs normal discovery.
		return h(CatalogPluginIcon, { ...props, key: src, preparedIcon: src });
	}

	function CatalogPluginIcon({ plugin, artwork, artworkPending, presentation, preparedIcon, eager, isDark, publish }) {
		const [shown, setShown] = useState(null);
		const [failures, setFailures] = useState(null);
		// Preserve a painted listing until its identity, theme or explicit
		// refresh changes. An unresolved badge can pick up artwork on return.
		const committed = useRef(null);
		const fresh = useMemo(() => preparedIcon === undefined
			? catalogImageCandidates(plugin, artwork, isDark) : (preparedIcon ? [preparedIcon] : []), [plugin, artwork, isDark, preparedIcon]);
		const previous = committed.current;
		const sameCatalog = presentation?.catalogKey && previous?.visit.catalogKey === presentation.catalogKey;
		const reuse = previous && (presentation === null || previous.visit === presentation || (sameCatalog && shown));
		const candidates = reuse ? previous.candidates : fresh;
		const failureScope = presentation || previous?.visit;
		const failed = failures?.scope === failureScope ? failures?.urls : null;
		const image = candidates.find(src => !failed?.has(src));
		const request = useMemo(() => ({ active: true, scope: failureScope }), [image]);
		useLayoutEffect(() => {
			if (presentation) committed.current = { visit: presentation, candidates };
			// The same DOM image can still be decoding across a refresh.
			// Its eventual failure belongs to the visit that still uses it.
			request.scope = failureScope;
		}, [presentation, candidates, request, failureScope]);
		useLayoutEffect(() => {
			request.active = true;
			return () => { request.active = false; };
		}, [request]);
		const rejectImage = (img, src, pending) => {
			if (!request.active) return;
			img.setAttribute("data-failed", "");
			const { scope } = request;
			if (pending) setFailures(last => {
				const urls = last?.scope === scope ? last?.urls : null;
				return urls?.has(src) ? last : { scope, urls: new Set([...(urls || []), src]) };
			});
		};
		const renderImage = (src, pending) => h("img", {
			key: src, src, alt: "", decoding: "async", loading: eager || src === preparedIcon ? "eager" : "lazy",
			width: 38, height: 38,
			ref: (img) => {
				if (img?.complete && img.naturalWidth > 0) finishImage(img, src, pending);
			},
			onLoad: ({ currentTarget: img }) => {
				finishImage(img, src, pending);
			},
			onError: ({ currentTarget: img }) => rejectImage(img, src, pending),
		});
		function finishImage(img, src, pending) {
			decodeArtwork(img, () => {
				if (request.active && pending && shown !== src) setShown(src);
			}, () => rejectImage(img, src, pending));
		}
		const keepShown = shown && (artworkPending || candidates.length);
		// The prepared screen can paint the exact decoded asset before the
		// mounted image fires load. Both layers reference the same resource.
		const immediate = (preparedIcon && image === preparedIcon) || eager || image?.startsWith("data:image/");
		const underlay = keepShown ? shown : (immediate ? image : null);
		// Before the first paint, share the pending candidate too, so a
		// preview cannot restart from a URL the listing has already rejected.
		const displayed = underlay || image || (artworkPending ? undefined : null);
		useLayoutEffect(() => {
			if (!publish) return;
			if (displayed !== undefined) return publish(displayed);
			// A pending card and an unmounted card need different fallbacks.
			publish(WAITING_FOR_LISTING_ICON);
			return () => publish(undefined);
		}, [publish, displayed]);
		return h("span", { className: "cpm-card-icon cpm-market-artwork", "aria-hidden": true,
			"data-cpm-icon-theme": isDark ? "dark" : "light",
			"data-cpm-icon-pending": (!keepShown && !reuse && artworkPending) || (image && shown !== image) ? "" : undefined,
			"data-cpm-icon-waiting": !underlay && !reuse && artworkPending ? "" : undefined,
			"data-cpm-graphic": image || underlay ? undefined : getPluginBadge(plugin).icon,
			style: underlay ? { "--cpm-local-artwork": `url("${underlay}")` } : undefined,
		},
			image ? (shown && shown !== image ? [renderImage(shown, false), renderImage(image, true)] : renderImage(image, true))
				: keepShown ? renderImage(shown, false) : null,
		);
	}

	function isCatalogImageSource(src) {
		return typeof src === "string" && (src.startsWith("data:image/") || src.startsWith("/universal-plugin-hub/api/plugin-icon?")
			|| src.startsWith("/universal-plugin-hub/api/brand-icon?"));
	}

	const emptyArtwork = new Map();
	const readyArtworkSources = new Set();
	let artworkCanvas;
	function isEmptyRasterArtwork(image) {
		const { src } = image;
		// SVGs can draw differently in the browser and in an offscreen canvas.
		if (typeof document === "undefined") return false;
		const local = typeof window !== "undefined" && src.startsWith(window.location.origin + "/universal-plugin-hub/api/plugin-icon?")
			? new URL(src).searchParams.get("path") : null;
		if (!/^data:image\/(?:png|webp|avif);/i.test(src) && !/\.(?:png|webp|avif)$/i.test(local || "")) return false;
		if (emptyArtwork.has(src)) return emptyArtwork.get(src);
		try {
			const size = 48;
			if (!artworkCanvas) {
				artworkCanvas = document.createElement("canvas");
				artworkCanvas.width = artworkCanvas.height = size;
			}
			const context = artworkCanvas.getContext("2d", { willReadFrequently: true });
			context.clearRect(0, 0, size, size);
			context.drawImage(image, 0, 0, size, size);
			const pixels = context.getImageData(0, 0, size, size).data;
			const empty = !pixels.some((value, index) => index % 4 === 3 && value > 0);
			if (emptyArtwork.size >= 1024) emptyArtwork.delete(emptyArtwork.keys().next().value);
			emptyArtwork.set(src, empty);
			return empty;
		} catch { return false; }
	}

	function markArtworkReady(image) {
		if (!image?.complete || !image.naturalWidth || image.hasAttribute("data-failed")) return false;
		if (image.hasAttribute("data-ready")) return true;
		if (isEmptyRasterArtwork(image)) {
			image.setAttribute("data-failed", "");
			return false;
		}
		if (readyArtworkSources.size >= 256) readyArtworkSources.delete(readyArtworkSources.values().next().value);
		readyArtworkSources.add(image.src);
		image.setAttribute("data-ready", "");
		return true;
	}

	const decodingArtwork = new WeakSet();
	function decodeArtwork(image, onReady, onError) {
		if (image.hasAttribute("data-failed") || decodingArtwork.has(image)) return;
		const finish = () => {
			if (image.isConnected === false && !image.closest?.(".cpm-browse-rows")) return;
			if (markArtworkReady(image)) onReady();
			else onError();
		};
		if (image.hasAttribute("data-ready") || (image.complete && image.naturalWidth && readyArtworkSources.has(image.src))
			|| typeof image.decode !== "function") {
			finish();
			return;
		}
		decodingArtwork.add(image);
		void image.decode().finally(() => decodingArtwork.delete(image)).then(finish, () => {
			if (image.isConnected !== false || image.closest?.(".cpm-browse-rows")) onError();
		});
	}

	const FALLBACK_RULES = [
		[/\b(brainstorm|brainstorming|brain|mind)\b|头脑风暴|大脑/, "brain"],
		[/\b(first principles|mental models?|reasoning|logic)\b|第一性原理|心智模型|逻辑/, "compass-tool"],
		[/\b(bq|interview|grill|grilling|conversation|chat|discuss)\b|面试|沟通|讨论/, "chat-circle-dots"],
		[/\b(resume|cv|profile|identity)\b|简历|档案/, "identification-card"],
		[/\b(salary|negotiation|negotiate|negotiating)\b|谈薪|谈判/, "handshake"],
		[/\b(compare|comparison|decision)\b|对比|决策/, "scales"],
		[/\b(job|career|offer|recruit|hiring|business)\b|求职|招聘|职场/, "briefcase"],
		[/\b(learn eng|english|translate|translation|language|i18n)\b|英语|翻译|语言/, "translate"],
		[/\b(memo|memory|memorize|flashcard|flashcards|maimemo)\b|记忆|背单词|墨墨/, "stack"],
		[/\b(teach|learn|learning|homework|cs61b|education|course|study)\b|教学|学习|课程/, "graduation-cap"],
		[/\b(research|investigate|science|scientific)\b|研究|科研|调研/, "microscope"],
		[/\b(note|notes|notebook|obsidian|wiki|knowledge)\b|笔记|知识库/, "notebook"],
		[/\b(ppt|presentation|presentations|slides|slide|keynote)\b|演示|幻灯片/, "presentation-chart"],
		[/\b(image|photo|picture|draw|illustration|canvas)\b|图像|图片|插画|海报/, "image-square"],
		[/\b(humanizer|unslop|write|writing|writer|copywriting|article|text|markdown)\b|润色|写作|文章|文案/, "pen-nib"],
		[/\b(triage|kanban|project|projects)\b|分诊|看板|项目/, "kanban"],
		[/\b(ticket|tickets|issue|issues)\b|工单|票据/, "ticket"],
		[/\b(spec|specification|plan|planning|blueprint)\b|规格|规范|规划/, "blueprint"],
		[/\b(how|workflow|architecture|orchestration|pipeline|automation)\b|流程|架构|编排/, "tree-structure"],
		[/\b(why|question|questions|explain)\b|为什么|提问|解释/, "question"],
		[/\b(setup|config|configuration|settings|controls)\b|配置|设置/, "sliders-horizontal"],
		[/\b(find|search|discovery|lookup|retrieval|rag)\b|查找|搜索|检索/, "magnifying-glass"],
		[/\b(reverse engineer|cpu|firmware|binary|kernel|chip)\b|逆向|内核|芯片/, "cpu"],
		[/\b(karpathy|implement|code|coding|dev|developer|sdk|lsp|compiler|programming)\b|编程|代码|开发/, "code-block"],
		[/\b(design|ui|ux|frontend|layout|glass|theme|color)\b|设计|界面|布局/, "stack"],
		[/\b(terminal|cli|shell|bash|console|command)\b|终端|命令行/, "terminal-window"],
		[/\b(database|sql|postgres|mysql|redis|storage|data)\b|数据库|存储/, "database"],
		[/\b(security|guard|safety|audit|verify|permission)\b|安全|审计|权限/, "shield-check"],
		[/\b(lock|encryption|privacy|secret|credential|oauth)\b|加密|隐私|密钥/, "lock-key"],
		[/\b(video|film|movie|animation|editing)\b|视频|影片|动画/, "film-strip"],
		[/\b(audio|voice|speech|music|podcast|sound)\b|音乐|语音|音频/, "music-notes"],
		[/\b(calendar|schedule|cron|time|daily)\b|日历|日程|定时/, "calendar-blank"],
		[/\b(chart|analytics|statistics|metrics|growth)\b|图表|统计|增长/, "chart-line-up"],
		[/\b(finance|money|billing|payment|currency)\b|金融|财务|支付/, "currency-circle-dollar"],
		[/\b(shop|shopping|commerce|store|cart)\b|购物|电商|商店/, "shopping-bag-open"],
		[/\b(bug|debug|error|test|testing|diagnosis)\b|调试|测试|诊断/, "bug"],
		[/\b(git|github|branch|commit|repository)\b|分支|提交|仓库/, "git-branch"],
		[/\b(bridge|gateway|integration|connect|link)\b|网关|桥接|连接/, "link-simple"],
		[/\b(cloud|server|deploy|container|docker|backend)\b|云端|部署|服务器/, "cloud"],
		[/\b(web|browser|crawl|scrape|internet)\b|网页|浏览器|网络/, "globe"],
		[/\b(book|docs|documentation|read|reading)\b|文档|阅读|手册/, "book-open-text"],
		[/\b(agent|robot|assistant|bot)\b|智能体|助手|机器人/, "robot"],
		[/\b(ai|llm|prompt|generate|magic)\b|提示词|生成|大模型/, "sparkle"],
		[/\b(plugin|plugins|package|bundle|toolkit)\b|插件|工具箱/, "puzzle-piece"],
	];
	const BADGE_CACHE = new Map();
	function getPluginBadge(plugin) {
		const name = String(plugin?.name || "").toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, " ");
		const display = String(plugin?.displayName || "").toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, " ");
		const description = String(plugin?.description || "").toLowerCase();
		const key = JSON.stringify([name, display, description]);
		if (BADGE_CACHE.has(key)) return BADGE_CACHE.get(key);
		// Names are the strongest signal; incidental words in long descriptions
		// must not turn a writing skill into an audio or transport icon.
		const rule = FALLBACK_RULES.find(([match]) => match.test(name + " " + display))
			|| FALLBACK_RULES.find(([match]) => match.test(description));
		const icon = rule?.[1] || "puzzle-piece";
		const badge = { icon, src: CATALOG_FALLBACK_ART[icon] };
		if (BADGE_CACHE.size >= 1024) BADGE_CACHE.delete(BADGE_CACHE.keys().next().value);
		BADGE_CACHE.set(key, badge);
		return badge;
	}

	// Icons that have rendered at least once. Remembering this across restarts is
	// what stops the cold-start flash: a fresh page used to start with an empty
	// set, so every icon showed its fallback badge until its image arrived —
	// visible only on the rows that actually hit the network, which read as
	// "these few icons reload every time".
	const LOADED_AVATARS = new Set();
		const FAILED_ICON_URLS = new Map();
	const LOADED_AVATARS_KEY = "cpm_loaded_icons_v1";
	// Deferred: touching localStorage while this module is still being evaluated
	// throws outright in a storage-disabled or sandboxed context, and an escaping
	// exception there aborts the whole client module before anything mounts.
	let loadedAvatarsRestored = false;
	function restoreLoadedAvatars() {
		if (loadedAvatarsRestored) return;
		loadedAvatarsRestored = true;
		try {
			const saved = JSON.parse(localStorage.getItem(LOADED_AVATARS_KEY) || "[]");
			if (Array.isArray(saved)) for (const url of saved) if (typeof url === "string" && url) LOADED_AVATARS.add(url);
		} catch {}
	}
	function isKnownAvatar(url) {
		restoreLoadedAvatars();
		return LOADED_AVATARS.has(url);
	}
	let loadedAvatarsDirty = false;
	const defer = (fn) => { try { if (typeof queueMicrotask === "function") return queueMicrotask(fn); } catch {} fn(); };
	function persistLoadedAvatars() {
		if (!loadedAvatarsDirty) return;
		loadedAvatarsDirty = false;
		try { localStorage.setItem(LOADED_AVATARS_KEY, JSON.stringify([...LOADED_AVATARS].slice(-2048))); } catch {}
	}
	function trackLoadedAvatar(url) {
		if (!url || url.startsWith("data:")) return;
		restoreLoadedAvatars();
		// Only a real change is worth a write: a restart re-reports every icon it
		// already knows, and rewriting an identical 2048-entry set on each boot is
		// pure work.
		if (LOADED_AVATARS.has(url)) return;
		if (LOADED_AVATARS.size >= 2048) LOADED_AVATARS.delete(LOADED_AVATARS.values().next().value);
		LOADED_AVATARS.add(url);
		loadedAvatarsDirty = true;
		// Batched: a list of icons loads at once and one write per icon would
		// stringify the whole set dozens of times in the same frame.
		defer(persistLoadedAvatars);
	}
	function forgetLoadedAvatar(url) {
		restoreLoadedAvatars();
		if (!LOADED_AVATARS.delete(url)) return;
		loadedAvatarsDirty = true;
		defer(persistLoadedAvatars);
	}

	function PluginIcon({ plugin, isDark, eager = false, preferPreview = false, composer = false, artwork, artworkPending, presentation, preparedIcon, catalog = false, displayedIcons, listing = false }) {
		const candidates = useMemo(() => catalog ? [] : getPluginIconCandidates(plugin, isDark, composer), [plugin, isDark, composer, catalog]);
		if (catalog) {
			const key = catalogIconIdentity(plugin);
			const display = catalogIconDisplay(displayedIcons, key);
			if (display && !listing) return h(SharedCatalogIcon, { key, display, plugin, artwork, artworkPending, eager, isDark });
			return h(CatalogPluginIcon, {
				key, plugin: plugin || {}, artwork, artworkPending, presentation, preparedIcon, eager, isDark, publish: display?.publish,
			});
		}
		const first = candidates[0];
		if (!first) return h(PluginIconFallback, { plugin, isDark, eager });
		const preview = plugin?.icons?.previews?.[first];
		const usePreview = preview && preferPreview && first.startsWith("/universal-plugin-hub/api/plugin-icon?");
		const images = usePreview ? [preview, ...candidates] : candidates;
		return h(PluginIconImage, { key: JSON.stringify([images, preview]), candidates: images, plugin, preview: usePreview ? null : preview, eager, isDark });
		}

		function PluginIconImage({ candidates, plugin, preview, eager, isDark }) {
			const [index, setIndex] = useState(0);
			const [loaded, setLoaded] = useState("");
			const avatarUrl = candidates.slice(index).find((url) => !(FAILED_ICON_URLS.get(url) > Date.now()));
			if (!avatarUrl) return h(PluginIconFallback, { plugin, isDark, eager });
			// History controls scheduling, not visibility: a new <img> can still be
			// fetching or decoding even if this URL loaded on an earlier mount.
			const known = isKnownAvatar(avatarUrl);
			const inline = avatarUrl.startsWith("data:");
			const local = avatarUrl.startsWith("/universal-plugin-hub/api/plugin-icon?") || avatarUrl.startsWith("/universal-plugin-hub/api/skills/icon?");
			const directBrand = avatarUrl.startsWith("/universal-plugin-hub/api/brand-icon?");
			const imgLoaded = inline || directBrand || loaded === avatarUrl;
			const rejectImage = () => {
				forgetLoadedAvatar(avatarUrl);
				if (FAILED_ICON_URLS.size >= 512) FAILED_ICON_URLS.delete(FAILED_ICON_URLS.keys().next().value);
				FAILED_ICON_URLS.set(avatarUrl, Date.now() + 60_000);
				setLoaded("");
				setIndex(candidates.indexOf(avatarUrl) + 1);
			};
			const confirmImage = (image) => {
				decodeArtwork(image, () => {
					trackLoadedAvatar(avatarUrl);
					setLoaded(avatarUrl);
				}, rejectImage);
			};
			return h("span", {
				className: "cpm-card-icon",
				"aria-hidden": true,
				"data-cpm-icon-theme": isDark ? "dark" : "light",
				"data-cpm-icon-pending": loaded !== avatarUrl ? "" : undefined,
			},
				h("span", { className: "cpm-icon-underlay", style: { opacity: imgLoaded ? 0 : 1 } }, inline || directBrand ? null : preview
					? h("img", { src: preview, alt: "", width: 38, height: 38, decoding: "sync" })
					: h(PluginIconFallback, { plugin, eager, underlay: true })),
				// A local icon is a same-origin disk read, so deferring it to
				// the viewport buys nothing and costs a visible placeholder on scroll.
				// Only remote avatars are worth deferring — and never above the fold.
				h("img", { key: avatarUrl, src: avatarUrl, alt: "", width: 38, height: 38, decoding: (inline || known) ? "sync" : "async", loading: (inline || eager || known || local) ? "eager" : "lazy",
					ref: (image) => {
						// A memory-cached image can be ready at commit, before onLoad.
						// Confirm this element before paint to avoid a fallback flash.
						if (image?.complete && image.naturalWidth > 0 && loaded !== avatarUrl) confirmImage(image);
					},
					style: { opacity: imgLoaded ? 1 : 0 },
					onLoad: ({ currentTarget }) => confirmImage(currentTarget),
					onError: rejectImage,
				}),
			);
		}

	function PluginIconFallback({ plugin, isDark, eager = false, underlay = false }) {
		const badge = getPluginBadge(plugin || {});
		const image = h("img", { className: "cpm-icon-badge", src: badge.src, alt: "", width: 34, height: 34,
			loading: underlay || !eager ? "lazy" : "eager", decoding: underlay || !eager ? "async" : "sync",
			fetchPriority: underlay ? "low" : undefined,
		});
		if (underlay) return image;
		return h("span", {
			className: "cpm-card-icon cpm-fallback-icon",
			"aria-hidden": true,
			"data-cpm-icon-theme": isDark ? "dark" : "light",
		}, image);
	}

	const CATALOG_ARTWORK_HEAD_VERSION = 6;
	const CATALOG_ARTWORK_FORMAT = 9;
	const CATALOG_ARTWORK_HEAD = `cpm_catalog_artwork_head_v${CATALOG_ARTWORK_HEAD_VERSION}`;
	const CATALOG_OPENING_TIMEOUT = 2200;
	const CATALOG_ICON_RETRY = 5000;
	const catalogArtwork = new Map();
	const artworkRequests = new Map();
	// The row array lives as long as the catalog in SESSION_STORE. Dropping
	// or refreshing that catalog also releases its previously validated art.
	const artworkByRows = new WeakMap();
	const artworkSourceTokens = new Map();
	const warmedCatalogImages = new Map();
	const preparedCatalogScreens = new Map();
	const preparingCatalogScreens = new Map();
	let artworkStorageChecked = false;

	function cleanCatalogArtworkStorage() {
		if (artworkStorageChecked) return;
		artworkStorageChecked = true;
		for (let index = localStorage.length - 1; index >= 0; index--) {
			const key = localStorage.key(index);
			const version = key?.match(/^cpm_catalog_artwork_head_v(\d+)(?::|$)/)?.[1];
			if (version && Number(version) < CATALOG_ARTWORK_HEAD_VERSION) localStorage.removeItem(key);
		}
	}

	function readCatalogStorage(key, fallback) {
		try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
		catch { return fallback; }
	}

	function rememberCatalogArtwork(sourceId, snapshot) {
		const current = catalogArtwork.get(sourceId);
		if (current) {
			const difference = (current.updatedAt || 0) - (snapshot.updatedAt || 0);
			if (difference > 0 || (difference === 0 && snapshot.partial && !current.partial)) return current;
			// Two opening requests can cover disjoint tiles of one revision.
			// A full snapshot still replaces the set, including removals.
			if (snapshot.partial && difference === 0 && (!current.revision || !snapshot.revision || current.revision === snapshot.revision)) {
				snapshot = { ...snapshot, icons: { ...current.icons, ...snapshot.icons } };
			}
		}
		catalogArtwork.delete(sourceId);
		if (catalogArtwork.size >= 4) catalogArtwork.delete(catalogArtwork.keys().next().value);
		catalogArtwork.set(sourceId, snapshot);
		return snapshot;
	}

	function rememberCatalogArtworkPreview(sourceId, preview) {
		if (preview?.format === CATALOG_ARTWORK_FORMAT && preview.sourceId === sourceId && preview.icons) {
			rememberCatalogArtwork(sourceId, { ...preview, partial: true });
		}
	}

	function readCatalogBootArtwork(sourceId) {
		const boot = globalThis.__UPH_CATALOG_ARTWORK__;
		return boot?.format === CATALOG_ARTWORK_FORMAT && boot.sourceId === sourceId ? boot : null;
	}

	function removeCatalogArtworkHead(sourceId, expectedUpdatedAt) {
		const key = CATALOG_ARTWORK_HEAD + ":" + sourceId;
		try {
			if (expectedUpdatedAt === undefined || readCatalogStorage(key, null)?.updatedAt === expectedUpdatedAt) {
				localStorage.removeItem(key);
			}
		} catch {}
	}

	function forgetCatalogArtwork(sourceId) {
		artworkSourceTokens.delete(sourceId);
		catalogArtwork.delete(sourceId);
		artworkRequests.delete(sourceId);
		forgetPreparedCatalogScreen(sourceId);
		removeCatalogArtworkHead(sourceId);
		if (readCatalogBootArtwork(sourceId)) globalThis.__UPH_CATALOG_ARTWORK__ = null;
	}

	function readCatalogArtworkSeed(sourceId) {
		const fromServer = readCatalogBootArtwork(sourceId);
		try {
			cleanCatalogArtworkStorage();
			const saved = readCatalogStorage(CATALOG_ARTWORK_HEAD + ":" + sourceId, null);
			if (saved?.icons && Number.isFinite(saved.updatedAt)) {
				if (!fromServer || saved.updatedAt > fromServer.updatedAt) return saved;
				if (saved.updatedAt === fromServer.updatedAt) {
					// The server's standard ordering and the last rendered grid
					// can cover different cards from the same artwork revision.
					return { ...saved, ...fromServer, icons: { ...saved.icons, ...fromServer.icons } };
				}
			}
		} catch {}
		return fromServer;
	}

	function saveCatalogArtworkHead(sourceId, icons, visible, updatedAt = 0, pending = false) {
		// Keep just the initial screen's artwork in synchronous storage.
		// The complete snapshot is saved on the plugin server.
		const head = Object.create(null);
		const fallbackNames = [];
		let remaining = 256 * 1024;
		for (const { name } of visible) {
			const entry = icons[name];
			if (!entry?.src) {
				if (!pending || (pending !== true && !pending.has(name))) fallbackNames.push(name);
				continue;
			}
			const bytes = entry.src.length + (entry.dark?.length || 0);
			if (bytes > remaining) continue;
			remaining -= bytes;
			head[name] = entry;
		}
		try {
			cleanCatalogArtworkStorage();
			const key = CATALOG_ARTWORK_HEAD + ":" + sourceId;
			const previous = readCatalogStorage(key, null);
			if (previous?.updatedAt > updatedAt) return;
			const storedSources = readCatalogStorage(CATALOG_ARTWORK_HEAD, []);
			const oldSources = Array.isArray(storedSources) ? storedSources : [];
			const recent = [sourceId, ...oldSources.filter(id => id !== sourceId)];
			for (const expired of recent.slice(4)) localStorage.removeItem(CATALOG_ARTWORK_HEAD + ":" + expired);
			const payload = JSON.stringify({ updatedAt, icons: head, fallbackNames });
			if (payload !== JSON.stringify(previous)) localStorage.setItem(key, payload);
			if (oldSources[0] !== sourceId) localStorage.setItem(CATALOG_ARTWORK_HEAD, JSON.stringify(recent.slice(0, 4)));
		} catch {}
	}

	function warmCatalogImage(src) {
		const existing = warmedCatalogImages.get(src);
		if (existing) return existing.ready;
		const image = new Image();
		image.src = src;
		const entry = { image, decoded: false };
		entry.ready = image.decode().then(() => markArtworkReady(image), () => false).then(valid => {
			entry.decoded = valid;
			if (!valid && warmedCatalogImages.get(src) === entry) warmedCatalogImages.delete(src);
			return valid;
		});
		if (warmedCatalogImages.size >= 192) warmedCatalogImages.delete(warmedCatalogImages.keys().next().value);
		warmedCatalogImages.set(src, entry);
		return entry.ready;
	}

	function warmCatalogImages(assets) {
		if (typeof Image !== "function" || typeof Image.prototype.decode !== "function") return Promise.resolve();
		return Promise.all([...new Set(assets)].filter(isCatalogImageSource).map(warmCatalogImage));
	}

	function warmRecentCatalogArtwork(isDark) {
		const recent = readCatalogStorage(CATALOG_ARTWORK_HEAD, []);
		if (!Array.isArray(recent)) return;
		const known = new Set(SESSION_STORE.state.sources.map(source => source.id));
		for (const sourceId of recent.filter(id => id !== SESSION_STORE.activeSourceId && known.has(id)).slice(0, 2)) {
			const icons = readCatalogArtworkSeed(sourceId)?.icons;
			if (!icons) continue;
			const assets = Object.entries(icons).slice(0, MARKET_OPENING_CARDS).map(([name, artwork]) =>
				catalogImageCandidates({ name, sourceId }, artwork, isDark)[0]);
			void warmCatalogImages(assets);
		}
	}

	async function loadCatalogOpeningArtwork(sourceId, isDark, signal, names) {
		if (!sourceId) return null;
		try {
			// Keep unusually long names out of the request line. Older hosts
			// simply return the full snapshot as before.
			const selection = names?.map(name => "&name=" + encodeURIComponent(name)).join("");
			const path = "/market/artwork?opening=1&sourceId=" + encodeURIComponent(sourceId);
			const snapshot = await api(path + (selection?.length <= 6000 ? selection : ""), { signal });
			if (snapshot?.format !== CATALOG_ARTWORK_FORMAT || !snapshot.icons || typeof snapshot.revision !== "string") return null;
			if (!signal && typeof Image === "function") {
				const assets = (snapshot.openingNames || []).slice(0, MARKET_OPENING_CARDS).map(name => {
					const icon = snapshot.icons[name];
					return (isDark && icon?.dark) || icon?.src;
				});
				let deadline;
				const limit = new Promise(resolve => { deadline = setTimeout(resolve, 180); });
				try {
					await Promise.race([warmCatalogImages(assets), limit]);
				} finally { clearTimeout(deadline); }
			}
			return { ...snapshot, sourceId };
		} catch { return null; }
	}

	function readPreparedCatalogScreen(sourceId, isDark) {
		const screen = preparedCatalogScreens.get(sourceId);
		return screen?.isDark === isDark ? screen.icons : undefined;
	}

	function forgetPreparedCatalogScreen(sourceId) {
		preparingCatalogScreens.delete(sourceId);
		preparedCatalogScreens.delete(sourceId);
	}

	function mergeCatalogArtwork(seed, snapshot) {
		if (!snapshot) return seed?.icons;
		if ((!snapshot.pending && !snapshot.partial) || !seed?.icons) return snapshot.icons;
		return { ...seed.icons, ...snapshot.icons };
	}

	function verifiedArtworkForRows(rows, sourceId) {
		const entry = artworkByRows.get(rows);
		return entry && entry.snapshot.sourceId === sourceId && entry.token === artworkSourceTokens.get(sourceId) ? entry : undefined;
	}

	async function withCatalogPreparation(task, controller = new AbortController()) {
		const timer = setTimeout(() => controller.abort(new globalThis.DOMException("Catalog preparation timed out", "TimeoutError")), CATALOG_OPENING_TIMEOUT);
		try {
			return await task(controller.signal);
		} finally {
			clearTimeout(timer);
		}
	}

	async function prepareCatalogScreen(sourceId, rows, isDark, signal) {
		if (!rows.length || typeof Image !== "function" || typeof Image.prototype.decode !== "function") return;
		const previous = readPreparedCatalogScreen(sourceId, isDark);
		const wanted = rows.map(plugin => ({ plugin, key: catalogIconIdentity(plugin) }));
		const savedFor = ({ plugin, key }) => {
			const entry = previous?.get(plugin.name);
			return entry?.key === key ? entry : undefined;
		};
		if (wanted.every(row => savedFor(row)?.src)) return;
		const seed = readCatalogArtworkSeed(sourceId);
		let snapshot = catalogArtwork.get(sourceId);
		const attempt = {};
		preparingCatalogScreens.set(sourceId, attempt);
		try {
			const missing = wanted.some(row => {
				const { name } = row.plugin;
				const cached = savedFor(row);
				return !cached?.src && (!cached || Date.now() >= cached.retryAt) && !snapshot?.icons?.[name]
					&& !seed?.icons?.[name] && !seed?.fallbackNames?.includes(name);
			});
			if (missing && (!snapshot || snapshot.partial || snapshot.pending)) {
				const opening = await loadCatalogOpeningArtwork(sourceId, isDark, signal, wanted.map(row => row.plugin.name));
				if (preparingCatalogScreens.get(sourceId) !== attempt) return;
				snapshot = opening && !signal.aborted
					? rememberCatalogArtwork(sourceId, { ...opening, partial: true })
					: catalogArtwork.get(sourceId);
			}
			const icons = mergeCatalogArtwork(seed, snapshot);
			const result = new Map(previous);
			let stop;
			const deadline = new Promise(resolve => {
				stop = resolve;
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", resolve, { once: true });
			});
			try {
				await Promise.race([deadline, Promise.all(wanted.map(async row => {
					const { plugin, key } = row;
					const cached = savedFor(row);
					if (cached?.src) return;
					const candidates = catalogImageCandidates(plugin, icons?.[plugin.name], isDark);
					const first = candidates[0];
					if (cached && cached.first === first && Date.now() < cached.retryAt
						&& !candidates.some(src => warmedCatalogImages.get(src)?.decoded)) return;
					result.set(plugin.name, { key, src: null, first, retryAt: Date.now() + CATALOG_ICON_RETRY });
					for (const src of candidates) {
						if (signal.aborted) break;
						if (await warmCatalogImage(src)) {
							result.set(plugin.name, { key, src });
							return;
						}
					}
				}))]);
			} finally {
				signal.removeEventListener("abort", stop);
			}
			if (preparingCatalogScreens.get(sourceId) !== attempt || (signal.aborted && signal.reason?.name !== "TimeoutError")) return;
			// Take a snapshot so a decoder still running after the deadline cannot repaint a visible screen.
			preparedCatalogScreens.delete(sourceId);
			if (preparedCatalogScreens.size >= 16) preparedCatalogScreens.delete(preparedCatalogScreens.keys().next().value);
			preparedCatalogScreens.set(sourceId, { isDark, icons: new Map(result) });
		} finally {
			if (preparingCatalogScreens.get(sourceId) === attempt) preparingCatalogScreens.delete(sourceId);
		}
	}

	function useCatalogArtwork(sourceId, rows, lastScroll, detailKey) {
		const seed = useMemo(() => readCatalogArtworkSeed(sourceId), [sourceId]);
		const [current, setCurrent] = useState(null);
		const [failedSource, setFailedSource] = useState(null);
		useEffect(() => {
			if (!sourceId || sourceId === "skills-local" || (!Array.isArray(rows) && rows !== true)) return;
			const verified = verifiedArtworkForRows(rows, sourceId);
			const recent = catalogArtwork.get(sourceId);
			if (verified && verified.detailKey === detailKey
				&& verified.expires > Date.now() && (!recent || recent === verified.snapshot)) return;
			const token = artworkSourceTokens.get(sourceId) || {};
			artworkSourceTokens.set(sourceId, token);
			let active = true;
			const isCurrent = () => active && artworkSourceTokens.get(sourceId) === token;
			let publishTimer;
			let pollTimer;
			let failures = 0;
			const requestPath = "/market/artwork?sourceId=" + encodeURIComponent(sourceId);
			const cached = recent || verified?.snapshot;
			const request = cached?.revision && cached.status !== undefined && !cached.partial
				? requestPath + "&revision=" + encodeURIComponent(cached.revision) : requestPath;
			// Catalog revision changes get their own request. Scope the pending lookup
			// to the actual array so an old catalog cannot publish over a new one.
			let pending = artworkRequests.get(sourceId);
			if (!pending || pending.rows !== rows || pending.detailKey !== detailKey) {
				pending = { rows, detailKey, promise: api(request) };
				artworkRequests.set(sourceId, pending);
				const clear = () => { if (artworkRequests.get(sourceId) === pending) artworkRequests.delete(sourceId); };
				pending.promise.then(clear, clear);
			}
			const poll = (path, delay) => {
				if (isCurrent()) pollTimer = setTimeout(() => { if (isCurrent()) void api(path).then(accept, retry); }, delay);
			};
			const retry = () => {
				if (!isCurrent()) return;
				failures++;
				if (failures >= 2) setFailedSource(sourceId);
				poll(requestPath, 2200);
			};
			const accept = (snapshot) => {
				if (!isCurrent()) return;
				if (snapshot?.format !== CATALOG_ARTWORK_FORMAT) return retry();
				if (snapshot?.pending) {
					const path = requestPath + "&revision=" + encodeURIComponent(snapshot.revision || "");
					poll(path, 350);
				}
				const previous = catalogArtwork.get(sourceId);
				const sameRevision = previous && previous.revision === snapshot.revision && !previous.partial;
				const icons = snapshot.icons || (sameRevision ? previous.icons : cached?.revision === snapshot.revision ? cached?.icons : null);
				if (!icons || typeof snapshot.revision !== "string") {
					if (!snapshot.pending) retry();
					return;
				}
				failures = 0;
				setFailedSource(previous => previous === sourceId ? null : previous);
				const updatedAt = snapshot.updatedAt || 0;
				if (Math.max(previous?.updatedAt || 0, readCatalogBootArtwork(sourceId)?.updatedAt || 0) > updatedAt) return;
				// A browser preview can outlive its server cache. Once the host
				// answers, only host snapshots may reject an older response.
				if (!snapshot.pending && seed?.updatedAt > updatedAt) removeCatalogArtworkHead(sourceId, seed.updatedAt);
				if (publishTimer !== undefined) clearTimeout(publishTimer);
				const status = snapshot.pending ? snapshot.pendingNames?.join("\0") ?? true : false;
				const value = sameRevision && previous.status === status && previous.scanning === snapshot.scanning ? previous : { ...snapshot, icons, sourceId, status };
				const publish = () => {
					if (!isCurrent()) return;
					const remaining = 180 - (Date.now() - (lastScroll?.current || 0));
					if (remaining > 0) {
						publishTimer = setTimeout(publish, remaining);
						return;
					}
					const latest = rememberCatalogArtwork(sourceId, value);
					if (Array.isArray(rows) && !snapshot.pending && latest === value) {
						artworkByRows.set(rows, { snapshot: latest, token, detailKey, expires: Date.now() + 5 * 60_000 });
					}
					const show = () => setCurrent(previous => previous?.snapshot === latest && previous.rows === rows ? previous : { snapshot: latest, rows, token });
					if (previous && typeof React.startTransition === "function") React.startTransition(show);
					else show();
				};
				publish();
			};
			pending.promise.then(accept, retry);
			return () => { active = false; clearTimeout(publishTimer); clearTimeout(pollTimer); };
		}, [sourceId, rows, lastScroll, detailKey, seed]);
		const shared = catalogArtwork.get(sourceId) || verifiedArtworkForRows(rows, sourceId)?.snapshot;
		const local = current && current.snapshot.sourceId === sourceId && current.rows === rows && current.token === artworkSourceTokens.get(sourceId)
			? current.snapshot : undefined;
		const snapshot = local && (!shared || (local.updatedAt || 0) > (shared.updatedAt || 0)) ? local : shared;
		const pendingNames = useMemo(() => snapshot?.pendingNames && new Set(snapshot.pendingNames), [snapshot?.pendingNames]);
		const pending = failedSource !== sourceId && (snapshot && !snapshot.partial ? (!!snapshot.pending && (pendingNames || true)) : true);
		const icons = useMemo(() => mergeCatalogArtwork(seed, snapshot), [seed, snapshot]);
		const seedIsCurrent = !snapshot || snapshot.updatedAt === seed?.updatedAt;
		const fallbackNames = useMemo(() => new Set(seedIsCurrent ? seed?.fallbackNames : []), [seed, seedIsCurrent]);
		return { icons, localReady: !!snapshot && !snapshot.partial && !snapshot.scanning, ready: !!snapshot && !snapshot.partial && !snapshot.pending, pending, fallbackNames, updatedAt: snapshot?.updatedAt };
	}

	function CatalogArtworkSubscription({ sourceId, rows, lastScroll, onChange }) {
		const { icons } = useCatalogArtwork(sourceId, rows || true, lastScroll);
		useEffect(() => { if (icons) onChange(sourceId, icons); }, [sourceId, icons, onChange]);
		return null;
	}

	function PluginCard({
		plugin,
		iconPlugin = plugin,
		installed,
		installing = false,
			eagerIcon = false,
		isDark,
		onMouseEnter,
		onMouseLeave,
		onClick,
		onManage,
		onInstall,
		action,
		marketplaceIndex,
		artwork,
		artworkPending,
		presentation,
		preparedIcon,
		displayedIcons,
		paged = false,
		catalog = false,
	}) {
		return h("div", {
			className: "cpm-card",
			"data-market-index": marketplaceIndex,
			role: paged ? "listitem" : undefined,
			onMouseEnter: onMouseEnter ? (event) => onMouseEnter(event, plugin) : undefined,
			onMouseLeave: onMouseLeave ? (event) => onMouseLeave(event, plugin) : undefined,
			onClick: onClick ? (event) => onClick(event, plugin) : undefined,
		},
			h(PluginIcon, { plugin: iconPlugin, artwork, artworkPending, presentation, preparedIcon, displayedIcons, listing: true, catalog, isDark, eager: eagerIcon, preferPreview: true }),
			h(action ? "button" : "div", { className: "cpm-card-body" + (action ? " cpm-card-open" : ""), type: action ? "button" : undefined,
			onClick: action ? (event) => { event.stopPropagation(); onClick?.(event, plugin); } : undefined },
				h("div", { className: "cpm-card-name" },
					h("span", { className: "cpm-card-name-text" }, plugin.displayName || plugin.name),
				),
				h("div", { className: "cpm-card-desc" }, plugin.shortDescription || plugin.description || (plugin.author ? `by ${plugin.author}` : "")),
			),
			action || (installed
				? h("button", {
					className: "cpm-card-pill cpm-card-pill-installed",
				onClick: onManage ? (event) => onManage(event, plugin) : undefined,
				}, "管理")
				: h("button", {
					className: "cpm-card-pill",
					disabled: installing,
				onClick: installing ? (event) => event.stopPropagation() : onInstall ? (event) => onInstall(event, plugin) : undefined,
				}, installing ? "安装中…" : "安装")),
		);
	}

	const MarketplaceCard = typeof React !== "undefined" && typeof React.memo === "function" ? React.memo(PluginCard) : PluginCard;

	const MARKET_PAGE_SIZE = 32;
	const MARKET_PAGE_THRESHOLD = MARKET_PAGE_SIZE * 3;
	const MARKET_ROW_PITCH = 62;
	const MARKET_GRID_INSET = 20;
	const MARKET_ONE_COLUMN = "(max-width: 480px)";
	// DSH can restore a maximized window after the plugin has registered.
	// Cover a tall two-column screen even when the initial window is small.
	const MARKET_OPENING_CARDS = 56;

	function rankMarketRows(rows, query, sortBy, isInstalled) {
		let list = rows;
		if (query.trim()) {
			list = rows.map(plugin => ({ plugin, score: calcSearchScore(query, plugin) }))
				.filter(result => result.score > 0)
				.sort((a, b) => b.score - a.score)
				.map(result => result.plugin);
		}
		const byName = (a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name);
		if (sortBy === "name-asc") return [...list].sort(byName);
		if (sortBy === "name-desc") return [...list].sort((a, b) => byName(b, a));
		if (!query.trim()) return [...list].sort((a, b) => Number(isInstalled(b)) - Number(isInstalled(a)) || byName(a, b));
		return list;
	}

	function marketScreenRows(rows, scrollTop = 0) {
		const columns = window.matchMedia?.(MARKET_ONE_COLUMN)?.matches ? 1 : 2;
		const start = Math.max(0, Math.floor((scrollTop - MARKET_GRID_INSET) / MARKET_ROW_PITCH)) * columns;
		const count = (Math.ceil(window.innerHeight / MARKET_ROW_PITCH) + 2) * columns;
		if (start) return rows.slice(start, start + count);
		const desktopRows = Math.ceil((window.screen?.availHeight || 0) / MARKET_ROW_PITCH);
		const desktopColumns = window.screen?.availWidth > 480 ? 2 : columns;
		return rows.slice(0, Math.max(count, MARKET_OPENING_CARDS, desktopRows * desktopColumns));
	}

	function RetainedBrowseRows({ sourceId, sources, cards, paged, count, children }) {
		const outlet = useRef(null);
		const visited = useRef(new Map());
		const portals = typeof document !== "undefined" && getHubReactDOM();
		const entries = new Map(visited.current);
		const rowsInMemory = [...entries].reduce((total, [id, entry]) => id === sourceId ? total : total + entry.count, sourceId ? count : 0);
		for (const [id, entry] of entries) {
			if (!sources.some(source => source.id === id)) {
				entries.delete(id);
			} else if (id !== sourceId && entry.paged && rowsInMemory > 1500) {
				// Keep the pages that the scroller will restore. A small market
				// keeps all its cards; a very large one keeps a viewport plus
				// one neighbouring page on either side while it is detached.
				const top = Math.max(0, (SESSION_STORE.scrollTops?.[id] || 0) - MARKET_GRID_INSET);
				const columns = window.matchMedia?.(MARKET_ONE_COLUMN)?.matches ? 1 : 2;
				const pitch = MARKET_ROW_PITCH * MARKET_PAGE_SIZE / columns;
				const start = Math.max(0, Math.floor(top / pitch) - 1);
				const end = Math.ceil((top + window.innerHeight) / pitch) + 1;
				const pages = entry.cards.props.children.slice(start, end);
				entries.set(id, { ...entry, count: pages.length * MARKET_PAGE_SIZE, paged: false, cards: React.cloneElement(entry.cards, null, pages) });
			}
		}
		if (sourceId && portals) {
			const host = entries.get(sourceId)?.host || document.createElement("div");
			if (!host.className) host.className = "cpm-browse-rows";
			entries.delete(sourceId);
			entries.set(sourceId, { cards, paged, count, children, host });
		}
		useSafeLayoutEffect(() => {
			visited.current = entries;
			const target = outlet.current;
			const host = entries.get(sourceId)?.host;
			if (target && target.firstChild !== (host || null)) target.replaceChildren(...(host ? [host] : []));
		});
		if (!portals) return sourceId ? h(React.Fragment, null, children, cards) : null;
		// Only the active list belongs to the document and its focus order.
		// Detached portal hosts keep their mounted cards and decoded images.
		return h(React.Fragment, null, h("div", { ref: outlet, className: "cpm-browse-rows" }),
			[...entries].map(([id, entry]) => portals.createPortal(h(React.Fragment, null, entry.children, entry.cards), entry.host, id)));
	}

	function renderMarketCards(plugins, renderCard) {
		if (plugins.length < MARKET_PAGE_THRESHOLD) return plugins.map(renderCard);
		const pages = [];
		// Fixed-height, paint-contained groups keep the native scroller's rows
		// available even when the mouse moves several screens between frames.
		for (let start = 0; start < plugins.length; start += MARKET_PAGE_SIZE) {
			const page = plugins.slice(start, start + MARKET_PAGE_SIZE);
			pages.push(h("div", {
				key: start,
				className: "cpm-market-page",
				role: "presentation",
				style: { "--cpm-market-double-rows": Math.ceil(page.length / 2), "--cpm-market-single-rows": page.length },
			}, page.map((plugin, index) => renderCard(plugin, start + index))));
		}
		return h("div", { className: "cpm-market-pages", role: "list", "aria-label": "插件" }, pages);
	}

	function useMarketGridResize(gridRef, sourceId, enabled) {
		useSafeLayoutEffect(() => {
			const grid = gridRef.current;
			const media = window.matchMedia?.(MARKET_ONE_COLUMN);
			if (!enabled || !grid || !media?.addEventListener) return;
			let columns = media.matches ? 1 : 2;
			let top = grid.scrollTop;
			const track = () => {
				if (columns === (media.matches ? 1 : 2)) top = grid.scrollTop;
			};
			const resize = () => {
				const next = media.matches ? 1 : 2;
				if (next === columns) return;
				const offset = top - MARKET_GRID_INSET;
				const firstItem = Math.floor(offset / MARKET_ROW_PITCH) * columns;
				if (offset > 0) grid.scrollTop = MARKET_GRID_INSET + Math.floor(firstItem / next) * MARKET_ROW_PITCH + offset % MARKET_ROW_PITCH;
				columns = next;
				track();
			};
			grid.addEventListener("scroll", track, { passive: true });
			media.addEventListener("change", resize);
			return () => {
				grid.removeEventListener("scroll", track);
				media.removeEventListener("change", resize);
			};
		}, [gridRef, sourceId, enabled]);
	}

	function SkillSwitch({ skill, busy, onToggle }) {
			const [interactive, setInteractive] = useState(false);
			return h("input", { type: "checkbox", switch: "", className: "cpm-toggle cpm-skill-toggle" + (skill.enabled ? " on" : "") + (interactive ? " is-interactive" : ""), role: "switch", checked: !!skill.enabled,
				"aria-label": `启用 ${skill.name}`, style: { appearance: "none", margin: 0 },
				disabled: busy || !skill.available || !!skill.error,
				onClick: e => e.stopPropagation(), onChange: e => { setInteractive(true); onToggle(skill, e.currentTarget.checked); } });
	}

		function useRememberedDetailScroll(identity, containerRef, page, updateMask, content) {
			useLayoutEffect(() => {
				const el = containerRef.current;
				if (!el) return;
				const positions = page ? (page.scrollPositions ||= {}) : {};
				let pending = positions[identity] || 0;
				const restore = () => {
					if (pending !== null) {
						el.scrollTop = pending;
						if (el.scrollTop === pending) pending = null;
					}
					updateMask();
				};
				const save = () => { if (pending === null) positions[identity] = el.scrollTop; };
				const interact = () => { pending = null; save(); };
				restore();
				el.addEventListener?.("scroll", save);
				el.addEventListener?.("wheel", interact, { passive: true });
				el.addEventListener?.("pointerdown", interact);
				el.addEventListener?.("keydown", interact);
				const observer = typeof ResizeObserver === "function" ? new ResizeObserver(restore) : null;
				observer?.observe(el);
				Array.from(el.children || []).forEach(child => observer?.observe(child));
				return () => {
					save();
					observer?.disconnect();
					el.removeEventListener?.("scroll", save);
					el.removeEventListener?.("wheel", interact);
					el.removeEventListener?.("pointerdown", interact);
					el.removeEventListener?.("keydown", interact);
				};
			}, [identity, containerRef, page, updateMask, content]);
		}

		function useDetailScrollMask(identity, containerRef, content, scrollState) {
			const localRef = useRef(null);
			const detailRef = containerRef || localRef;
			const [maskClass, setMaskClass] = useState(" mask-bottom");
			const updateMask = useCallback(() => {
				const el = detailRef.current;
				if (!el) return;
				setMaskClass(el.scrollHeight - el.clientHeight > 4 && el.scrollTop < el.scrollHeight - el.clientHeight - 4 ? " mask-bottom" : "");
			}, [detailRef]);
			useRememberedDetailScroll(identity, detailRef, scrollState, updateMask, content);
			useLayoutEffect(() => {
				updateMask();
				const el = detailRef.current;
				const observer = el && typeof ResizeObserver === "function" ? new ResizeObserver(updateMask) : null;
				if (observer) { observer.observe(el); Array.from(el.children).forEach(child => observer.observe(child)); }
				if (typeof window !== "undefined") window.addEventListener("resize", updateMask);
				return () => { observer?.disconnect(); if (typeof window !== "undefined") window.removeEventListener("resize", updateMask); };
			}, [content, detailRef, updateMask]);
			return { detailRef, maskClass, updateMask };
		}

		function SkillDetail({ skill, onBack, onToggle, onRemove, busy, isDark, containerRef, scrollState }) {
		const [detail, setDetail] = useState(null);
		const [error, setError] = useState("");
		const [removing, setRemoving] = useState(false);
			const { detailRef, maskClass, updateMask } = useDetailScrollMask(skill.id, containerRef, detail || error, scrollState);
		useEffect(() => {
			let live = true;
			setDetail(null); setError("");
			api("/skills/detail?id=" + encodeURIComponent(skill.id)).then(body => { if (live) setDetail(body.skill); }).catch(e => { if (live) setError(e.message); });
			return () => { live = false; };
		}, [skill.id]);
		const uploaded = !!(detail && detail.uploaded);
		const remove = async () => {
			if (!onRemove || removing) return;
			setRemoving(true);
			try { await onRemove(skill); } finally { setRemoving(false); }
		};
			return h("div", { ref: detailRef, onScroll: updateMask, className: "cpm-detail cpm-skill-detail" + maskClass },
				h("div", { className: "cpm-manage-head" },
					h("button", { type: "button", className: "cpm-back", style: { padding: 0 }, onClick: onBack }, h(IconChevronLeft), "Back")),
				h("header", { className: "cpm-skill-header" },
					h("div", { className: "cpm-title-row" },
						h("div", { className: "cpm-title-group" }, h(PluginIcon, { plugin: skill, isDark, eager: true }),
							h("h1", { className: "cpm-title" }, skill.displayName || skill.name)),
						// Removal sits beside the switch it undoes, in reading order
						// before it, rather than detached under the description.
						uploaded && onRemove && h("button", {
							className: "cpm-btn cpm-btn-danger cpm-skill-remove", disabled: removing || busy,
							onClick: remove,
						}, removing ? "Removing…" : "Remove"),
						h(SkillSwitch, { skill, busy, onToggle })),
					skill.description && h("p", { className: "cpm-skill-summary" }, skill.description),
					(skill.activePath || skill.path) && h("div", { className: "cpm-skill-location" },
						h("span", { className: "cpm-skill-location-label" }, "本地文件"),
						h(NativePathLabel, { path: skill.activePath || skill.path }))),
				(skill.statusMessage || skill.error || error) && h("p", { className: "cpm-skill-warning", role: "alert" }, error || skill.statusMessage || skill.error),
				detail ? h("article", { className: "cpm-skill-content", "aria-label": skill.displayName || skill.name },
					h(NativeMarkdownText, { text: detail.content, labels: SKILL_MARKDOWN_LABELS }))
					: !error && h("p", { className: "cpm-skill-loading", role: "status" }, "正在加载…"));
	}

	// ────────────────────────────── Modern Vector SVG Icons ──────────────────────────────
	const IconSearch = ({ size = 14, color = "var(--cpm-muted)" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("circle", { cx: 11, cy: 11, r: 7.5 }),
			h("path", { d: "M21 21l-4.5-4.5" }),
		);

	const topMenuPaths = {
		installed: "M12 2 21 7v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5",
		updates: "M3 10a9.2 9.2 0 0 1 15.5-4.5L21 8m0-6v6h-6 M21 14a9.2 9.2 0 0 1-15.5 4.5L3 16m0 6v-6h6",
		default: "M4 6h16M4 12h12M4 18h8",
		"name-asc": "M3 6h6M3 12h8M3 18h10M18 20V4m-4 4 4-4 4 4",
		"name-desc": "M3 6h10M3 12h8M3 18h6M18 4v16m-4-4 4 4 4-4",
		market: "M4 11v9h16v-9M2 9l2.5-5h15L22 9a2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0ZM10 20v-5h4v5",
		upload: "M12 15V3m-5 5 5-5 5 5M3 14v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4",
		// MCP symbol scaled to the menu's 24-unit grid: https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/favicon.svg
		mcp: "M3.15 11.37L11.49 3.02C12.65 1.87 14.51 1.87 15.67 3.02C16.82 4.17 16.82 6.04 15.67 7.19L9.36 13.5 M9.45 13.41L15.67 7.19C16.82 6.04 18.69 6.04 19.84 7.19L19.88 7.24C21.04 8.39 21.04 10.26 19.88 11.41L12.34 18.96C11.95 19.34 11.95 19.97 12.34 20.35L13.89 21.9 M13.58 5.11L7.41 11.28C6.25 12.43 6.25 14.3 7.41 15.45C8.56 16.61 10.43 16.61 11.58 15.45L17.75 9.28",
	};
	const TopMenuIcon = ({ kind }) => h("svg", {
		width: 16, height: 16, viewBox: "0 0 24 24", fill: "none",
		stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round",
		"aria-hidden": true,
	}, kind === "all"
		? [3, 14].flatMap(x => [3, 14].map(y => h("rect", { key: x + ":" + y, x, y, width: 7, height: 7, rx: 1.5 })))
		: h("path", { d: topMenuPaths[kind] }));

	const IconRefresh = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M21 3v5h-5" }),
			h("path", { d: "M21 8A9 9 0 1 0 20.8 13.5" }),
		);

	const IconPlus = ({ size = 13, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("line", { x1: 12, y1: 5, x2: 12, y2: 19 }),
			h("line", { x1: 5, y1: 12, x2: 19, y2: 12 }),
		);

	const IconGear = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("circle", { cx: 12, cy: 12, r: 3 }),
			h("path", { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" }),
		);

	// Lid and can are separate groups so the hover can lift the lid off the can
	// while the can rocks the other way. The gap between them at rest (y 4..5.6
	// for the handle, the bar at y 6) is what makes the lift read.
	const IconTrash = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.9,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("g", { className: "cpm-del-lid" },
				h("path", { d: "M3.2 6.2h17.6" }),
				h("path", { d: "M8.6 6.2V4.1a1.7 1.7 0 0 1 1.7-1.7h3.4a1.7 1.7 0 0 1 1.7 1.7v2.1" }),
			),
			h("g", { className: "cpm-del-body" },
				h("path", { d: "M18.6 6.2l-0.9 13.1a1.8 1.8 0 0 1-1.8 1.7H8.1a1.8 1.8 0 0 1-1.8-1.7L5.4 6.2" }),
				h("line", { x1: 10.2, y1: 10.6, x2: 10.2, y2: 16.6 }),
				h("line", { x1: 13.8, y1: 10.6, x2: 13.8, y2: 16.6 }),
			),
		);

	const IconClose = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("line", { x1: 18, y1: 6, x2: 6, y2: 18 }),
			h("line", { x1: 6, y1: 6, x2: 18, y2: 18 }),
		);

	const IconLink = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" }),
			h("path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }),
		);

	const IconArrow = ({ size = 11, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0, display: "block" },
		},
			h("polyline", { points: "6 9 12 15 18 9" }),
		);

	const IconChevronDown = ({ size = 11, color = "currentColor", style }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0, display: "block", ...(style || {}) },
		},
			h("polyline", { points: "6 9 12 15 18 9" }),
		);

	const IconChevronUp = ({ size = 11, color = "currentColor", style }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0, display: "block", ...(style || {}) },
		},
			h("polyline", { points: "18 15 12 9 6 15" }),
		);

	const IconChevronLeft = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0, marginRight: 2 },
		},
			h("polyline", { points: "15 18 9 12 15 6" }),
		);

	const IconEye = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" }),
			h("circle", { cx: 12, cy: 12, r: 3 }),
		);

	const IconEyeOff = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" }),
			h("line", { x1: 1, y1: 1, x2: 23, y2: 23 }),
		);

	const IconCheck = ({ size = 13, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("polyline", { points: "20 6 9 17 4 12" }),
		);

	const IconSettings = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" }),
			h("circle", { cx: 12, cy: 12, r: 3 }),
		);

	function renderCountBadge(value) {
		const text = String(value ?? "");
		return h(
			"span",
			{ className: "cpm-badge" + (text.length > 1 ? " is-capsule" : "") },
			h("span", { className: "cpm-badge-num" }, text),
		);
	}

	function CustomSelect({ value, options, onChange, openUp = false }) {
		const [open, setOpen] = useState(false);
		const ref = useRef(null);

		useEffect(() => {
			if (!open) return;
			const handleOutside = (e) => {
				if (ref.current && !ref.current.contains(e.target)) {
					setOpen(false);
				}
			};
			const handleKeyDown = (e) => {
				if (e.key === "Escape") {
					setOpen(false);
				}
			};
			document.addEventListener("mousedown", handleOutside);
			document.addEventListener("keydown", handleKeyDown);
			return () => {
				document.removeEventListener("mousedown", handleOutside);
				document.removeEventListener("keydown", handleKeyDown);
			};
		}, [open]);

		const activeOption = options.find((o) => o.value === value) || options[0];

		return h("div", { ref, className: "cpm-custom-select" + (open ? " is-open" : "") },
			h("button", {
				type: "button",
				className: "cpm-select-trigger" + (open ? " open" : ""),
				"aria-expanded": open,
				onClick: () => setOpen(!open),
			},
				h("span", null, activeOption?.label || ""),
				h("span", { className: "cpm-select-chevron" },
					h("svg", { width: 13, height: 13, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round" },
						h("polyline", { points: "6 9 12 15 18 9" })
					),
				),
			),
			open && h("div", { className: "cpm-select-menu" },
				options.map((opt) => {
					const isSelected = opt.value === value;
					return h("div", {
						key: opt.value,
						className: "cpm-select-item" + (isSelected ? " selected" : ""),
						onClick: () => {
							onChange(opt.value);
							setOpen(false);
						},
					},
						h("span", null, opt.label),
						isSelected && h(IconCheck, { size: 14 }),
					);
				}),
			),
		);
	}

	const CPM_TOOLTIP_MARGIN = 12;
	const CPM_TOOLTIP_MARGIN_Y = 8;
	const CPM_TOOLTIP_GAP = 8;

	function getTooltipViewport(viewport) {
		return {
			width: viewport && viewport.width > 0 ? viewport.width : (typeof window !== "undefined" ? window.innerWidth : 1280),
			height: viewport && viewport.height > 0 ? viewport.height : (typeof window !== "undefined" ? window.innerHeight : 800),
		};
	}

	/**
	 * Compute viewport-safe coordinates and flip direction for a floating tooltip.
	 * Keeps the tooltip horizontally centered over its trigger (clamped to margin)
	 * and sets transform-origin to track the trigger's center across clamps/flips.
	 */
	function placeTooltip(anchorRect, tipWidth, tipHeight, viewport) {
		const { width: vw, height: vh } = getTooltipViewport(viewport);
		const anchorW = anchorRect.width != null ? anchorRect.width : (anchorRect.right - anchorRect.left);
		const anchorBottom = anchorRect.bottom != null ? anchorRect.bottom : anchorRect.top + (anchorRect.height || 0);
		const triggerCenterX = anchorRect.left + anchorW / 2;
		const maxLeft = Math.max(CPM_TOOLTIP_MARGIN, vw - tipWidth - CPM_TOOLTIP_MARGIN);
		const left = Math.round(Math.max(CPM_TOOLTIP_MARGIN, Math.min(maxLeft, triggerCenterX - tipWidth / 2)));
		const originPx = tipWidth > 0 ? Math.max(8, Math.min(tipWidth - 8, triggerCenterX - left)) : 0;
		const originX = tipWidth > 0 ? (Math.round((originPx / tipWidth) * 1000) / 10) + "%" : "50%";

		const aboveTop = anchorRect.top - tipHeight - CPM_TOOLTIP_GAP;
		const belowTop = anchorBottom + CPM_TOOLTIP_GAP;
		const spaceAbove = anchorRect.top - CPM_TOOLTIP_MARGIN_Y;
		const spaceBelow = vh - CPM_TOOLTIP_MARGIN_Y - anchorBottom;

		if (aboveTop >= CPM_TOOLTIP_MARGIN_Y) {
			return {
				left,
				top: Math.round(aboveTop),
				placement: "top",
				originX,
				originY: "100%",
			};
		}
		if (spaceBelow > spaceAbove) {
			const maxTop = Math.max(CPM_TOOLTIP_MARGIN_Y, vh - tipHeight - CPM_TOOLTIP_MARGIN_Y);
			return {
				left,
				top: Math.round(Math.min(maxTop, Math.max(CPM_TOOLTIP_MARGIN_Y, belowTop))),
				placement: "bottom",
				originX,
				originY: "0%",
			};
		}
		return {
			left,
			top: Math.round(CPM_TOOLTIP_MARGIN_Y),
			placement: "top",
			originX,
			originY: "100%",
		};
	}

	/**
	 * Verify CSS Anchor Positioning actually aligned the popover to its trigger.
	 * Catches ancestor containment / anchor-scope isolation where CSS anchor fails silently.
	 */
	function isAnchoredTipAligned(anchorRect, tipRect, viewport) {
		if (!anchorRect || !tipRect || !(tipRect.width > 0) || !(tipRect.height > 0)) return false;
		const expected = placeTooltip(anchorRect, tipRect.width, tipRect.height, viewport);
		const anchorBottom = anchorRect.bottom != null ? anchorRect.bottom : anchorRect.top + (anchorRect.height || 0);
		const tipBottom = tipRect.bottom != null ? tipRect.bottom : tipRect.top + tipRect.height;
		const aboveGap = anchorRect.top - tipBottom;
		const belowGap = tipRect.top - anchorBottom;
		const horizOk = Math.abs(tipRect.left - expected.left) <= 4;
		const vertOk = Math.abs(aboveGap - CPM_TOOLTIP_GAP) <= 4 || Math.abs(belowGap - CPM_TOOLTIP_GAP) <= 4;
		return horizOk && vertOk;
	}

	let cachedHubReactDOM;
	function getHubReactDOM() {
		if (cachedHubReactDOM !== undefined) return cachedHubReactDOM;
		try {
			const mod = typeof require === "function" ? require("react-dom") : null;
			cachedHubReactDOM = mod && typeof mod.createPortal === "function" ? mod : null;
		} catch {
			cachedHubReactDOM = null;
		}
		return cachedHubReactDOM;
	}

	function restoreAnchorTarget(entry) {
		if (!entry || !entry.target) return;
		const target = entry.target;
		if (target.style && typeof target.style.setProperty === "function") {
			if (entry.prevAnchorName) {
				target.style.setProperty("anchor-name", entry.prevAnchorName, entry.prevAnchorPriority || "");
			} else if (typeof target.style.removeProperty === "function") {
				target.style.removeProperty("anchor-name");
			}
		}
	}

	function restoreDescribedBy(entry) {
		if (!entry || !entry.addedDescribedBy || !entry.target || typeof entry.target.getAttribute !== "function") return;
		const target = entry.target;
		const tokens = (target.getAttribute("aria-describedby") || "").split(/\s+/).filter((t) => t && t !== "cpm-tooltip");
		if (tokens.length === 0) {
			if (typeof target.removeAttribute === "function") target.removeAttribute("aria-describedby");
		} else if (typeof target.setAttribute === "function") {
			target.setAttribute("aria-describedby", tokens.join(" "));
		}
	}

	function applyFallbackPlacement(el, target) {
		if (!el || !target || typeof target.getBoundingClientRect !== "function" || typeof el.getBoundingClientRect !== "function") return;
		const anchorRect = target.getBoundingClientRect();
		const tipRect = el.getBoundingClientRect();
		if (!(tipRect.width > 0) || !(tipRect.height > 0)) return;
		const pos = placeTooltip(anchorRect, tipRect.width, tipRect.height, getTooltipViewport());
		if (typeof el.setAttribute === "function") {
			el.setAttribute("data-anchored", "false");
			el.setAttribute("data-placement", pos.placement);
		}
		if (el.style) {
			el.style.left = pos.left + "px";
			el.style.top = pos.top + "px";
			if (typeof el.style.setProperty === "function") {
				el.style.setProperty("--cpm-tip-origin-x", pos.originX);
			}
		}
	}

	function CustomTooltip({ tooltip, isDark }) {
		const popRef = useRef(null);
		const anchorSessionRef = useRef(null);
		const closingAnchorRef = useRef(null);
		const exitGenRef = useRef(0);
		const exitTimerRef = useRef(null);
		const lastTextRef = useRef("");

		const target = tooltip && tooltip.target ? tooltip.target : null;
		const text = tooltip && tooltip.text ? tooltip.text : "";
		const isOpen = Boolean(target && text);
		// Retain last label text across close so the 0.16s exit fade never collapses to an empty box.
		if (isOpen) lastTextRef.current = text;
		const displayText = isOpen ? text : lastTextRef.current;

		// Ensure popover="hint" attribute is wired once on mount.
		useSafeLayoutEffect(() => {
			const el = popRef.current;
			if (!el || typeof el.setAttribute !== "function") return;
			try {
				el.setAttribute("popover", "hint");
			} catch {
				// Ignore in non-DOM test renderers or browsers rejecting hint.
			}
		}, []);

		useSafeLayoutEffect(() => {
			const el = popRef.current;
			const hasTargetDom = Boolean(target && typeof target.getAttribute === "function");

			if (!isOpen || !hasTargetDom) {
				const prev = anchorSessionRef.current;
				anchorSessionRef.current = null;
				if (prev) restoreDescribedBy(prev);
				const exitGen = ++exitGenRef.current;
				if (exitTimerRef.current) {
					clearTimeout(exitTimerRef.current);
					exitTimerRef.current = null;
				}
				if (el && typeof HTMLElement !== "undefined" && typeof el.hidePopover === "function") {
					try {
						if (typeof el.matches === "function" && el.matches(":popover-open")) el.hidePopover();
					} catch {
						// Ignore hide errors if already closed or detached.
					}
				}
				if (prev) {
					if (closingAnchorRef.current && closingAnchorRef.current !== prev) {
						restoreAnchorTarget(closingAnchorRef.current);
					}
					closingAnchorRef.current = prev;
					const finishClose = () => {
						if (exitGenRef.current !== exitGen) return;
						if (closingAnchorRef.current === prev) closingAnchorRef.current = null;
						restoreAnchorTarget(prev);
					};
					const anims = el && typeof el.getAnimations === "function" ? el.getAnimations({ subtree: true }) : [];
					if (anims.length > 0 && typeof Promise !== "undefined") {
						Promise.allSettled(anims.map((a) => a.finished)).then(finishClose);
						exitTimerRef.current = setTimeout(finishClose, 150);
					} else {
						finishClose();
					}
				}
				return;
			}

			exitGenRef.current += 1;
			if (exitTimerRef.current) {
				clearTimeout(exitTimerRef.current);
				exitTimerRef.current = null;
			}

			const existing = anchorSessionRef.current;
			if (existing && existing.target !== target) {
				restoreDescribedBy(existing);
				restoreAnchorTarget(existing);
				anchorSessionRef.current = null;
			}

			const attachTarget = (sessionEntry) => {
				const tokens = (target.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
				const addedDescribedBy = !tokens.includes("cpm-tooltip");
				if (addedDescribedBy) {
					tokens.push("cpm-tooltip");
					target.setAttribute("aria-describedby", tokens.join(" "));
				}
				if (target.style && typeof target.style.setProperty === "function") {
					target.style.setProperty("anchor-name", "--cpm-tip-anchor");
				}
				sessionEntry.addedDescribedBy = sessionEntry.addedDescribedBy || addedDescribedBy;
				anchorSessionRef.current = sessionEntry;
			};

			const pendingClose = closingAnchorRef.current;
			if (pendingClose) {
				if (pendingClose.target === target && !anchorSessionRef.current) {
					// Reclaim original saved anchor state before restoring if re-hovered mid-exit.
					closingAnchorRef.current = null;
					attachTarget(pendingClose);
				} else {
					closingAnchorRef.current = null;
					restoreAnchorTarget(pendingClose);
				}
			}

			if (!anchorSessionRef.current) {
				const prevAnchorName = target.style && typeof target.style.getPropertyValue === "function"
					? target.style.getPropertyValue("anchor-name")
					: "";
				const prevAnchorPriority = target.style && typeof target.style.getPropertyPriority === "function"
					? target.style.getPropertyPriority("anchor-name")
					: "";
				attachTarget({ target, prevAnchorName, prevAnchorPriority, addedDescribedBy: false });
			}

			if (!el) return;

			const supportsAnchorPos = typeof window !== "undefined" && Boolean(
				window.CSS &&
				typeof window.CSS.supports === "function" &&
				window.CSS.supports("position-area", "block-start") &&
				window.CSS.supports("anchor-name", "--cpm-tip-anchor")
			);

			if (supportsAnchorPos) {
				if (typeof el.removeAttribute === "function") {
					el.removeAttribute("data-anchored");
					el.removeAttribute("data-placement");
				}
				if (el.style) {
					el.style.left = "";
					el.style.top = "";
					if (typeof el.style.removeProperty === "function") {
						el.style.removeProperty("--cpm-tip-origin-x");
					}
				}
			} else if (typeof el.setAttribute === "function") {
				el.setAttribute("data-anchored", "false");
			}

			if (typeof el.showPopover === "function") {
				try {
					if (typeof el.matches !== "function" || !el.matches(":popover-open")) {
						el.showPopover();
					}
				} catch {
					// Ignore if browser rejects showPopover in current state.
				}
			}

			if (typeof target.getBoundingClientRect === "function" && typeof el.getBoundingClientRect === "function") {
				if (!supportsAnchorPos || !isAnchoredTipAligned(target.getBoundingClientRect(), el.getBoundingClientRect(), getTooltipViewport())) {
					applyFallbackPlacement(el, target);
				}
			}
		}, [isOpen, target, text]);

		// Keep fallback position synced on window resize or live size/text changes.
		useEffect(() => {
			const el = popRef.current;
			if (!isOpen || !el || !target) return;
			const syncIfFallback = () => {
				if (!el.getAttribute || el.getAttribute("data-anchored") !== "false") return;
				applyFallbackPlacement(el, target);
			};
			let ro = null;
			if (typeof window !== "undefined" && typeof window.ResizeObserver === "function") {
				ro = new window.ResizeObserver(syncIfFallback);
				ro.observe(el);
				if (typeof target.getBoundingClientRect === "function") ro.observe(target);
			}
			if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
				window.addEventListener("resize", syncIfFallback);
			}
			return () => {
				if (ro) ro.disconnect();
				if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
					window.removeEventListener("resize", syncIfFallback);
				}
			};
		}, [isOpen, target, text]);

		// Restore trigger attributes if CustomTooltip itself unmounts mid-display.
		useEffect(() => {
			return () => {
				if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
				const pendingClose = closingAnchorRef.current;
				closingAnchorRef.current = null;
				if (pendingClose) restoreAnchorTarget(pendingClose);
				const current = anchorSessionRef.current;
				anchorSessionRef.current = null;
				if (current) {
					restoreDescribedBy(current);
					restoreAnchorTarget(current);
				}
			};
		}, []);

		const node = h("div", {
			id: "cpm-tooltip",
			ref: popRef,
			role: "tooltip",
			className: "cpm-tooltip" + (isDark ? " cpm-dark" : ""),
			"data-open": isOpen ? "true" : "false",
			"aria-hidden": isOpen ? undefined : "true",
		}, h("div", { className: "cpm-tooltip-surface" }, displayText));

		const needsBodyPortal = typeof HTMLElement === "undefined" || typeof HTMLElement.prototype?.showPopover !== "function";
		const ReactDOM = needsBodyPortal ? getHubReactDOM() : null;
		if (needsBodyPortal && ReactDOM && typeof document !== "undefined" && document.body) {
			return ReactDOM.createPortal(node, document.body);
		}
		return node;
	}

	let currentTabAnim = null;
	let currentTabTarget = null;
	/** Compute the clamped scrollLeft needed to fully expose a tab outside edge fade masks. */
	function computeTabRevealScrollLeft(container, tabEl, baseScroll) {
		if (!container || !tabEl) return null;
		const containerWidth = container.clientWidth;
		const scrollWidth = container.scrollWidth;
		if (!Number.isFinite(containerWidth) || !Number.isFinite(scrollWidth) || containerWidth <= 0) return null;
		const maxScroll = Math.max(0, scrollWidth - containerWidth);
		if (maxScroll <= 0) return 0;

		const rawBase = typeof baseScroll === "number" ? baseScroll : container.scrollLeft;
		const currentScroll = Math.max(0, Math.min(maxScroll, Number.isFinite(rawBase) ? rawBase : 0));

		let tabLeft = tabEl.offsetLeft;
		let tabWidth = tabEl.offsetWidth;
		if (typeof container.getBoundingClientRect === "function" && typeof tabEl.getBoundingClientRect === "function") {
			const cRect = container.getBoundingClientRect();
			const tRect = tabEl.getBoundingClientRect();
			if (cRect && tRect && Number.isFinite(tRect.left) && Number.isFinite(cRect.left) && Number.isFinite(tRect.width) && tRect.width > 0) {
				tabLeft = tRect.left - cRect.left + (Number.isFinite(container.scrollLeft) ? container.scrollLeft : 0);
				tabWidth = tRect.width;
			}
		}
		if (!Number.isFinite(tabLeft) || !Number.isFinite(tabWidth) || tabWidth <= 0) return null;
		const tabRight = tabLeft + tabWidth;

		const LEFT_CLEARANCE = 28;
		const RIGHT_CLEARANCE = 32;
		if (tabWidth >= containerWidth - LEFT_CLEARANCE - RIGHT_CLEARANCE) {
			return Math.max(0, Math.min(maxScroll, tabLeft <= LEFT_CLEARANCE ? 0 : tabLeft - LEFT_CLEARANCE));
		}

		const hasLeftFade = currentScroll > 2;
		const hasRightFade = currentScroll < maxScroll - 2;
		const visibleLeft = currentScroll + (hasLeftFade ? LEFT_CLEARANCE : 0);
		const visibleRight = currentScroll + containerWidth - (hasRightFade ? RIGHT_CLEARANCE : 0);

		let targetScroll = currentScroll;
		if (tabLeft < visibleLeft) {
			targetScroll = tabLeft <= LEFT_CLEARANCE ? 0 : (tabLeft - LEFT_CLEARANCE);
		} else if (tabRight > visibleRight) {
			targetScroll = (scrollWidth - tabRight) <= RIGHT_CLEARANCE ? maxScroll : (tabRight - containerWidth + RIGHT_CLEARANCE);
		}
		return Math.max(0, Math.min(maxScroll, targetScroll));
	}

	function smoothScrollTabsTo(container, targetLeft, duration = 280, onUpdate) {
		if (!container) return;
		const startLeft = container.scrollLeft;
		const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
		const clampTarget = Math.max(0, Math.min(maxLeft, targetLeft));
		const reducedMotion = typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

		// Finish instantly when already at target or when reduced motion is enabled.
		if (Math.abs(startLeft - clampTarget) < 0.5 || reducedMotion || duration <= 0) {
			container.scrollLeft = clampTarget;
			if (currentTabAnim) {
				cancelAnimationFrame(currentTabAnim);
				currentTabAnim = null;
			}
			currentTabTarget = null;
			if (typeof SESSION_STORE === "object" && SESSION_STORE) SESSION_STORE.tabsScrollLeft = clampTarget;
			if (typeof onUpdate === "function") onUpdate();
			return;
		}

		if (currentTabAnim && currentTabTarget !== null && Math.abs(currentTabTarget - clampTarget) < 0.5) {
			return;
		}

		if (currentTabAnim) {
			cancelAnimationFrame(currentTabAnim);
			currentTabAnim = null;
		}

		currentTabTarget = clampTarget;
		const startTime = performance.now();
		const distance = clampTarget - startLeft;
		const easeOut = (t) => 1 - Math.pow(1 - t, 3);

		function step(currentTime) {
			if (!container || (!container.parentElement && typeof document !== "undefined" && !document.body.contains(container))) {
				currentTabAnim = null;
				currentTabTarget = null;
				return;
			}
			const elapsed = currentTime - startTime;
			const progress = Math.min(1, elapsed / duration);
			const ease = easeOut(progress);
			container.scrollLeft = startLeft + distance * ease;
			if (typeof onUpdate === "function") onUpdate();
			if (progress < 1) {
				currentTabAnim = requestAnimationFrame(step);
			} else {
				container.scrollLeft = clampTarget;
				currentTabAnim = null;
				currentTabTarget = null;
				if (typeof SESSION_STORE === "object" && SESSION_STORE) SESSION_STORE.tabsScrollLeft = clampTarget;
				if (typeof onUpdate === "function") onUpdate();
			}
		}
		currentTabAnim = requestAnimationFrame(step);
	}

	let currentScrollTopAnim = null;
	function stopScrollTopAnim() {
		if (currentScrollTopAnim) cancelAnimationFrame(currentScrollTopAnim);
		currentScrollTopAnim = null;
	}
	function smoothScrollToTop(container, duration = 280, onUpdate) {
		if (!container) return;
		if (currentScrollTopAnim) {
			cancelAnimationFrame(currentScrollTopAnim);
			currentScrollTopAnim = null;
		}
		const startTop = container.scrollTop;
		if (startTop <= 0) {
			if (typeof onUpdate === "function") onUpdate();
			return;
		}
		const startTime = performance.now();
		const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

		function step(currentTime) {
			if (!container || !container.parentElement && typeof document !== "undefined" && !document.body.contains(container)) {
				currentScrollTopAnim = null;
				return;
			}
			const elapsed = currentTime - startTime;
			const progress = Math.min(1, elapsed / duration);
			const ease = easeOutCubic(progress);
			container.scrollTop = startTop * (1 - ease);
			if (typeof onUpdate === "function") onUpdate();
			if (progress < 1) {
				currentScrollTopAnim = requestAnimationFrame(step);
			} else {
				container.scrollTop = 0;
				currentScrollTopAnim = null;
				if (typeof onUpdate === "function") onUpdate();
			}
		}
		currentScrollTopAnim = requestAnimationFrame(step);
	}

	function compareSemver(v1, v2) {
		if (!v1 && !v2) return 0;
		if (!v1) return -1;
		if (!v2) return 1;
		const parse = (version) => String(version).trim().match(/^[v^~]?(\d+(?:\.\d+)*)(?:-([0-9a-z-]+(?:\.[0-9a-z-]+)*))?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i);
		const first = parse(v1);
		const second = parse(v2);
		if (!first || !second) return 0;
		const left = first[1].split(".").map(Number);
		const right = second[1].split(".").map(Number);
		for (let i = 0; i < Math.max(left.length, right.length); i++) {
			const difference = (left[i] || 0) - (right[i] || 0);
			if (difference) return Math.sign(difference);
		}
		if (!first[2] || !second[2]) return Number(!first[2]) - Number(!second[2]);
		const leftPre = first[2].split(".");
		const rightPre = second[2].split(".");
		for (let i = 0; i < Math.min(leftPre.length, rightPre.length); i++) {
			const a = leftPre[i];
			const b = rightPre[i];
			if (a === b) continue;
			const numericA = /^\d+$/.test(a);
			const numericB = /^\d+$/.test(b);
			if (numericA && numericB) {
				const difference = Number(a) - Number(b);
				if (difference) return Math.sign(difference);
			} else if (numericA !== numericB) {
				return numericA ? -1 : 1;
			} else {
				return a < b ? -1 : 1;
			}
		}
		return Math.sign(leftPre.length - rightPre.length);
	}

	function getPluginUpdateVersion(installed, listed) {
		if (!installed?.version || !listed || listed.sourceMissing || installed.name !== listed.name || installed.sourceId !== listed.sourceId) return null;
		const version = listed.version || listed.detail?.version;
		return version && compareSemver(version, installed.version) > 0 ? String(version) : null;
	}

	function getAvailablePluginUpdates(sources, plugins, rows, snapshot) {
		const updates = new Map();
		const ids = new Set(sources.filter(source => !source.virtual).map(source => source.id));
		const known = new Map((snapshot?.entries || []).map(row => [JSON.stringify([row.sourceId, row.name]), row]));
		for (const plugin of plugins) {
			if (!ids.has(plugin.sourceId)) continue;
			const key = JSON.stringify([plugin.sourceId, plugin.name]);
			const row = known.get(key) || rows?.[plugin.sourceId]?.find(item => item.name === plugin.name);
			const version = getPluginUpdateVersion(plugin, row);
			if (version) updates.set(plugin.name, { key, version });
		}
		return updates;
	}

	// ────────────────────────────── Persistent Session & Local Storage Store ──────────────────────────────
	const STORAGE_KEY_STATE = "cpm_cached_state_v1";
	const STORAGE_KEY_ROWS = "cpm_cached_rows_v1";
	const STORAGE_KEY_SEEN_UPDATES = "cpm_seen_plugin_updates_v1";

	function loadCachedState() {
		try {
			const raw = localStorage.getItem(STORAGE_KEY_STATE);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed && Array.isArray(parsed.sources) && Array.isArray(parsed.plugins)) {
					return parsed;
				}
			}
		} catch {}
		return { sources: [], plugins: [] };
	}

	function loadCachedRows() {
		try {
			const raw = localStorage.getItem(STORAGE_KEY_ROWS);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed && typeof parsed === "object") {
					for (const [sourceId, plugins] of Object.entries(parsed)) {
						if (sourceId === "skills-local" || !Array.isArray(plugins)) continue;
						parsed[sourceId] = plugins.map((plugin) => {
							if (!plugin || plugin.iconsDeferred || plugin.sourceMissing) return plugin;
							const { icons, ...row } = plugin;
							return { ...row, iconsDeferred: true };
						});
					}
					return parsed;
				}
			}
		} catch {}
		return {};
	}

	function initializeHubSession() {
		if (SESSION_STORE.state) return;
		SESSION_STORE.state = loadCachedState();
		SESSION_STORE.rows = loadCachedRows();
		SESSION_STORE.seenPluginUpdates = loadSeenPluginUpdates();
		SESSION_STORE.activeSourceId ||= SESSION_STORE.state.sources[0]?.id || "";
	}

	function readCompactCatalog(sourceId, signal) {
		return api("/market?sourceId=" + encodeURIComponent(sourceId), {
			signal, headers: { "X-UPH-Catalog-View": "compact" },
		});
	}

	async function prepareInitialMarket(ctx, signal) {
		initializeHubSession();
		const initialState = SESSION_STORE.state;
		const initialId = SESSION_STORE.activeSourceId;
		let state = initialState;
		if (!state.sources.length) state = await api("/state", { signal });
		const visible = state.sources.filter(row => row.id !== "local" || (row.pluginCount ?? SESSION_STORE.rows?.local?.length) > 0);
		const source = visible.find(row => row.id === initialId) || visible[0];
		if (!source || source.id === "skills-local") return;
		const previous = SESSION_STORE.rows[source.id];
		let rows = previous;
		let preview;
		if (!Array.isArray(rows)) {
			const body = await readCompactCatalog(source.id, signal);
			if (!Array.isArray(body?.plugins)) return;
			preview = body.artworkPreview;
			rows = body.plugins;
		}
		if (signal.aborted || SESSION_STORE.state !== initialState || SESSION_STORE.activeSourceId !== initialId
			|| SESSION_STORE.rows[source.id] !== previous) return;
		rememberCatalogArtworkPreview(source.id, preview);
		SESSION_STORE.state = state;
		SESSION_STORE.rows = { ...SESSION_STORE.rows, [source.id]: rows };
		SESSION_STORE.activeSourceId = source.id;
		if (rows !== previous) (SESSION_STORE.checkedCatalogs ||= new Set()).add(source.id);
		scheduleBrowseRowsCache();
		const installed = new Map(state.plugins.map(plugin => [plugin.name, plugin]));
		const resolveIcon = createMarketplaceIconResolver(installed, state.sources);
		const screen = marketScreenRows(rankMarketRows(rows, "", "default", plugin => installed.has(plugin.name)));
		await prepareCatalogScreen(source.id, screen.map(resolveIcon), isDarkMode(ctx), signal);
	}

	let browseRowsCachePending = false;
	function scheduleBrowseRowsCache() {
		if (browseRowsCachePending) return;
		browseRowsCachePending = true;
		const persist = () => {
			browseRowsCachePending = false;
			try { localStorage.setItem(STORAGE_KEY_ROWS, JSON.stringify(SESSION_STORE.rows)); } catch {}
		};
		if (typeof globalThis.requestIdleCallback === "function") globalThis.requestIdleCallback(persist, { timeout: 1200 });
		else setTimeout(persist, 80);
	}

	function loadSeenPluginUpdates() {
		try {
			const entries = JSON.parse(localStorage.getItem(STORAGE_KEY_SEEN_UPDATES));
			return new Map(entries);
		} catch {
			return new Map();
		}
	}

	function normalizePanelInset(value) {
		if (!Number.isFinite(value) || value < 0.01) return 0;
		return Math.round(value * 100) / 100;
	}

	function computePanelHorizontalInsets(rootEl, doc = rootEl?.ownerDocument || globalThis.document) {
		if (!rootEl || typeof rootEl.getBoundingClientRect !== "function") {
			return { left: 0, right: 0 };
		}
		const rect = rootEl.getBoundingClientRect();
		const win = doc?.defaultView;
		const docWidth = doc?.documentElement?.clientWidth;
		const viewportWidth = Number.isFinite(docWidth) && docWidth > 0
			? docWidth
			: (Number.isFinite(win?.innerWidth) && win.innerWidth > 0 ? win.innerWidth : 0);
		if (!rect || !(rect.width > 0) || !(viewportWidth > 0)) {
			return { left: 0, right: 0 };
		}
		const left = normalizePanelInset(rect.left);
		const right = normalizePanelInset(Number.isFinite(rect.right) ? viewportWidth - rect.right : 0);
		// Guard degenerate narrow/transient rects so dialog padding never collapses usable width below 32px
		if (left + right >= viewportWidth - 32) {
			return { left: 0, right: 0 };
		}
		return { left, right };
	}

	function usePanelHorizontalInsets(rootRef) {
		useSafeLayoutEffect(() => {
			const rootEl = rootRef?.current;
			if (!rootEl || typeof rootEl.style?.setProperty !== "function") return undefined;
			const doc = rootEl.ownerDocument || (typeof document !== "undefined" ? document : null);
			const win = doc?.defaultView || (typeof window !== "undefined" ? window : null);
			let lastLeft = "";
			let lastRight = "";
			let rafId = 0;

			const sync = () => {
				const { left, right } = computePanelHorizontalInsets(rootEl, doc);
				const nextLeft = `${left}px`;
				const nextRight = `${right}px`;
				if (nextLeft !== lastLeft) {
					rootEl.style.setProperty("--cpm-dialog-inset-left", nextLeft);
					lastLeft = nextLeft;
				}
				if (nextRight !== lastRight) {
					rootEl.style.setProperty("--cpm-dialog-inset-right", nextRight);
					lastRight = nextRight;
				}
			};

			const scheduleSync = () => {
				if (rafId || typeof win?.requestAnimationFrame !== "function") {
					if (!rafId) sync();
					return;
				}
				rafId = win.requestAnimationFrame(() => {
					rafId = 0;
					sync();
				});
			};

			sync();

			const ResizeObserverCtor = win?.ResizeObserver || globalThis.ResizeObserver;
			let observer = null;
			const p1 = rootEl.parentElement;
			const p2 = p1?.parentElement;
			const p3 = p2?.parentElement;
			const frameRoot = p3 || p2 || p1 || rootEl;

			if (typeof ResizeObserverCtor === "function") {
				observer = new ResizeObserverCtor(() => { sync(); });
				const targets = new Set([
					rootEl,
					p1,
					p1?.previousElementSibling,
					p1?.nextElementSibling,
					p2,
					p2?.previousElementSibling,
					p2?.nextElementSibling,
					p3,
					doc?.documentElement,
				]);
				for (const target of targets) {
					if (target) observer.observe(target);
				}
			}

			if (typeof win?.addEventListener === "function") win.addEventListener("resize", sync);
			if (typeof frameRoot?.addEventListener === "function") frameRoot.addEventListener("transitionend", scheduleSync);

			return () => {
				if (rafId && typeof win?.cancelAnimationFrame === "function") {
					win.cancelAnimationFrame(rafId);
					rafId = 0;
				}
				if (observer) observer.disconnect();
				if (typeof win?.removeEventListener === "function") win.removeEventListener("resize", sync);
				if (typeof frameRoot?.removeEventListener === "function") frameRoot.removeEventListener("transitionend", scheduleSync);
				if (typeof rootEl.style?.removeProperty === "function") {
					rootEl.style.removeProperty("--cpm-dialog-inset-left");
					rootEl.style.removeProperty("--cpm-dialog-inset-right");
				}
			};
		}, [rootRef]);
	}

	const SESSION_STORE = {
		view: { type: "browse" },
		sourceViews: {},
		mcpView: { type: "mcp", expandedServers: new Set() },
		browseSortSnapshots: Object.create(null),
		query: "",
		installedFilterSources: new Set(),
		seenPluginUpdates: null,
		sortBy: "default",
		activeSourceId: "",
		rows: null,
		state: null,
		scrollTops: {},
		tabsScrollLeft: null,
		// Keep the server catalog available for the first render on return.
		mcps: null,
	};

	// ────────────────────────────── Root App ──────────────────────────────
	function MarketApp({ ctx }) {
		initializeHubSession();
		const rootRef = useRef(null);
		usePanelHorizontalInsets(rootRef);
		const getEffectiveTheme = useCallback(() => {
			return isDarkMode(ctx, rootRef.current);
		}, [ctx]);

		const [isDark, setIsDark] = useState(getEffectiveTheme);
		const [view, setViewRaw] = useState(() => SESSION_STORE.view);

		// Persistent browse state across views and sidebar tab switching
		const [query, setQueryRaw] = useState(() => SESSION_STORE.query);
		const [sortBy, setSortByRaw] = useState(() => SESSION_STORE.sortBy);
		const [activeSourceId, setActiveSourceIdRaw] = useState(() => SESSION_STORE.activeSourceId);
		const [rows, setRowsRaw] = useState(() => SESSION_STORE.rows || loadCachedRows());
		const [state, setStateRaw] = useState(() => SESSION_STORE.state || loadCachedState());

		const setView = useCallback((v) => {
			SESSION_STORE.view = v;
			// Global pages and their management dialogs never replace a source's saved view.
			if (!["mcp", "updates"].includes(v.type) && !["mcp", "updates"].includes(v.returnView?.type)) {
				const sourceId = v.sourceId || SESSION_STORE.activeSourceId;
				if (sourceId) SESSION_STORE.sourceViews[sourceId] = v;
			}
			setViewRaw(v);
		}, []);

		const setActiveSourceId = useCallback((newSourceId) => {
			SESSION_STORE.activeSourceId = newSourceId;
			setActiveSourceIdRaw(newSourceId);
			const targetView = SESSION_STORE.sourceViews[newSourceId] || { type: "browse", sourceId: newSourceId };
			setView(targetView);
		}, [setView]);

		const setQuery = useCallback((q) => {
			SESSION_STORE.query = q;
			setQueryRaw(q);
		}, []);

		const setSortBy = useCallback((s) => {
			SESSION_STORE.sortBy = s;
			setSortByRaw(s);
		}, []);

		const setRows = useCallback((r) => {
			setRowsRaw((prev) => {
				const next = typeof r === "function" ? r(prev) : r;
				if (next === prev) return prev;
				SESSION_STORE.rows = next || {};
				scheduleBrowseRowsCache();
				return next;
			});
		}, []);

		const setState = useCallback((s) => {
			setStateRaw((prev) => {
				const next = typeof s === "function" ? s(prev) : s;
				SESSION_STORE.state = next || { sources: [], plugins: [] };
				try {
					localStorage.setItem(STORAGE_KEY_STATE, JSON.stringify(SESSION_STORE.state));
				} catch {}
				return next;
			});
		}, []);

		useEffect(() => {
			const update = () => setIsDark(getEffectiveTheme());
			update();
			const raf = requestAnimationFrame(update);

			if (ctx && typeof ctx.on === "function") {
				const off = ctx.on("theme/change", update);
				return () => {
					cancelAnimationFrame(raf);
					if (typeof off === "function") off();
				};
			}
			return () => cancelAnimationFrame(raf);
		}, [ctx, getEffectiveTheme]);

		useEffect(() => {
			const update = () => setIsDark(getEffectiveTheme());
			const observer = new MutationObserver(update);
			observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
			observer.observe(document.body, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
			if (rootRef.current && rootRef.current.parentElement) {
				observer.observe(rootRef.current.parentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
			}
			return () => observer.disconnect();
		}, [getEffectiveTheme]);

		const [toast, setToast] = useState(null);
		const toastTimerRef = useRef(null);

		const showToast = useCallback((title, body, options = {}) => {
			if (toastTimerRef.current) {
				clearTimeout(toastTimerRef.current);
				toastTimerRef.current = null;
			}
			setToast({
				title,
				body,
				...options,
			});
			const duration = options.duration || 3200;
			toastTimerRef.current = setTimeout(() => {
				setToast(null);
			}, duration);
		}, []);

		const [tipMounted, setTipMounted] = useState(false);
		const [activeTooltip, setActiveTooltip] = useState(null);
		const activeTipTargetRef = useRef(null);
		activeTipTargetRef.current = activeTooltip ? activeTooltip.target : null;
		const tipTimerRef = useRef(null);
		const pendingTipTargetRef = useRef(null);
		const tipPointerTypeRef = useRef("");

		const dismissTooltip = useCallback(() => {
			pendingTipTargetRef.current = null;
			if (tipTimerRef.current) {
				clearTimeout(tipTimerRef.current);
				tipTimerRef.current = null;
			}
			setActiveTooltip(null);
		}, []);

		const scheduleTooltip = useCallback((target, delayMs, source) => {
			if (delayMs > 0 && tipTimerRef.current && pendingTipTargetRef.current === target) {
				return;
			}
			pendingTipTargetRef.current = null;
			if (tipTimerRef.current) {
				clearTimeout(tipTimerRef.current);
				tipTimerRef.current = null;
			}
			const text = target && typeof target.getAttribute === "function" ? target.getAttribute("data-cpm-tip") : "";
			if (!target || !text) {
				setActiveTooltip(null);
				return;
			}
			setTipMounted(true);
			if (delayMs <= 0) {
				setActiveTooltip((prev) => (prev && prev.target === target && prev.text === text && prev.source === source ? prev : { target, text, source }));
				return;
			}
			pendingTipTargetRef.current = target;
			tipTimerRef.current = setTimeout(() => {
				tipTimerRef.current = null;
				pendingTipTargetRef.current = null;
				if (target.isConnected === false) return;
				const latestText = target.getAttribute("data-cpm-tip");
				if (!latestText) {
					setActiveTooltip(null);
					return;
				}
				setActiveTooltip((prev) => (prev && prev.target === target && prev.text === latestText && prev.source === source ? prev : { target, text: latestText, source }));
			}, delayMs);
		}, []);

		const handleRootPointerOverCapture = useCallback((e) => {
			tipPointerTypeRef.current = e.pointerType || "";
		}, []);

		const handleRootPointerDownCapture = useCallback((e) => {
			if (e.pointerType) tipPointerTypeRef.current = e.pointerType;
			if (e.pointerType === "touch") dismissTooltip();
		}, [dismissTooltip]);

		const handleRootScrollCapture = useCallback(() => {
			if (tipTimerRef.current || activeTipTargetRef.current) dismissTooltip();
		}, [dismissTooltip]);

		const handleRootMouseOver = useCallback((e) => {
			if (tipPointerTypeRef.current === "touch") return;
			const target = e.target && e.target.closest && e.target.closest("[data-cpm-tip]");
			if (!target) {
				dismissTooltip();
				return;
			}
			if (activeTipTargetRef.current === target) return;
			scheduleTooltip(target, 45, "pointer");
		}, [dismissTooltip, scheduleTooltip]);

		const handleRootMouseOut = useCallback((e) => {
			const leaving = e.target && e.target.closest && e.target.closest("[data-cpm-tip]");
			const related = e.relatedTarget;
			const entering = related && related.closest && related.closest("[data-cpm-tip]");
			if (entering && (!leaving || entering === leaving)) return;
			dismissTooltip();
		}, [dismissTooltip]);

		const handleRootFocus = useCallback((e) => {
			const target = e.target && e.target.closest && e.target.closest("[data-cpm-tip]");
			if (!target) return;
			let isFocusVisible = true;
			try {
				isFocusVisible = typeof target.matches === "function" ? target.matches(":focus-visible") : true;
			} catch {
				// Fallback to showing on focus when :focus-visible is unsupported.
			}
			if (!isFocusVisible) return;
			scheduleTooltip(target, 0, "focus");
		}, [scheduleTooltip]);

		const handleRootBlur = useCallback((e) => {
			const related = e.relatedTarget;
			if (related && related.closest && related.closest("[data-cpm-tip]")) return;
			dismissTooltip();
		}, [dismissTooltip]);

		useEffect(() => {
			const target = activeTooltip && activeTooltip.target;
			if (!target) return undefined;
			const rootEl = rootRef.current;

			const handleScroll = () => dismissTooltip();
			const handleWindowBlur = () => dismissTooltip();
			const handleKeyDown = (e) => {
				if (e.key === "Escape") dismissTooltip();
			};

			let attrObs = null;
			let treeObs = null;
			if (typeof window !== "undefined" && typeof window.MutationObserver === "function") {
				attrObs = new window.MutationObserver(() => {
					if (target.isConnected === false) {
						dismissTooltip();
						return;
					}
					const nextText = target.getAttribute("data-cpm-tip");
					if (!nextText) {
						dismissTooltip();
						return;
					}
					setActiveTooltip((prev) => (prev && prev.target === target && prev.text !== nextText ? { ...prev, text: nextText } : prev));
				});
				if (typeof target.nodeType === "number") {
					attrObs.observe(target, { attributes: true, attributeFilter: ["data-cpm-tip"] });
				}
				if (rootEl && typeof rootEl.nodeType === "number") {
					treeObs = new window.MutationObserver(() => {
						if (target.isConnected === false) dismissTooltip();
					});
					treeObs.observe(rootEl, { childList: true, subtree: true });
				}
			}

			if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
				window.addEventListener("scroll", handleScroll, { passive: true });
				window.addEventListener("blur", handleWindowBlur);
				window.addEventListener("keydown", handleKeyDown, true);
			}

			return () => {
				if (attrObs) attrObs.disconnect();
				if (treeObs) treeObs.disconnect();
				if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
					window.removeEventListener("scroll", handleScroll);
					window.removeEventListener("blur", handleWindowBlur);
					window.removeEventListener("keydown", handleKeyDown, true);
				}
			};
		}, [activeTooltip && activeTooltip.target, dismissTooltip]);

		useEffect(() => () => {
			if (tipTimerRef.current) clearTimeout(tipTimerRef.current);
		}, []);

		const stateSeqRef = useRef(0);
		const mountedRef = useRef(true);
		useEffect(() => {
			mountedRef.current = true;
			return () => {
				mountedRef.current = false;
			};
		}, []);

		const refreshState = useCallback(async ({ quiet = false, signal } = {}) => {
			const seq = ++stateSeqRef.current;
			try {
				const res = await api("/state", signal ? { signal } : undefined);
				if (mountedRef.current && !signal?.aborted && seq === stateSeqRef.current) {
					setState(prev => newerChecks(prev.updateChecks, res.updateChecks)
						? { ...res, updateChecks: prev.updateChecks } : res);
					if (typeof document !== "undefined") document.dispatchEvent(new Event("uph-at-plugins-changed"));
				}
				return res;
			} catch (e) {
				if (!quiet && mountedRef.current) showToast("加载状态失败", e.message, { restart: false });
				return null;
			}
		}, [showToast]);

		const patchPluginInState = useCallback((updatedPlugin) => {
			if (!updatedPlugin || !updatedPlugin.name) return;
			const pluginName = updatedPlugin.name;
			stateSeqRef.current += 1;
			setState((prev) => ({
				...prev,
				plugins: Array.isArray(prev.plugins)
					? prev.plugins.map((p) => (p.name === pluginName ? updatedPlugin : p))
					: prev.plugins,
			}));
			if (typeof document !== "undefined") document.dispatchEvent(new Event("uph-at-plugins-changed"));
		}, []);

		const hasPendingConnectors = (state.plugins || []).some(plugin =>
			plugin.enabled !== false && plugin.connectors?.some(connector => connector.pending));
		useEffect(() => {
			if (!hasPendingConnectors) return;
			const controller = new AbortController();
			let delay = 250;
			const refreshPending = async () => {
				await refreshState({ quiet: true, signal: controller.signal });
				if (controller.signal.aborted) return;
				delay = Math.min(delay * 2, 3000);
				timer = setTimeout(refreshPending, delay);
			};
			let timer = setTimeout(refreshPending, delay);
			return () => {
				controller.abort();
				clearTimeout(timer);
			};
		}, [hasPendingConnectors, refreshState]);

		useEffect(() => {
			refreshState();
		}, [refreshState]);

		function newerChecks(a, b) {
			return a && b && (a.instance > b.instance || (a.instance === b.instance && a.revision > b.revision));
		}
		const acceptChecks = useCallback(next => {
			if (!mountedRef.current || !Array.isArray(next?.entries)) return;
			setState(prev => newerChecks(prev.updateChecks, next) ? prev : { ...prev, updateChecks: next });
		}, [setState]);
		// Panel navigation only changes the consumer. Git work and retry timers
		// belong to the server and continue after this view has gone away.
		const checkKey = state.updateChecks && JSON.stringify([
			state.sources.map(s => s.id), state.plugins.map(p => [p.sourceId, p.name, p.version]),
		]);
		useEffect(() => {
			if (!checkKey) return;
			let closed = false, seq = 0;
			const read = async (reconnect = false) => {
				const request = ++seq;
				try {
					const next = await api("/updates", { method: "POST", body: JSON.stringify({ reconnect }) });
					if (closed || request !== seq) return;
					acceptChecks(next);
				} catch {
					if (!closed && request === seq) setState(prev => ({ ...prev, updateChecks: { ...prev.updateChecks, unavailable: true } }));
				}
			};
			const visible = () => { if (!document.hidden) void read(); };
			const online = () => { void read(true); };
			void read();
			document.addEventListener("visibilitychange", visible);
			window.addEventListener("online", online);
			window.addEventListener("focus", visible);
			return () => {
				closed = true;
				document.removeEventListener("visibilitychange", visible);
				window.removeEventListener("online", online);
				window.removeEventListener("focus", visible);
			};
		}, [checkKey, acceptChecks, setState]);
		// Monitor the latest accepted snapshot, including manual refreshes.
		useEffect(() => {
			const current = state.updateChecks;
			if (!current || current.unavailable) return;
			const delay = current.checking?.length ? 1200 : current.retryAt ? Math.max(500, current.retryAt - Date.now() + 200) : 0;
			if (!delay) return;
			let closed = false;
			const timer = setTimeout(async () => {
				try {
					const result = await api("/updates");
					if (!closed) acceptChecks(result);
				} catch {
					if (!closed) setState(prev => ({ ...prev, updateChecks: { ...prev.updateChecks, unavailable: true } }));
				}
			}, delay);
			return () => { closed = true; clearTimeout(timer); };
		}, [state.updateChecks, acceptChecks, setState]);
		const refreshedCatalogs = useRef(new Map());
		useEffect(() => {
			for (const [id, stamp] of Object.entries(state.updateChecks?.refreshed || {})) {
				const before = SESSION_STORE.rows?.[id];
				if (!before || refreshedCatalogs.current.get(id) >= stamp) continue;
				refreshedCatalogs.current.set(id, stamp);
				readCompactCatalog(id).then(body => {
					if (mountedRef.current && refreshedCatalogs.current.get(id) === stamp && Array.isArray(body?.plugins)) {
						setRows(prev => prev[id] === before ? { ...prev, [id]: body.plugins } : prev);
					}
				}).catch(() => refreshedCatalogs.current.delete(id));
			}
		}, [state.updateChecks, setRows]);
		const marketRefreshesRef = useRef(new Map());
		const marketReadsRef = useRef(new Map());
		const loadMarketSource = useCallback((sourceId, signal) => {
			// A cancellable navigation owns its request. The active list load
			// must not inherit a different click's cancellation or deadline.
			if (signal) return readCompactCatalog(sourceId, signal);
			const pending = marketReadsRef.current;
			if (pending.has(sourceId)) return pending.get(sourceId);
			const request = readCompactCatalog(sourceId).finally(() => pending.delete(sourceId));
			pending.set(sourceId, request);
			return request;
		}, []);
		const refreshMarketSource = useCallback((sourceId, refreshArtwork = false) => {
			const inFlight = marketRefreshesRef.current;
			const pending = inFlight.get(sourceId);
			if (pending && (!refreshArtwork || pending.refreshArtwork)) return pending.promise;
			const refresh = () => api("/market/refresh", {
				method: "POST",
				headers: { "X-UPH-Catalog-View": "compact", ...(refreshArtwork && { "X-UPH-Refresh-Artwork": "1" }) },
				body: JSON.stringify({ sourceId }),
			});
			const entry = { refreshArtwork, promise: pending ? pending.promise.then(refresh, refresh) : refresh() };
			inFlight.set(sourceId, entry);
			const clear = () => { if (inFlight.get(sourceId) === entry) inFlight.delete(sourceId); };
			entry.promise.then(clear, clear);
			return entry.promise;
		}, []);

		const addedGitSourceIds = useRef(new Set());
		const installedSourceIds = new Set((state.plugins || []).map(plugin => plugin.sourceId));
		const backgroundSourceIds = (state.sources || [])
			.filter(source => !source.virtual && source.id !== "local" && !addedGitSourceIds.current.has(source.id)
				&& (state.updateChecks ? source.id === activeSourceId && !installedSourceIds.has(source.id)
					: source.id === activeSourceId || installedSourceIds.has(source.id)))
			.map(source => source.id);
		const backgroundSourcesKey = JSON.stringify(backgroundSourceIds);
		useEffect(() => {
			if (view.type !== "browse" || !activeSourceId) return;
			const ids = JSON.parse(backgroundSourcesKey);
			if (!ids.length) return;
			const checkedAt = SESSION_STORE.marketRefreshTimes ||= new Map();
			const cooldown = 5 * 60_000;
			let isMounted = true;
			const timer = setTimeout(async () => {
				const ordered = ids.includes(activeSourceId) ? [activeSourceId, ...ids.filter(id => id !== activeSourceId)] : ids;
				for (const id of ordered) {
					if (!isMounted || document.hidden) break;
					if (Date.now() - (checkedAt.get(id) ?? -Infinity) < cooldown) continue;
					try {
						const res = await refreshMarketSource(id);
						if (isMounted && Array.isArray(res?.plugins)) {
							checkedAt.set(id, Date.now());
							setRows(prev => ({ ...prev, [id]: res.plugins }));
						}
					} catch {}
				}
			}, 1500);
			return () => { isMounted = false; clearTimeout(timer); };
		}, [activeSourceId, backgroundSourcesKey, view.type, refreshMarketSource, setRows]);

		const onInstalled = useCallback(() => {
			refreshState();
		}, [refreshState]);

		// Marketplace lists and the tab strip start fresh on panel reopen.
		// The current view and its own scroll positions survive the unmount.
		useEffect(() => {
			SESSION_STORE.panelUnmounting = false;
			return () => {
				SESSION_STORE.panelUnmounting = true;
				if (SESSION_STORE.scrollTops) SESSION_STORE.scrollTops = {};
				SESSION_STORE.tabsScrollLeft = null;
			};
		}, []);

		const openManage = useCallback((record, fromView, tab, connector) => {
			if (!record) return;
			setView({ type: "manage", sourceId: activeSourceId, pluginName: record.name,
				initialTab: tab || null, initialConnector: connector || null,
				returnView: ["mcp", "detail", "updates"].includes(fromView?.type) ? fromView : undefined });
		}, [activeSourceId, setView]);

		return h("div", {
			ref: rootRef,
			className: "cpm-root" + (isDark ? " cpm-dark" : ""),
			onPointerOverCapture: handleRootPointerOverCapture,
			onPointerDownCapture: handleRootPointerDownCapture,
			onScrollCapture: handleRootScrollCapture,
			onMouseOver: handleRootMouseOver,
			onMouseOut: handleRootMouseOut,
			onFocus: handleRootFocus,
			onBlur: handleRootBlur,
		},
			h(BrowseView, {
				ctx,
				view,
				setView,
				state,
				setState,
				refreshState,
				loadMarketSource,
				refreshMarketSource,
				acceptChecks,
				patchPluginInState,
				showToast,
				openManage,
				onInstalled,
				isDark,
				query: view.type === "updates" ? view.query : query,
				setQuery: view.type === "updates" ? query => setView({ ...view, query }) : setQuery,
				sortBy: view.type === "updates" ? view.sortBy : sortBy,
				setSortBy: view.type === "updates" ? sortBy => setView({ ...view, sortBy }) : setSortBy,
				activeSourceId,
				setActiveSourceId,
				rows,
				setRows,
				addedGitSourceIds,
			}),
			toast && h("div", {
				className: "cpm-toast", role: "status", "aria-live": "polite", "aria-atomic": "true",
			},
				h("div", { className: "cpm-toast-content" },
					h("div", { className: "cpm-toast-title" },
						toast.restarting && h("span", { className: "cpm-spin-ring", style: { marginRight: 8 } }),
						toast.title,
					),
					toast.body && h("div", { className: "cpm-toast-body" }, toast.body),
				),
			),
			(tipMounted || activeTooltip) && h(CustomTooltip, { tooltip: activeTooltip, isDark }),
		);
	}

	// ────────────────────────────── Smart Lightweight Markdown Renderer ──────────────────────────────
	// Conjunctions, prepositions, or binary antonyms commonly used with irregular slashes (e.g. "and /or", "either /or", "yes /no", "true /false")
	const NON_COMMAND_WORDS = new Set([
		"or", "and", "nor", "not", "but", "yet", "so",
		"no", "yes", "true", "false",
		"off", "on", "in", "out", "up", "down", "left", "right",
		"write", "read", "output", "input", "after", "before",
		"to", "of", "for", "with", "without", "vs", "v", "a", "an", "the", "is", "are", "be", "it", "if",
	]);

	// Preceding words that signal a binary/comparison pair (e.g. "and /or", "either /or", "yes /no", "input /output")
	const PAIR_PRECEDING_REGEX = /\b(and|either|or|yes|no|true|false|input|output|read|write|on|off|in|out|up|down|before|after|client|server|master|slave|parent|child|key|value|male|female|plus|minus|min|max|black|white|win|loss|start|stop|buy|sell|send|receive|encode|decode|lock|unlock|show|hide|enable|disable)\s*$/i;

	function isValidSlashCommand(token, precedingText) {
		if (!token || !token.startsWith("/")) return false;
		const rawBase = token.slice(1).trim().split(/\s+/)[0] || "";
		const baseLower = rawBase.toLowerCase();
		if (!baseLower) return false;

		// Require at least one letter in command name (allows "/10x-team", "/2fa", "/3d"; rejects pure numbers like "/123", "/2024")
		if (!/[a-zA-Z]/.test(baseLower)) {
			return false;
		}

		// Reject file paths or extensions (e.g. "/index.html", "/app.js")
		if (/\.(js|ts|json|html|css|yaml|yml|md|txt|sh|py|go|rs|c|h|png|jpg|svg|xml|bin|wasm)$/i.test(baseLower)) {
			return false;
		}

		// Reject multi-level directory paths (e.g. "/api/v1")
		if (token.slice(1).includes("/")) {
			return false;
		}

		// Reject binary pair expressions (e.g. "and /or", "either /or", "yes /no", "true /false")
		if (PAIR_PRECEDING_REGEX.test(precedingText)) {
			return false;
		}

		// Reject isolated common words unless placeholder arguments are present (e.g. "/or" is rejected, but "/or <mode>" is allowed)
		const hasArgs = /<[^>]+>|\[[^\]]+\]/.test(token);
		if (!hasArgs && NON_COMMAND_WORDS.has(baseLower)) {
			return false;
		}

		return true;
	}

	function parseInlineMarkdown(text) {
		if (!text) return [];
		const parts = [];
		// Match:
		// 1. links: [text](url) -> group 2, 3
		// 2. code: `...` -> group 4
		// 3. bold: **...** or __...__ -> group 5, 6
		// 4. italic: *...* or _..._ (word boundary safe) -> group 7, 8
		// 5. bare URLs: https://... -> group 9
		// 6. slash commands: e.g. /mind <type>, /pair <a> <b>, /10x-team, /minds -> group 10
		const regex = /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*[^*\s]|[^*\s])\*|(?<=\s|^)_([^_]+)_(?=\s|$|[.,;:!?])|(https?:\/\/[^\s<)]+)|(?<=^|[\s\(\[\"\'\`])(\/[a-zA-Z0-9][a-zA-Z0-9_-]*(?:(?:\s+<[^>\n]+>|\s+\[[^\]\n]+\])*))(?=$|[\s\)\]\"\'\`.,;:!?\u2014\u2013\-]))/g;
		let lastIdx = 0;
		let match;

		while ((match = regex.exec(text)) !== null) {
			if (match.index > lastIdx) {
				parts.push({ type: "text", val: text.slice(lastIdx, match.index) });
			}
			if (match[2] && match[3]) {
				parts.push({ type: "link", text: match[2], url: match[3] });
			} else if (match[4]) {
				parts.push({ type: "code", val: match[4] });
			} else if (match[5] || match[6]) {
				parts.push({ type: "bold", val: match[5] || match[6] });
			} else if (match[7] || match[8]) {
				parts.push({ type: "italic", val: match[7] || match[8] });
			} else if (match[9]) {
				parts.push({ type: "link", text: match[9], url: match[9] });
			} else if (match[10]) {
				const precedingSlice = text.slice(0, match.index);
				if (isValidSlashCommand(match[10], precedingSlice)) {
					parts.push({ type: "cmd", val: match[10] });
				} else {
					parts.push({ type: "text", val: match[10] });
				}
			}
			lastIdx = regex.lastIndex;
		}

		if (lastIdx < text.length) {
			parts.push({ type: "text", val: text.slice(lastIdx) });
		}

		return parts;
	}

	function renderInlineMarkdownNodes(text) {
		if (!text) return null;

		// Smart Key-Colon classification:
		// 1. Callouts: Note:, Warning:, Important:, Tip:, Example:, Usage:, Details:, Returns:, Requires:
		const calloutMatch = text.match(/^(Note|Warning|Caution|Important|Tip|Example|Usage|Details|Returns|Parameters|Requires):\s+(.*)$/i);
		if (calloutMatch) {
			return h(React.Fragment, null,
				h("strong", { className: "cpm-md-callout" }, `${calloutMatch[1]}:`),
				" ",
				renderInlineMarkdownNodes(calloutMatch[2]),
			);
		}

		// 2. Code Key-Colon (e.g. "submit_pending: Submit an existing..." or "`body`: The request body")
		const keyColonMatch = text.match(/^(`?)([a-zA-Z0-9_\-\.\/]+)(`?):\s+(.*)$/);
		if (keyColonMatch) {
			const keyName = keyColonMatch[2];
			const restPart = keyColonMatch[4];
			return h(React.Fragment, null,
				h("strong", { className: "cpm-md-key" }, `${keyName}:`),
				" ",
				renderInlineMarkdownNodes(restPart),
			);
		}

		const tokens = parseInlineMarkdown(text);
		return tokens.map((tok, i) => {
			if (tok.type === "code") {
				return h("code", { key: i, className: "cpm-md-code" }, tok.val);
			} else if (tok.type === "bold") {
				return h("strong", { key: i, className: "cpm-md-bold" }, tok.val);
			} else if (tok.type === "italic") {
				return h("em", { key: i, className: "cpm-md-italic" }, tok.val);
			} else if (tok.type === "cmd") {
				const cmdText = tok.val;
				const argParts = cmdText.split(/(\s+<[^>]+>|\s+\[[^\]]+\])/g).filter(Boolean);
				return h("span", { key: i, className: "cpm-md-cmd" },
					argParts.map((part, pIdx) => {
						if (/^(\s*<[^>]+>|\s*\[[^\]]+\])$/.test(part)) {
							return h("span", { key: pIdx, className: "cpm-md-cmd-arg" }, part);
						}
						return part;
					}),
				);
			} else if (tok.type === "link") {
				return h("a", {
					key: i,
					href: tok.url,
					className: "cpm-md-link",
					target: "_blank",
					rel: "noreferrer",
					onClick: (e) => e.stopPropagation(),
				}, tok.text);
			}
			return tok.val;
		});
	}

	function parseSmartBlocks(raw) {
		if (!raw) return [];
		const lines = raw.split(/\r?\n/);
		const blocks = [];
		let currentList = null;
		let currentParagraph = [];
		let currentCodeBlock = null;

		function flushParagraph() {
			if (currentParagraph.length > 0) {
				blocks.push({ type: "p", text: currentParagraph.join(" ") });
				currentParagraph = [];
			}
		}

		function flushList() {
			if (currentList) {
				blocks.push(currentList);
				currentList = null;
			}
		}

		const hrRegex = /^\s*([-*_]\s*){3,}$/;
		const bulletRegex = /^\s*([-*+•]|\d+[.)])\s+(.+)$/;
		const headingRegex = /^\s*(#{1,4})\s+(.+)$/;
		const quoteRegex = /^\s*>\s*(.+)$/;

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const trimmed = line.trim();

			// 1. Fenced Code Block Handling (```lang ... ```)
			if (trimmed.startsWith("```")) {
				if (currentCodeBlock) {
					blocks.push(currentCodeBlock);
					currentCodeBlock = null;
				} else {
					flushParagraph();
					flushList();
					const lang = trimmed.slice(3).trim();
					currentCodeBlock = { type: "code", lang, code: "" };
				}
				continue;
			}
			if (currentCodeBlock) {
				currentCodeBlock.code += (currentCodeBlock.code ? "\n" : "") + line;
				continue;
			}

			// 2. Empty line
			if (!trimmed) {
				flushParagraph();
				flushList();
				continue;
			}

			// 3. Horizontal Rule
			if (hrRegex.test(trimmed)) {
				flushParagraph();
				flushList();
				blocks.push({ type: "hr" });
				continue;
			}

			// 4. Heading
			const headingMatch = line.match(headingRegex);
			if (headingMatch) {
				flushParagraph();
				flushList();
				blocks.push({
					type: "heading",
					level: headingMatch[1].length,
					text: headingMatch[2],
				});
				continue;
			}

			// 5. Blockquote
			const quoteMatch = line.match(quoteRegex);
			if (quoteMatch) {
				flushParagraph();
				flushList();
				blocks.push({
					type: "quote",
					text: quoteMatch[1],
				});
				continue;
			}

			// 6. Bullet / Ordered List Item
			const bulletMatch = line.match(bulletRegex);
			if (bulletMatch) {
				flushParagraph();
				const marker = bulletMatch[1];
				const itemText = bulletMatch[2];
				const isOrdered = /^\d+[.)]/.test(marker);

				if (!currentList || currentList.ordered !== isOrdered) {
					flushList();
					currentList = {
						type: "list",
						ordered: isOrdered,
						items: [],
					};
				}
				currentList.items.push(itemText);
				continue;
			}

			// 7. Indented List Continuation (2+ spaces under an active list)
			if (currentList && currentList.items.length > 0 && /^\s{2,}/.test(line)) {
				currentList.items[currentList.items.length - 1] += " " + trimmed;
				continue;
			}

			// 8. Normal paragraph text
			flushList();
			currentParagraph.push(trimmed);
		}

		if (currentCodeBlock) {
			blocks.push(currentCodeBlock);
		}
		flushParagraph();
		flushList();
		return blocks;
	}

		function SmartMarkdown({ text, className }) {
		if (!text) return null;
		const blocks = parseSmartBlocks(text);

		if (blocks.length === 0) return null;

		return h("div", { className: "cpm-smart-md" + (className ? ` ${className}` : "") },
			blocks.map((b, idx) => {
				if (b.type === "code") {
					return h("pre", { key: idx, className: "cpm-md-pre" },
						h("code", { className: b.lang ? `language-${b.lang}` : "" }, b.code),
					);
				}
				if (b.type === "quote") {
					return h("blockquote", { key: idx, className: "cpm-md-quote" }, renderInlineMarkdownNodes(b.text));
				}
				if (b.type === "hr") {
					return h("hr", { key: idx, className: "cpm-md-hr" });
				}
				if (b.type === "heading") {
						return h("div", { key: idx, className: `cpm-md-heading cpm-md-h${b.level}` }, renderInlineMarkdownNodes(b.text));
				}
				if (b.type === "list") {
					const Tag = b.ordered ? "ol" : "ul";
					return h(Tag, { key: idx, className: "cpm-md-list" + (b.ordered ? " is-ordered" : "") },
						b.items.map((item, itemIdx) => {
							return h("li", { key: itemIdx, className: "cpm-md-list-item" }, renderInlineMarkdownNodes(item));
						}),
					);
				}
				return h("p", { key: idx, className: "cpm-md-p" }, renderInlineMarkdownNodes(b.text));
			}),
		);
	}

	// Geometry is shared by plugin previews and MCP tool descriptions.
	function hoverRectContains(rect, point, padding = 0) {
		return point.x >= rect.left - padding && point.x <= rect.right + padding && point.y >= rect.top - padding && point.y <= rect.bottom + padding;
	}
	function hoverInCorridor(origin, point, rect) {
		let a, b;
		if (origin.x < rect.left) { a = { x: rect.left, y: rect.top - 6 }; b = { x: rect.left, y: rect.bottom + 6 }; }
		else if (origin.x > rect.right) { a = { x: rect.right, y: rect.top - 6 }; b = { x: rect.right, y: rect.bottom + 6 }; }
		else if (origin.y < rect.top) { a = { x: rect.left - 6, y: rect.top }; b = { x: rect.right + 6, y: rect.top }; }
		else { a = { x: rect.left - 6, y: rect.bottom }; b = { x: rect.right + 6, y: rect.bottom }; }
		const cross = (p, q, r) => (p.x - r.x) * (q.y - r.y) - (q.x - r.x) * (p.y - r.y);
		const values = [cross(point, origin, a), cross(point, a, b), cross(point, b, origin)];
		return !(values.some((v) => v < -1) && values.some((v) => v > 1));
	}
	function placeHoverCard(rect, width, height, viewport, nextToolRect) {
		const gap = 10, margin = 12;
		width = Math.min(width, viewport.width - margin * 2);
		height = Math.min(height, viewport.height - margin * 2);
		const clamp = (value, max) => Math.max(margin, Math.min(value, max));
		const neighbor = nextToolRect && nextToolRect.left >= rect.right &&
			nextToolRect.top < rect.bottom && nextToolRect.bottom > rect.top ? nextToolRect : null;
		return {
			left: clamp(neighbor?.left ?? rect.right + gap, viewport.width - width - margin),
			top: clamp(neighbor?.top ?? rect.top, viewport.height - height - margin),
		};
	}
	// Plugin cards sit in a two-column grid, so their preview hangs off the side
	// of the card, level with it. Right of the card first, the left edge when
	// that overflows, and — when the panel is too narrow for either side — a
	// right-aligned flyout. It must never drop under the card: that hides the
	// next row and detaches the preview from the row the pointer is on.
	function placePluginPreview(rect, width, height, viewport) {
		const margin = 12, gap = 10;
		width = Math.min(width, viewport.width - margin * 2);
		height = Math.min(height, viewport.height - margin * 2);
		const top = Math.max(margin, Math.min(rect.top, viewport.height - height - margin));
		if (rect.right + gap + width + margin <= viewport.width) return { left: rect.right + gap, top };
		const sideLeft = rect.left - gap - width;
		if (sideLeft >= margin) return { left: sideLeft, top };
		return { left: Math.max(margin, viewport.width - width - margin), top };
	}
	// One session owns both pending requests and the currently readable preview.
	function createHoverSession({ onChange, initialDelay = 200, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
		let current = null, pending = null, popup = null, phase = 'idle', point = null, origin = null;
			const triggers = new WeakMap();
		let openTimer, travelTimer, readTimer, dwellPoint, warmUntil = 0, scrollUntil = 0, pointerDownAt = -Infinity;
		const inside = (element, p) => !!element?.isConnected && !!p && hoverRectContains(element.getBoundingClientRect(), p);
		const cancelPending = () => { clearTimer(openTimer); openTimer = null; pending = null; };
		const cancelReading = () => { clearTimer(readTimer); readTimer = null; dwellPoint = null; };
		const setPhase = (value) => {
			phase = value;
			if (popup) {
				popup.style.pointerEvents = value === 'reading' ? 'auto' : 'none';
				popup.dataset.reading = String(value === 'reading');
				popup.dataset.pointerInside = String(value === 'preview' || value === 'reading');
			}
		};
		const dismiss = (notify = true) => {
			const hadCurrent = !!current;
			if (hadCurrent) warmUntil = now() + 500;
			cancelPending(); cancelReading(); clearTimer(travelTimer); setPhase('idle'); current = null; popup = null;
			if (notify && hadCurrent) onChange(null);
		};
		const openPending = () => {
			clearTimer(openTimer); openTimer = null;
			if (!pending) return;
			if (!pending.anchor?.isConnected || (!pending.keyboard && !inside(pending.anchor, point))) { cancelPending(); return; }
			if (now() < scrollUntil) { openTimer = setTimer(openPending, scrollUntil - now()); return; }
			// Passing over a control underneath a preview is part of entering that preview.
			// Keep the request pending until the pointer moves elsewhere or enters reading mode.
			if (!pending.keyboard && inside(popup, point)) return;
			const next = pending; cancelPending(); cancelReading(); clearTimer(travelTimer);
			setPhase('trigger'); popup = null; current = next; origin = point; warmUntil = now() + 500;
			onChange({ ...next.payload, anchor: next.anchor, rect: next.anchor.getBoundingClientRect() });
		};
		const enter = (payload, anchor, pointer, keyboard = false) => {
			if (keyboard && now() - pointerDownAt < 50) return;
			if (!anchor?.isConnected) return;
				triggers.set(anchor, payload);
				if (!keyboard && phase === 'reading' && (pointer?.buttons & 1)) return;
			if (pointer) point = pointer;
			if (current?.anchor === anchor) { cancelPending(); return; }
				if (pending?.anchor === anchor && pending.keyboard === keyboard) return;
			cancelPending(); pending = { payload, anchor, keyboard };
			let delay = current || now() < warmUntil ? 0 : initialDelay;
				// The corridor only protects travel INTO a preview. After reading it,
				// entering an exposed trigger is an immediate handoff to that trigger.
				if (current && popup && phase !== 'reading' && !keyboard && point && !inside(popup, point)) {
				const r = current.anchor.getBoundingClientRect(), next = anchor.getBoundingClientRect();
				const sameRow = next.top < r.bottom && next.bottom > r.top;
				if (sameRow && origin && hoverInCorridor(origin, point, popup.getBoundingClientRect())) delay = 60;
			}
			if (delay) openTimer = setTimer(openPending, delay); else openPending();
		};
		const leave = (anchor) => { if (!anchor || pending?.anchor === anchor) cancelPending(); };
		const move = (event) => {
			if (event.pointerType === 'touch') return;
			point = { x: event.clientX, y: event.clientY };
				// Changing popup hit-testing can leave a trigger already hovered without
				// another mouseenter. Reconcile the real event target on pointer movement.
				if (event.type === 'pointermove' && !popup?.contains(event.target)) {
					for (let target = event.target; target; target = target.parentElement) {
						if (triggers.has(target)) {
							enter(triggers.get(target), target, { ...point, buttons: event.buttons });
							break;
						}
					}
				}
			if (pending && !pending.keyboard && !inside(pending.anchor, point)) cancelPending();
			if (pending && !openTimer && !inside(popup, point)) openPending();
			if (!current) return;
			if (!current.anchor.isConnected) { dismiss(); return; }
			if (phase === 'reading' && (event.buttons === 1 || event.type === 'pointerup')) return;
			if (inside(current.anchor, point) && (phase !== 'reading' || !inside(popup, point))) {
				origin = point; cancelReading(); clearTimer(travelTimer); setPhase('trigger'); return;
			}
			if (inside(popup, point)) {
				clearTimer(travelTimer);
				if (phase !== 'reading' && (!dwellPoint || Math.hypot(point.x - dwellPoint.x, point.y - dwellPoint.y) > 8)) {
					cancelReading(); dwellPoint = point; setPhase('preview');
					readTimer = setTimer(() => { if (inside(popup, point)) { cancelPending(); setPhase('reading'); } }, 140);
				}
				return;
			}
			cancelReading();
			if (phase !== 'reading' && popup && origin && hoverInCorridor(origin, point, popup.getBoundingClientRect())) {
				setPhase('travel'); clearTimer(travelTimer); travelTimer = setTimer(() => dismiss(), 900);
			} else dismiss();
		};
		const suspend = () => { scrollUntil = now() + 220; dismiss(); };
		const attach = (element, anchor) => {
			if (current?.anchor !== anchor) return () => {};
			popup = element; setPhase('trigger');
			return () => { if (popup === element) popup = null; };
		};
		const bind = (doc, win) => {
			const outside = (event) => !popup?.contains(event.target);
			const scroll = (event) => { if (outside(event)) suspend(); };
			const down = (event) => { pointerDownAt = now(); if (outside(event)) dismiss(); };
			const focus = (event) => {
				if (popup?.contains(event.target)) { cancelPending(); cancelReading(); clearTimer(travelTimer); setPhase('reading'); }
				else if (!current?.anchor.contains(event.target) && !pending?.anchor.contains(event.target)) dismiss();
			};
			const key = (event) => { if (event.key === 'Escape') dismiss(); };
			const out = (event) => { if (!event.relatedTarget) dismiss(); };
			const close = () => dismiss();
			const listeners = [['pointermove', move], ['pointerup', move], ['pointerdown', down], ['pointerout', out], ['focusin', focus], ['keydown', key], ['wheel', scroll], ['scroll', scroll]];
			listeners.forEach(([type, listener]) => doc.addEventListener(type, listener, { capture: true, passive: type === 'wheel' }));
			win.addEventListener('resize', close); win.addEventListener('blur', close);
			return () => { listeners.forEach(([type, listener]) => doc.removeEventListener(type, listener, true)); win.removeEventListener('resize', close); win.removeEventListener('blur', close); dismiss(false); };
		};
		return { enter, leave, move, dismiss, suspend, attach, bind, cancelPending };
	}
	function useHoverPreview(initialDelay = 200) {
		const [preview, setPreview] = useState(null);
		const ref = useRef(null);
		if (!ref.current) ref.current = createHoverSession({ onChange: setPreview, initialDelay });
		const session = ref.current;
		const close = useCallback(() => session.dismiss(), [session]);
		useEffect(() => session.bind(document, window), [session]);
		return [preview, close, session];
	}
	function SmartHoverPopover({ anchor, rect, width, className, session, placement = 'tool', children }) {
		const popRef = useRef(null);
		const [position, setPosition] = useState(null);
		useSafeLayoutEffect(() => {
			const popup = popRef.current;
			if (!popup) return;
			const measure = () => {
				const connected = anchor?.isConnected;
				const trigger = connected ? anchor.getBoundingClientRect() : rect;
				const measured = popup.getBoundingClientRect(), viewport = { width: window.innerWidth, height: window.innerHeight };
				if (placement === 'plugin') {
					setPosition(placePluginPreview(trigger, measured.width, measured.height, viewport));
				} else {
					const nextToolRect = connected ? anchor.nextElementSibling?.getBoundingClientRect() : null;
					setPosition(placeHoverCard(trigger, measured.width, measured.height, viewport, nextToolRect));
				}
			};
			measure();
			const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
			observer?.observe(popup);
			const detach = session.attach(popup, anchor);
			return () => { observer?.disconnect(); detach(); };
		}, [anchor, rect, placement, session]);
		return h('div', { ref: popRef, className: className + ' cpm-smart-hover', role: 'region', 'aria-label': '详情预览', tabIndex: 0, style: { width, maxHeight: 'calc(100vh - 24px)', left: position?.left || 12, top: position?.top || 12, visibility: position ? 'visible' : 'hidden', pointerEvents: 'none' }, onWheel: (e) => e.stopPropagation(), onScroll: (e) => e.stopPropagation(), onClick: (e) => e.stopPropagation() }, children);
	}

	// ────────────────────────────── Floating Plugin Preview Popover ──────────────────────────────
	function PluginPreviewPopover({ preview, iconPlugin, artwork, displayedIcons, catalog, isDark, session }) {
		if (!preview || !preview.plugin || !preview.rect) return null;
		const p = preview.plugin;

		const author = p.author ? (typeof p.author === "string" ? p.author : p.author.name) : null;
		const desc = p.description || "暂无详细功能描述";

		return h(SmartHoverPopover, {
			key: p.id || p.name,
			anchor: preview.anchor, rect: preview.rect, width: 380, session, placement: 'plugin',
			className: "cpm-preview-popover",
		},
			h("div", { className: "cpm-preview-header" },
				h(PluginIcon, { plugin: iconPlugin || p, artwork, displayedIcons, catalog, isDark, preferPreview: true }),
				h("div", { className: "cpm-preview-header-info" },
					h("div", { className: "cpm-preview-title" }, p.displayName || p.name),
					h("div", { className: "cpm-preview-sub" },
						author && h("span", null, `by ${author}`),
						p.version && h("span", { className: "cpm-preview-tag" }, `v${p.version}`),
						p.category && h("span", { className: "cpm-preview-tag" }, p.category),
					),
				),
			),
			h("div", { className: "cpm-preview-desc" }, h(SmartMarkdown, { text: desc })),
		);
	}

	// ────────────────────────────── Clearable Input Helper ──────────────────────────────
	// Renders a refined × button inside the input's right edge; shown only while
	// there is content. onMouseDown preventDefault keeps focus in the input after clicking.
	function ClearBtn({ value, onClear }) {
		if (!value) return null;
		return h("button", {
			type: "button",
			className: "cpm-clear-btn",
			"aria-label": "清空",
			onMouseDown: (e) => e.preventDefault(),
			onClick: onClear,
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
		);
	}

	// DSH connector adapter
// Keep host data out of SESSION_STORE, userMcps, and the Hub's probe/credential paths.
const dshPackages = {
    '@deepseek-ai/dsh-feishu': '飞书', '@deepseek-ai/dsh-wecom': '企业微信',
    '@deepseek-ai/dsh-dingtalk': '钉钉', '@deepseek-ai/dsh-tencent-meeting': '腾讯会议',
    '@deepseek-ai/dsh-notion': 'Notion', '@deepseek-ai/dsh-tencent-docs': '腾讯文档',
    '@deepseek-ai/dsh-linear': 'Linear',
};
function dshAuthKind(raw) {
    if (raw.oauth != null)
        return 'oauth';
    const headers = Object.entries(raw.headers || {});
    if (headers.some(([k, v]) => k.toLowerCase() === 'authorization' && typeof v === 'string' && /^Bearer\s/i.test(v)))
        return 'token';
    if (headers.length)
        return 'headers';
    // Only propagate the classification from a pre-sanitized fallback or stream.
    return raw.authKind === 'oauth' || raw.authKind === 'token' || raw.authKind === 'headers' ? raw.authKind : 'none';
}
// Strip secrets immediately. A URL can contain a token in any of its path,
// query, credentials or fragment. No raw configuration enters the list.
function dshServerSummary({ id, name, state, raw, writable, legacy, inherited }) {
    let safe;
    if (raw?.transport === 'stdio' && typeof raw.command === 'string') {
        // DSH stores arguments separately. Spaces belong to the executable name.
        // Match the host's win32.basename for drive-relative paths and trailing separators.
        const path = raw.command.trim().replace(/^[a-z]:/i, '').replace(/[\\/]+$/, '');
        safe = { transport: 'stdio', command: path.split(/[\\/]/).pop() };
    }
    else if (raw?.transport === 'streamable-http' && typeof raw.url === 'string') {
        try {
            const url = new URL(raw.url);
            if (/^https?:$/.test(url.protocol))
                safe = { transport: 'streamable-http', url: url.origin, authKind: dshAuthKind(raw) };
        }
        catch { /* malformed rows stay visible */ }
    }
    return { id, name, state, raw: safe, writable: writable === true, legacy: legacy === true, inherited: inherited === true };
}
function dshCustomAuth(server, current, account) {
    if (server.state !== 'on')
        return {};
    const live = current?.status;
    const waiting = live?.state === 'waiting-authorization';
    const oauth = server.raw?.authKind === 'oauth';
    // Only an active OAuth row has a connector.account. An account is not
    // evidence that its row still uses OAuth after the configuration changed.
    if (!oauth && !(waiting && !server.raw))
        return {};
    const phase = account?.display.phase;
    if (phase === 'connecting' || (!phase && ['starting', 'waiting-browser', 'exchanging', 'committing'].includes(current?.authorization?.phase ?? ''))) {
        return { authState: 'connecting' };
    }
    if (phase === 'checking' || phase === 'unavailable')
        return { authState: phase };
    if (waiting || phase === 'disconnected') {
        const reason = waiting && ['expired', 'binding', 'rejected', 'scope', 'missing'].includes(live.reason ?? '') ? live.reason : undefined;
        return { authState: 'disconnected', authReason: reason || (account?.display.failure ? 'failed' : undefined) };
    }
    return phase === 'connected' ? { authState: 'connected' } : {};
}
function dshRows(snapshot) {
    const rows = [];
    const owned = new Set();
    for (const bundle of snapshot.bundles) {
        if (!bundle.installed || !Object.hasOwn(dshPackages, bundle.name))
            continue;
        for (const row of bundle.rows || [])
            if (row.entryId)
                owned.add(row.entryId);
        const enabled = bundle.enabled;
        const account = snapshot.accounts.find(a => a.packageName === bundle.name);
        const icon = bundle.meta?.icon;
        rows.push({
            source: 'dsh-official', key: 'dsh-official:' + bundle.name, packageName: bundle.name,
            icon: typeof icon === 'string' && /^data:image\/[\w.+-]+;base64,/i.test(icon) ? icon : undefined,
            name: dshPackages[bundle.name], enabled, canToggle: !bundle.readOnlyReason,
            connectionState: !enabled ? 'disabled' : bundle.error ? 'failed' : 'enabled',
            authState: enabled ? account?.display.phase : undefined,
        });
    }
    const states = new Map(snapshot.statuses.filter(s => s.configured).map(s => [s.name, s]));
    const accounts = new Map(snapshot.accounts.filter(a => a.key && !a.packageName).map(a => [a.key, a]));
    for (const server of snapshot.servers) {
        if (owned.has(server.id))
            continue;
        const safe = dshServerSummary(server);
        const { id, name, state, raw, writable, legacy } = safe;
        const current = state === 'on' ? states.get(name) : undefined;
        const live = current?.status;
        rows.push({
            source: 'dsh-custom', key: 'dsh-custom:' + id, name, entryId: id, revision: snapshot.revision,
            enabled: state !== 'off', canToggle: !!raw && !!snapshot.revision, fallbackWritable: writable,
            connectionState: state === 'off' ? 'disabled' : state === 'failed' ? 'failed' : live?.state ?? 'enabled',
            legacy, authKind: raw?.authKind,
            ...dshCustomAuth(safe, current, legacy ? undefined : accounts.get('mcp:' + name)),
            readOnly: !raw ? 'unknown' : safe.inherited ? 'inherited' : undefined,
            transport: raw && (raw.transport === 'stdio' ? 'stdio' : 'http'),
            displayTarget: raw?.url ?? raw?.command,
            toolCount: live?.state === 'connected' ? live.toolCount : undefined,
        });
    }
    return rows;
}
function groupMcpRows(native, hub, plugins, query, order = []) {
    const term = query.trim().toLowerCase();
    const matches = (...values) => !term || values.some(x => x?.toLowerCase().includes(term));
    const custom = native.filter(r => r.source === 'dsh-custom');
    const seen = new Set(), collisions = new Set();
    for (const row of [...hub, ...custom]) {
        const key = row.name.toLowerCase();
        if (seen.has(key))
            collisions.add(key);
        seen.add(key);
    }
    const badge = (name, source) => collisions.has(name.toLowerCase()) ? source : '';
    // Neither old profile format records a creation date. Seed the common
    // order from the saved Hub list, then append newly observed identities.
    const rank = new Map(order.map((key, i) => [key, i]));
    const servers = [
        ...hub.map(row => ({ native: false, key: 'hub:' + row.name, row, badge: badge(row.name, 'Hub') })),
        ...custom.map(row => ({ native: true, key: row.key, row, badge: badge(row.name, 'DSH') })),
    ].sort((a, b) => (rank.get(a.key) ?? order.length) - (rank.get(b.key) ?? order.length));
    return {
        order: servers.map(s => s.key),
        official: native.filter(r => r.source === 'dsh-official' && matches(r.name, r.packageName)),
        servers: servers.filter(s => matches(s.row.name, s.row.transport, s.native ? s.row.displayTarget : undefined)),
        plugins: plugins.filter(row => matches(row.name, row.owner)),
    };
}
// DSH 0.3 uses connectors/refused both for non-writes and for saved
// switches that need a restart. Match only the host's fixed diagnostics.
// Never forward arbitrary native errors, which may contain credentials.
function dshSwitchError(kind) {
    const message = kind === 'changed' ? '配置已变更，请刷新后重试'
        : kind === 'overridden' ? '此开关由 DSH 上层配置控制，请检查全局配置或命令行参数'
            : kind === 'unavailable' ? 'DSH 缺少管理此服务所需的能力，请检查连接器设置'
                : kind === 'unconfirmed' ? '暂时无法确认开关结果，请以 DSH 刷新后的状态为准'
                    : kind === 'cancelled' ? 'DSH 已取消本次操作'
                        : 'DSH 未能切换此服务，请检查连接器设置';
    return Object.assign(new Error(message), { dshSwitch: kind });
}
// Optional remotes arrive and leave independently during reload. The stream
// consumer acknowledges only after the new snapshot has replaced the old one.
function connectDsh(ctx, publish, fallback, writeFallback) {
    const state = { bundles: [], servers: [], statuses: [], accounts: [], revision: '' };
    const disposers = [];
    let manager;
    let mcp;
    const probes = new Map();
    // Some overlays are only observable after the native host refuses a switch.
    // Keep that exact state read-only until the owner changes or reconnects.
    const overridden = new Map();
    let navigation;
    let edit;
    // The remote already supplies the edit snapshot. Keep it private to the
    // live subscription. Never put it in row summaries, storage or tool caches.
    let editableServers = [];
    const discovered = new Map();
    let serverStream;
    let stopped = false, generation = 0, readId = 0;
    let serversSettled = false, bundlesSettled = false, awaitingNative = false;
    let pendingRead;
    let current = [];
    let localFallback = { available: false, servers: [], revision: '' };
    function notify() {
        if (stopped)
            return;
        const fallbackView = { ...state, servers: localFallback.servers, revision: localFallback.revision };
        const useNative = !!edit;
        const base = dshRows(useNative ? state : fallbackView);
        const nativeKeys = new Set(useNative ? base.map(row => row.key) : []);
        const retained = useNative ? dshRows({ ...fallbackView, bundles: [], servers: localFallback.servers.filter(row => row.legacy) })
            .filter(row => !nativeKeys.has(row.key)) : [];
        current = [...base, ...retained];
        for (const [key, info] of discovered) {
            if (!current.some(r => r.key === key && r.enabled && r.toolCount === info.tools.length))
                discovered.delete(key);
        }
        for (const key of overridden.keys())
            if (!current.some(row => row.key === key))
                overridden.delete(key);
        for (const row of current) {
            if (row.enabled) {
                const group = state.bundles.find(b => b.name === row.packageName);
                const info = localFallback.catalog?.find(t => group ? group.rows?.some(r => r.entryId === t.id)
                    : t.id === row.entryId && t.name === row.name);
                const cached = discovered.get(row.key);
                if (info?.tools.length && (row.toolCount == null || info.tools.length === row.toolCount))
                    row.toolInfo = info;
                else if (cached)
                    row.toolInfo = { ...cached, disabledTools: info?.disabledTools ?? [], canToggleTools: info?.canToggleTools };
            }
            if (row.packageName) {
                row.canToggle &&= !!manager?.setBundleEnabled;
                row.canOpenSettings = !!navigation?.openBundle;
            }
            else if (nativeKeys.has(row.key)) {
                const source = editableServers.find(s => s.id === row.entryId);
                row.canOpenSettings = !!(edit && !row.legacy && row.entryId && navigation?.openList);
                row.canEdit = !!(source?.raw && row.revision && edit?.saveServer);
                row.canRemove = !!(row.canEdit && !source?.inherited && edit?.removeServer);
                row.canToggle &&= !!edit?.setServerEnabled;
                row.fallbackWritable = false;
            }
            else {
                row.canToggle &&= !!(row.fallbackWritable && writeFallback);
            }
            row.readOnly = row.canToggle ? undefined : row.readOnly ?? 'unavailable';
            const locked = overridden.get(row.key);
            if (locked && locked.revision === row.revision && locked.enabled === row.enabled && locked.fallbackWritable === row.fallbackWritable) {
                row.canToggle = false;
                row.readOnly = 'overridden';
            }
            else if (locked)
                overridden.delete(row.key);
        }
        publish(current, !!edit || localFallback.available, !serversSettled || (!!manager && !bundlesSettled) || awaitingNative);
    }
    function receive(list) {
        if (list.revision !== state.revision)
            discovered.clear();
        editableServers = list.available ? list.servers : [];
        state.servers = list.available ? list.servers.map(dshServerSummary) : [];
        state.revision = list.available ? list.revision : '';
        notify();
    }
    async function readServers() {
        if (stopped)
            return;
        const seq = ++readId;
        try {
            const list = await fallback();
            if (!stopped && seq === readId) {
                serversSettled = true;
                localFallback = list.available ? { ...list, servers: list.servers.map(dshServerSummary) } : { available: false, servers: [], revision: '' };
                notify();
            }
        }
        catch {
            if (seq === readId) {
                serversSettled = true;
                localFallback = { ...localFallback, revision: '' };
                notify();
            }
        }
    }
    async function readBundles() {
        if (stopped || !manager)
            return;
        const seq = ++generation;
        try {
            const service = manager;
            let result;
            try {
                result = await service.listBundles({ names: Object.keys(dshPackages) });
            }
            catch { /* older RPC signature */ }
            if (!result?.ok && !stopped && seq === generation)
                result = await service.listBundles();
            if (seq !== generation || stopped)
                return;
            state.bundles = result?.ok ? result.value : [];
        }
        catch {
            if (seq !== generation)
                return;
            state.bundles = [];
        }
        bundlesSettled = true;
        notify();
    }
    async function refresh() {
        await Promise.all([readServers(), readBundles()]);
    }
    function bind(name, start) {
        const fiber = ctx.inject(['remote.' + name, 'remote'], scope => {
            if (!stopped)
                scope.effect(() => start(scope), 'universal-plugin-hub: ' + name);
        });
        disposers.push(() => fiber?.dispose?.());
    }
    bind('pluginManager', scope => {
        manager = scope.remote.pluginManager;
        // Optional dependencies may attach after the fallback has already
        // published. Signal the in-flight read before the first tab click.
        if (serversSettled && !bundlesSettled)
            notify();
        const off = scope.remote.$on('plugin-manager/changed', refresh);
        void refresh();
        return () => { off(); manager = undefined; generation++; readId++; state.bundles = []; notify(); if (!serversSettled)
            void readServers(); };
    });
    // Older hosts may never provide the optional bundle manager.
    if (!manager)
        void readServers();
    function follow(name, open, accept, attach, clear) {
        bind(name, scope => {
            const r = scope.remote;
            if (typeof r.$stream !== 'function')
                return () => { };
            let closed = false, timer, delay = 1000;
            let stream;
            async function run() {
                try {
                    stream = r.$stream({ name, open: signal => open(r, signal), ended: () => new Error(name + ' ended') });
                    attach(r, stream);
                    for await (const item of stream) {
                        if (closed || stopped)
                            return;
                        accept(item.value);
                        item.accept();
                        delay = 1000;
                    }
                }
                catch { /* optional service was replaced, or connection interrupted */ }
                if (closed || stopped)
                    return;
                clear();
                void stream?.dispose();
                timer = setTimeout(run, delay);
                delay = Math.min(delay * 2, 30000);
            }
            void run();
            return () => {
                closed = true;
                clearTimeout(timer);
                void stream?.dispose();
                clear();
            };
        });
    }
    let connectorRemote;
    follow('connectors', (r, s) => r.connectors.watchServers(s), list => {
        awaitingNative = false;
        edit = list.available ? connectorRemote : undefined;
        if (!edit) {
            editableServers = [];
            state.revision = '';
            notify();
            void readServers();
            return;
        }
        receive(list);
    }, (r, stream) => {
        connectorRemote = r.connectors;
        serverStream = stream;
        awaitingNative = true;
        if (serversSettled)
            notify();
    }, () => { awaitingNative = false; connectorRemote = undefined; edit = undefined; editableServers = []; serverStream = undefined; state.revision = ''; notify(); void readServers(); });
    follow('mcpManager', (r, s) => r.mcpManager.watch(s), list => {
        state.statuses = list.map(({ name, configured, status, authorization }) => ({
            name, configured,
            status: { state: status.state, toolCount: status.toolCount,
                reason: status.state === 'waiting-authorization' && ['missing', 'expired', 'binding', 'rejected', 'scope'].includes(status.reason ?? '') ? status.reason : undefined },
            authorization: authorization && ['starting', 'waiting-browser', 'exchanging', 'committing'].includes(authorization.phase ?? '')
                ? { phase: authorization.phase } : undefined,
        }));
        notify();
        // A Settings mutation on old DSH updates the manager stream, not the
        // plugin-manager event. Coalesce refreshes without polling in the background.
        if (!pendingRead)
            pendingRead = setTimeout(() => {
                pendingRead = undefined;
                void readServers();
            }, 80);
    }, r => { mcp = r.mcpManager; }, () => {
        mcp = undefined;
        for (const probe of probes.values())
            probe.abort();
        probes.clear();
        state.statuses = [];
        notify();
    });
    follow('connectorAccounts', (r, s) => r.connectorAccounts.watch(s), list => {
        state.accounts = list.accounts
            .filter(a => ['checking', 'connecting', 'connected', 'disconnected', 'unavailable'].includes(a.display?.phase))
            .map(({ key, packageName, display }) => ({ key, packageName, display: { phase: display.phase, failure: !!display.failure } }));
        notify();
    }, () => { }, () => { state.accounts = []; notify(); });
    const navigationFiber = ctx.inject(['pluginNavigation'], scope => {
        if (!stopped)
            scope.effect(() => {
                navigation = scope.pluginNavigation;
                notify();
                return () => { navigation = undefined; notify(); };
            }, 'universal-plugin-hub: connector settings');
    });
    disposers.push(() => navigationFiber?.dispose?.());
    disposers.push(ctx.on('connection/reset', () => { overridden.clear(); void refresh(); }));
    async function toggle(row, enabled) {
        const live = current.find(x => x.key === row.key);
        const changed = () => dshSwitchError('changed');
        if (stopped || !live?.canToggle || live.enabled !== row.enabled || live.revision !== row.revision
            || live.entryId !== row.entryId || live.fallbackWritable !== row.fallbackWritable || live.transport !== row.transport)
            throw changed();
        const locked = () => {
            overridden.set(live.key, { revision: live.revision, enabled: live.enabled, fallbackWritable: live.fallbackWritable });
            notify();
            return dshSwitchError('overridden');
        };
        let result;
        try {
            if (live.packageName && manager) {
                result = await manager.setBundleEnabled(live.packageName, enabled);
            }
            else if (live.entryId && live.fallbackWritable && live.revision && writeFallback) {
                result = await writeFallback(live.entryId, enabled, live.revision);
            }
            else if (live.entryId && edit && live.revision) {
                result = await edit.setServerEnabled(live.entryId, enabled, live.revision);
            }
            else
                throw changed();
        }
        catch {
            // A lost response is not evidence that the operation failed. Reconcile
            // against the service, never replay the write or echo raw diagnostics.
            if (!stopped) {
                serverStream?.restart();
                void refresh();
            }
            throw dshSwitchError('unconfirmed');
        }
        if (!result.ok) {
            if (!stopped) {
                serverStream?.restart();
                void refresh();
            }
            const { code, message } = result.error ?? {};
            if (code === 'connectors/conflict')
                throw changed();
            if (code === 'connectors/refused') {
                if (message === 'the switch is saved and takes effect after DSH restarts')
                    return 'restart-required';
                if (message === 'a home patch or command-line overlay decides whether this server is on')
                    throw locked();
                if (message === 'custom MCP servers need the profile configuration editor, the plugin manager, credentials, and the MCP manager')
                    throw dshSwitchError('unavailable');
                if (message === 'the server row is gone')
                    throw changed();
            }
            if (code === 'fallback/overridden')
                throw locked();
            if (code === 'fallback/unavailable')
                throw dshSwitchError('unavailable');
            if (code === 'fallback/unconfirmed')
                throw dshSwitchError('unconfirmed');
            throw dshSwitchError('failed');
        }
        const application = result.value?.application;
        if (live.packageName || !edit || live.fallbackWritable)
            await refresh();
        if (application === 'overridden')
            throw locked();
        if (application && application !== 'applied' && application !== 'restart-required')
            throw dshSwitchError(application);
        return application;
    }
    // Never probe on mount/refresh. A DSH probe uses an independent temporary
    // connection; even explicit callers must confirm local commands first.
    async function probe(row, confirmedLocal = false, listTools = false) {
        const service = mcp;
        const fresh = () => !stopped && service === mcp && current.some(x => x.key === row.key && x.source === 'dsh-custom'
            && x.revision === row.revision && x.name === row.name && x.transport === row.transport && !!x.transport && x.enabled
            && x.fallbackWritable === row.fallbackWritable && x.connectionState !== 'failed' && x.connectionState !== 'disabled')
            && state.statuses.some(s => s.configured && s.name === row.name);
        if (!fresh() || !service?.probe || (row.transport === 'stdio' && !confirmedLocal))
            throw new Error('无法测试此 DSH 服务');
        const controller = new AbortController();
        probes.get(row.key)?.abort();
        probes.set(row.key, controller);
        try {
            const answer = await service.probe(row.name, controller.signal);
            if (!fresh() || controller.signal.aborted)
                throw new Error();
            if (!answer.ok || !answer.value.ok || !answer.value.closeConfirmed || answer.value.cleanupError !== undefined)
                throw new Error();
            if (listTools) {
                const tools = answer.value.toolNames.map(name => ({ name }));
                if (answer.value.truncated || !current.some(r => r.key === row.key && r.toolCount === tools.length))
                    throw new Error();
                discovered.set(row.key, { tools, disabledTools: [] });
                notify();
            }
            return { toolCount: answer.value.toolNames.length, truncated: answer.value.truncated };
        }
        catch {
            throw new Error('DSH 未完成连接测试，请在原生设置中确认');
        }
        finally {
            if (probes.get(row.key) === controller)
                probes.delete(row.key);
        }
    }
    function editor(row) {
        const service = edit;
        const { revision, entryId: id } = row;
        const server = editableServers.find(s => s.id === id);
        const valid = () => !stopped && !!service && service === edit && row.canEdit && revision === state.revision
            && current.some(r => r.key === row.key && r.canEdit && r.name === row.name);
        if (!valid() || !server?.raw || !id || !revision)
            throw dshSwitchError('changed');
        async function commit(draft) {
            if (!valid() || (draft ? draft.name !== row.name : !row.canRemove))
                throw dshSwitchError('changed');
            let reply;
            try {
                reply = await (draft ? service.saveServer(draft, revision, id) : service.removeServer(id, revision));
            }
            catch {
                serverStream?.restart();
                throw new Error('无法确认保存结果，请刷新后检查 DSH 配置');
            }
            if (!reply.ok) {
                serverStream?.restart();
                if (reply.error?.code === 'connectors/conflict')
                    throw dshSwitchError('changed');
                throw new Error('DSH 未完成操作，请检查服务器配置和凭据');
            }
        }
        return { raw: server.raw, commit };
    }
    return { toggle, refresh, probe, editor, openSettings(row, openServer) {
            const live = current.find(x => x.key === row.key && x.name === row.name && x.canOpenSettings);
            if (stopped || !live)
                return false;
            if (live.packageName && navigation?.openBundle) {
                navigation.openBundle(live.packageName);
                return true;
            }
            const nav = navigation;
            return !!(live.entryId && nav?.openList && openServer?.(live.entryId, () => nav.openList?.()));
        }, dispose() {
            stopped = true;
            clearTimeout(pendingRead);
            for (const stop of disposers.reverse())
                stop?.();
        } };
}
	// DSH exposes openBundle for installed packages. A custom server belongs
	// to the Connectors tab, which gives its actions a scoped setView callback.
	// Keep the handoff alive across the Hub panel unmount, for one request only.
	function createDshServerNavigation(layout) {
		let pending;
		function cancel() {
			if (!pending) return;
			clearTimeout(pending.timer);
			pending.observer.disconnect();
			document.removeEventListener("pointerdown", cancel, true);
			document.removeEventListener("keydown", cancel, true);
			pending = null;
		}
		const activePanel = () => layout?.panelInfo?.getSnapshot()?.activePanelId;
		function open(id, openList, failed) {
			cancel();
			if (!layout?.panelInfo || typeof MutationObserver !== "function") return false;
			const request = { id, failed };
			function selectTab() {
				if (pending !== request || activePanel() !== "plugins") return;
				// The tab ID suffix is DSH's slot ID, independent of locale.
				const tab = document.querySelector('[data-plugin-header-part="tabs"] [role="tab"][id$="-connectors"]');
				if (!tab) return;
				request.observer.disconnect();
				if (tab.getAttribute("aria-selected") !== "true") tab.click();
			}
			request.observer = new MutationObserver(selectTab);
			pending = request;
			request.timer = setTimeout(() => {
				if (pending !== request) return;
				cancel();
				const panel = activePanel();
				if (panel === "plugins" || panel === "universal-plugin-hub") failed();
			}, 3000);
			try {
				document.addEventListener("pointerdown", cancel, true);
				document.addEventListener("keydown", cancel, true);
				request.observer.observe(document.body, { childList: true, subtree: true });
				openList();
				selectTab();
				return true;
			} catch {
				cancel();
				return false;
			}
		}
		function receive(setView) {
			if (!pending || activePanel() !== "plugins") return;
			const { id, failed } = pending;
			cancel();
			try { setView({ kind: "server", id }); } catch { failed(); }
		}
		return { open, receive, cancel };
	}
	// End DSH connector adapter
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
	// ────────────────────────────── Browse & Detail Container ──────────────────────────────
	function McpOverview({ officialRows = [], serverRows, pluginRows, searching, containerRef, scrollState, maskClass, updateMask, suspendHover }) {
		useRememberedDetailScroll("overview", containerRef, scrollState, updateMask);
		const sections = [
			["user", "服务器", serverRows],
			["plugin", "来自插件", pluginRows],
			["official", "官方连接器", officialRows],
		].filter(([, , rows]) => rows.length);
		// Give each visible group a share of the viewport. Normal block flow
		// lets expanded tools push later groups down without measuring rows.
		const gap = 32;
		const share = sections.length > 1
			? `calc((100% - ${gap * (sections.length - 1)}px) / ${sections.length})`
			: undefined;
		return h("div", {
			ref: containerRef,
			className: "cpm-grid-container" + maskClass,
			onWheelCapture: suspendHover,
			onScroll: () => { suspendHover(); updateMask(); },
		},
			!sections.length ? h("div", { className: "cpm-empty", style: { textAlign: "center", padding: "40px 16px" } }, searching ? "没有找到匹配的服务" : "还没有添加 MCP，点右上角「添加」→「添加 MCP」")
			: h("div", { className: "cpm-mcp-overview", style: { position: "relative", maxWidth: "var(--cpm-grid-width)", margin: "0 auto", width: "100%", height: "100%" } },
				sections.map(([key, title, rows], i) => h("section", {
					key, className: `cpm-mcp-${key}-section`,
					style: { display: "flow-root", minHeight: i < sections.length - 1 ? share : undefined, marginTop: i ? gap : 0 },
				},
					h("div", { style: { fontSize: 14, fontWeight: 700, color: "var(--cpm-text)", margin: "8px 4px 12px" } }, title),
					h("div", { style: { borderRadius: 16, border: "1px solid var(--cpm-border)", background: "var(--cpm-card-bg)", overflow: "hidden" } }, rows),
				)),
			),
		);
	}
	function readHubMcps(signal) {
		return api("/mcps", { headers: { "X-UPH-Mask-Bearer": "1" }, signal });
	}

	// Start alongside the native subscriptions. Only keep the masked result
	// in memory. A mounted browser can take ownership of the in-flight read.
	function warmHubMcps() {
		const controller = new AbortController();
		const opening = { controller, request: readHubMcps(controller.signal) };
		SESSION_STORE.openingMcps = opening;
		const clear = () => {
			if (SESSION_STORE.openingMcps === opening) SESSION_STORE.openingMcps = null;
		};
		void opening.request.then(res => {
			if (SESSION_STORE.openingMcps === opening) SESSION_STORE.mcps = res.mcps || [];
			clear();
		}, clear);
		return () => {
			if (SESSION_STORE.openingMcps !== opening) return;
			clear();
			controller.abort();
		};
	}

	// Shared with BrowseView for the lifetime of its tabs, including a return
	// from plugin details. Only the controller handles MCP requests and caches.
	function useMcpBrowser({
		ctx, view, state, refreshState, patchPluginInState, showToast, openManage, isDark,
		browseUnmountedRef, setIsRefreshing,
	}) {
		const [mcpDialog, setMcpDialog] = useState(false);
		const [mcps, setMcps] = useState(() => SESSION_STORE.mcps || []);
		const [listSettled, setListSettled] = useState(() => Array.isArray(SESSION_STORE.mcps));
		const mcpsOpen = view.type === "mcp";
		const isMcpTab = mcpsOpen || view.returnView?.type === "mcp";
		const [editMcp, setEditMcp] = useState(null);
		// Plugin name when the editor was opened from a plugin-provided server;
		// null means the editor targets a user-added MCP.
		const [editMcpOwner, setEditMcpOwner] = useState(null);
		// MCP page: per-server tool lists (keyed by "name::connector" for user
		// servers and "<plugin>::<connector>" for plugin-provided ones) plus the
		// shared hover popover state.
		const [globalToolData, setGlobalToolData] = useState(() => {
			// Seed from the shared cache so a second visit shows counts instantly.
			const initial = {};
			for (const [key, v] of Object.entries(GLOBAL_MCP_TOOLS_CACHE)) {
				initial[key] = { loading: false, error: null, tools: v.tools || [], disabledTools: v.disabledTools || [] };
			}
			return initial;
		});
		const [globalExpanded, setGlobalExpanded] = useState(() => SESSION_STORE.mcpView.expandedServers);
		const [globalHoveredTool, closeGlobalHover, globalHover] = useHoverPreview();
		useEffect(() => { closeGlobalHover(); }, [mcpsOpen, view?.type, closeGlobalHover]);

		const bgRefreshQueueRef = useRef(null);
		const readsRef = useRef(null);
		const listReadRef = useRef(null);
		const revisionRef = useRef(0);
		useEffect(() => {
			const reads = typeof AbortController === "function" ? new AbortController() : null;
			readsRef.current = reads;
			return () => {
				revisionRef.current++;
				listReadRef.current?.abort();
				reads?.abort();
				bgRefreshQueueRef.current?.dispose();
				bgRefreshQueueRef.current = null;
			};
		}, []);

		const refreshMcps = useCallback(async ({ onOpen = false } = {}) => {
			if (browseUnmountedRef.current) return null;
			if (onOpen && listReadRef.current) return null;
			const opening = SESSION_STORE.openingMcps;
			SESSION_STORE.openingMcps = null;
			const revision = ++revisionRef.current;
			listReadRef.current?.abort();
			const request = opening?.controller || (typeof AbortController === "function" ? new AbortController() : null);
			listReadRef.current = request;
			try {
				// Startup may precede route registration. If the browser inherited
				// that failed read, give it its usual first request, once.
				const res = opening ? await opening.request.catch(error => {
					if (request.signal.aborted || revision !== revisionRef.current || browseUnmountedRef.current) throw error;
					return readHubMcps(request.signal);
				}) : await readHubMcps(request?.signal);
				if (revision !== revisionRef.current || browseUnmountedRef.current) return null;
				SESSION_STORE.mcps = res.mcps || [];
				setMcps(SESSION_STORE.mcps);
				return SESSION_STORE.mcps;
			} catch {
				return null;
			} finally {
				if (revision === revisionRef.current && !browseUnmountedRef.current) setListSettled(true);
				if (request === listReadRef.current) listReadRef.current = null;
			}
		}, []);

		useEffect(() => {
			// A warm read can settle between the render and this effect.
			if (Array.isArray(SESSION_STORE.mcps)) {
				setMcps(SESSION_STORE.mcps);
				setListSettled(true);
			}
			refreshMcps();
		}, [refreshMcps]);

		// MCP servers contributed by installed plugins, flattened for the MCP
		// page's "来自插件" group. `owner` is the plugin name used by the
		// connector APIs; `user-mcp` is the pseudo-owner for user-added servers.
		const pluginMcpRows = useMemo(() => (state.plugins || []).flatMap((rec) =>
			(Array.isArray(rec.connectors) ? rec.connectors : []).map((c) => {
				const obj = typeof c === "object" && c ? c : { name: String(c) };
				return {
					owner: rec.name,
					record: rec,
					name: obj.name,
					type: obj.type || (obj.url ? "http" : "stdio"),
					connected: obj.connected === true,
					// Full declaration, so the gear can open the same editor the
					// user-added servers use, pre-filled.
					conn: obj,
				};
			}).filter((c) => typeof c.name === "string" && c.name.trim())
		), [state.plugins]);
		const dsh = useDshConnectors(ctx, showToast);
		// The number of groups determines their vertical spacing. Commit the
		// initial lists together, independently of tool discovery and auth.
		const [opened, setOpened] = useState(false);
		const openingLists = !opened && (!listSettled || dsh.initialPending);
		useEffect(() => {
			if (!mcpsOpen || opened) return;
			// Once visible, leave the list in place through reconnects.
			if (!openingLists) { setOpened(true); return; }
			const deadline = setTimeout(() => setOpened(true), 1200);
			return () => clearTimeout(deadline);
		}, [mcpsOpen, opened, openingLists]);
		const [mcpQuery, setMcpQuery] = useState("");
		const order = useRef(null);
		if (!order.current) {
			try {
				const saved = JSON.parse(localStorage.getItem("cpm_mcp_order_v1"));
				if (Array.isArray(saved)) order.current = saved;
			} catch {}
			order.current ||= [];
		}
		const groups = useMemo(() => groupMcpRows(dsh.rows, mcps, pluginMcpRows, mcpQuery, order.current),
			[dsh.rows, mcps, pluginMcpRows, mcpQuery]);
		useEffect(() => {
			if (!groups.order || SESSION_STORE.mcps === null || dsh.initialPending) return;
			// Don't discard native positions while waiting for the initial snapshot.
			const next = dsh.ready ? groups.order : [...new Set([...order.current, ...groups.order])];
			if (JSON.stringify(order.current) === JSON.stringify(next)) return;
			order.current = next;
			try { localStorage.setItem("cpm_mcp_order_v1", JSON.stringify(next)); } catch {}
		}, [groups, dsh.ready, dsh.initialPending]);
		const hasMcps = dsh.rows.length > 0 || mcps.some((m) => m?.name) || pluginMcpRows.length > 0;
		const showMcpTab = hasMcps || isMcpTab;

		const loadGlobalTools = useCallback((owner, connectorName, forceFresh = false, options = {}) => (
			runMcpToolsLoad({
				owner,
				connectorName,
				forceFresh,
				options: { ...options, signal: readsRef.current?.signal },
				setData: setGlobalToolData,
				stateKey: `${owner}::${connectorName}`,
			})
		), []);

		const enqueueBgGlobalRefresh = useCallback((owner, connectorName) => {
			if (browseUnmountedRef.current) return;
			const key = `${owner}::${connectorName}`;
			if (!bgRefreshQueueRef.current) bgRefreshQueueRef.current = createMcpRefreshQueue(MCP_TOOLS_BG_CONCURRENCY);
			bgRefreshQueueRef.current.enqueue(key, () => {
				if (browseUnmountedRef.current) return;
				return loadGlobalTools(owner, connectorName, true, { background: true });
			});
		}, [loadGlobalTools]);

		const autoLoadGlobalTools = useCallback((owner, connectorName) => {
			const key = `${owner}::${connectorName}`;
			const forceStdio = typeof consumeStdioForceRefresh === "function" && consumeStdioForceRefresh(key);
			const cached = GLOBAL_MCP_TOOLS_CACHE[key];
			const hasCached = Array.isArray(cached?.tools);
			if (forceStdio) {
				if (hasCached) enqueueBgGlobalRefresh(owner, connectorName);
				else void loadGlobalTools(owner, connectorName, true);
				return;
			}
			if (!hasCached) {
				void loadGlobalTools(owner, connectorName, false).then((res) => {
					if (res?.ok && res.cached && typeof isMcpRefreshDue === "function" && isMcpRefreshDue(key)) {
						enqueueBgGlobalRefresh(owner, connectorName);
					}
				});
				return;
			}
			if (typeof isMcpRefreshDue === "function" && isMcpRefreshDue(key)) {
				enqueueBgGlobalRefresh(owner, connectorName);
				return;
			}
			void loadGlobalTools(owner, connectorName, false);
		}, [enqueueBgGlobalRefresh, loadGlobalTools]);

		const mcpsRef = useRef(mcps);
		mcpsRef.current = mcps;
		const pluginMcpRowsRef = useRef(pluginMcpRows);
		pluginMcpRowsRef.current = pluginMcpRows;

		const scheduleDueGlobalMcpRefreshes = useCallback((overrideMcps) => {
			const userList = Array.isArray(overrideMcps) ? overrideMcps : mcpsRef.current;
			for (const row of (pluginMcpRowsRef.current || [])) {
				if (!row?.name || row.record?.enabled === false || row.conn?.enabled !== true || (row.conn?.pending && row.conn?.connected !== true)) continue;
				const key = `${row.owner}::${row.name}`;
				if (Array.isArray(GLOBAL_MCP_TOOLS_CACHE[key]?.tools) && isMcpRefreshDue(key)) {
					enqueueBgGlobalRefresh(row.owner, row.name);
				}
			}
			for (const row of (userList || [])) {
				if (!row?.name || row.enabled !== true) continue;
				const key = `user-mcp::${row.name}`;
				if (Array.isArray(GLOBAL_MCP_TOOLS_CACHE[key]?.tools) && isMcpRefreshDue(key)) {
					enqueueBgGlobalRefresh("user-mcp", row.name);
				}
			}
		}, [enqueueBgGlobalRefresh]);

		useEffect(() => {
			if (!mcpsOpen) return;
			setGlobalToolData((prev) => {
				let next = prev;
				for (const [key, cached] of Object.entries(GLOBAL_MCP_TOOLS_CACHE)) {
					if (!cached || !Array.isArray(cached.tools)) continue;
					const cur = prev[key];
					if (cur && cur.loading) continue;
					if (cur && cur.tools === cached.tools && cur.disabledTools === cached.disabledTools) continue;
					if (next === prev) next = { ...prev };
					next[key] = { loading: false, error: null, warning: null, tools: cached.tools, disabledTools: cached.disabledTools || [] };
				}
				return next;
			});
			scheduleDueGlobalMcpRefreshes();
		}, [mcpsOpen, scheduleDueGlobalMcpRefreshes]);

			useAutoMcpTools([
				...pluginMcpRows.map(row => ({ owner: row.owner, name: row.name, connected: row.conn.enabled === true && !(row.conn.pending && row.conn.connected !== true), revision: JSON.stringify([row.record.installedAt, row.conn]) })),
				...mcps.map(row => ({ owner: "user-mcp", name: row.name, connected: row.enabled === true, revision: JSON.stringify(row) })),
			], autoLoadGlobalTools);

		const toggleGlobalExpand = useCallback((owner, connectorName) => {
			const key = `${owner}::${connectorName}`;
			const expanded = new Set(SESSION_STORE.mcpView.expandedServers);
			if (!expanded.delete(key)) expanded.add(key);
			SESSION_STORE.mcpView.expandedServers = expanded;
			setGlobalExpanded(expanded);
		}, []);

		const toggleGlobalTool = useCallback(async (owner, connectorName, toolName) => {
			const key = `${owner}::${connectorName}`;
			const cached = GLOBAL_MCP_TOOLS_CACHE[key] || {};
			const currTools = globalToolData[key]?.tools || cached.tools || [];
			const currDisabled = globalToolData[key]?.disabledTools || cached.disabledTools || [];
			const willBeEnabled = currDisabled.includes(toolName);
			const nextDisabled = willBeEnabled
				? currDisabled.filter((t) => t !== toolName)
				: Array.from(new Set([...currDisabled, toolName]));

			saveMcpToolsCache(key, { tools: currTools, disabledTools: nextDisabled });
			setGlobalToolData((prev) => ({
				...prev,
				[key]: { ...(prev[key] || {}), tools: prev[key]?.tools || currTools, disabledTools: nextDisabled },
			}));

			try {
				const url = owner === "user-mcp"
					? `/mcps/${encodeURIComponent(connectorName)}/tools/toggle`
					: `/plugins/${encodeURIComponent(owner)}/connectors/${encodeURIComponent(connectorName)}/tools/toggle`;
				const res = await api(url, { method: "POST", json: { toolName, enabled: willBeEnabled } });
				if (res && Array.isArray(res.disabledTools)) {
					saveMcpToolsCache(key, { tools: currTools, disabledTools: res.disabledTools });
					setGlobalToolData((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), disabledTools: res.disabledTools } }));
					if (owner !== "user-mcp") void refreshState({ quiet: true });
				}
			} catch (e) {
				showToast("操作失败", formatHubError(e), { restart: false });
				loadGlobalTools(owner, connectorName);
			}
		}, [globalToolData, loadGlobalTools, showToast, refreshState]);

		const [pendingMcpToggles, setPendingMcpToggles] = useState({});
		const [enableTimeouts, setEnableTimeouts] = useState({});
		const [optimisticMcp, setOptimisticMcp] = useState({});
		const renderMcpServerRow = (opts) => {
			const { owner, name, transport, connected, canEdit, first, conn, plugin: ownerPlugin } = opts;
			const native = opts.native;
			const official = native?.source === "dsh-official";
			const ownerName = ownerPlugin?.displayName || owner;
			const key = `${owner}::${name}`;
			const info = native ? native.toolInfo : globalToolData[key];
			const authExpired = (canEdit ? opts.row?.authExpired : conn?.authExpired) || info?.authExpired === true;
			const serverEnabled = canEdit ? connected : conn?.enabled === true;
			const enabled = !authExpired && (Object.prototype.hasOwnProperty.call(optimisticMcp, key) ? optimisticMcp[key] : serverEnabled);
			const toggling = native ? dsh.busy.has(native.key) : pendingMcpToggles[key] === true;
			const isExpanded = globalExpanded.has(key);
			const expand = () => {
				const toggle = () => toggleGlobalExpand(owner, name);
				if (native && !info) return dsh.discover(native, isExpanded ? undefined : toggle);
				toggle();
			};
			const retry = () => native ? dsh.discover(native) : loadGlobalTools(owner, name, true);
			const discovery = native && dsh.discovering.has(native.key) ? { loading: true }
				: info || (native?.toolCount != null && !official ? { toolCount: native.toolCount } : null);
			const toolsList = info?.tools || [];
			const disabledTools = info?.disabledTools || [];

			const onToggleServer = async () => {
				if (toggling) return;
				if (native) return dsh.toggle(native);
				if (authExpired) return onGear(true);
				if (!serverEnabled && (conn?.authHint === "bearer" || conn?.authHint === "auto_register" || (!conn?.configured && conn?.oauth && conn.oauth !== "none"))) return onGear();
				const nextEnabled = !serverEnabled;
				if (enableTimeouts[key]) setEnableTimeouts(prev => ({ ...prev, [key]: null }));
				setOptimisticMcp(prev => ({ ...prev, [key]: nextEnabled }));
				setPendingMcpToggles(prev => ({ ...prev, [key]: true }));
				try {
					const url = canEdit
						? "/mcps/toggle"
						: `/plugins/${encodeURIComponent(owner)}/connectors/${encodeURIComponent(name)}/toggle`;
					const payload = canEdit ? { name, enabled: nextEnabled } : { enabled: nextEnabled };
					const res = await api(url, { method: "POST", json: payload });
					if (res && res.ok === false) {
						setOptimisticMcp(prev => { const n = { ...prev }; delete n[key]; return n; });
						if (res.authExpired) {
							onGear(true);
							await (canEdit ? refreshMcps() : refreshState());
							return;
						}
						if (nextEnabled && res.timedOut) {
							setEnableTimeouts(prev => ({ ...prev, [key]: res.error }));
							return;
						}
						if (nextEnabled && conn?.authHint === "discover" && res.authHint) return onGear(false, res.authHint);
						showToast("操作失败", res.error || "请稍后重试", { restart: false });
						return;
					}
					if (nextEnabled) {
						if (String(transport || "stdio").toLowerCase() === "stdio") {
							clearMcpRefreshCooldown(key);
							queueStdioForceRefresh(key);
						} else {
							markMcpRefreshCooldown(key);
						}
					} else {
						bumpMcpToolsSeq(key);
					}
					if (canEdit) await refreshMcps();
					else if (res?.plugin && patchPluginInState) {
						patchPluginInState(res.plugin);
						void refreshState();
					} else {
						await refreshState();
					}
				} catch (err) {
					setOptimisticMcp(prev => { const n = { ...prev }; delete n[key]; return n; });
					showToast("操作失败", formatHubError(err), { restart: false });
				} finally {
					setOptimisticMcp(prev => { const n = { ...prev }; delete n[key]; return n; });
					setPendingMcpToggles(prev => ({ ...prev, [key]: false }));
				}
			};

			// Both kinds open the editor directly; plugin-owned connectors save
			// through the connector auth route instead of the user-MCP route.
			const onGear = (expired = authExpired, authHint = conn?.authHint) => {
				const auth = expired ? { authExpired: true, oauthAuthenticated: false } : {};
				if (native) {
					try { setEditMcp(dsh.editor(native)); }
					catch { return showToast("配置已变更", "请刷新后重试", { restart: false }); }
					setEditMcpOwner(null);
				} else if (canEdit) {
					setEditMcp({ ...opts.row, ...auth });
					setEditMcpOwner(null);
				} else {
					setEditMcp({ ...conn, ...auth, authHint, name, transport: transport || "stdio" });
					setEditMcpOwner(owner);
				}
				setMcpDialog(true);
			};

			const openNative = native ? () => dsh.openSettings(native) : undefined;
			const onRowClick = !native && canEdit ? undefined : (e) => {
				if (e.target.closest("button, .cpm-mcp-tools-panel")) return;
				if (openNative) return openNative();
				if (ownerPlugin) openManage(ownerPlugin, view, "connectors");
			};

			return h("div", {
				key,
				className: "cpm-mcp-server-row",
				...(native ? { "data-connector-source": native.source } : {}),
				...(ownerPlugin ? { role: "group", "aria-label": ownerName === name ? name : `${ownerName} 的 ${name}` } : {}),
				onClick: onRowClick,
				style: {
					borderTop: first ? "none" : "1px solid var(--cpm-border)",
					cursor: onRowClick ? "pointer" : undefined,
				},
			},
				h("div", { className: "cpm-mcp-server-header" },
					// Keep the icon and actions centered even when the labels wrap.
					ownerPlugin && h("span", {
						className: "cpm-connector-owner-icon",
					}, h(PluginIcon, { plugin: ownerPlugin, isDark, eager: true, preferPreview: true })),
					h("div", { className: "cpm-mcp-server-labels" },
						h(native ? "button" : "span", {
							...(native ? { type: "button", className: "cpm-dsh-name", onClick: openNative, "aria-label": "打开 DSH 配置 " + name, "aria-description": dshDescription(native) || undefined } : {}),
							style: { fontSize: 14, lineHeight: "20px", fontWeight: 600, color: "var(--cpm-text)", overflowWrap: "anywhere" },
						}, name),
						opts.badge && h("span", { className: "cpm-badge" }, opts.badge),
						!official && (!native || transport) && h("span", { style: { display: "inline-flex", alignItems: "center", fontSize: 11, lineHeight: "16px", padding: "2px 8px", borderRadius: 6, background: "var(--cpm-pill-bg)", color: "var(--cpm-text)", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", flexShrink: 0 } }, transport === "stdio" ? "stdio" : "http"),
						authExpired && h("span", { className: "cpm-mcp-auth-expired" }, "登录凭证已过期"),
						!enabled && !authExpired && enableTimeouts[key] && h(McpDiscoveryStatus, {
							info: { error: enableTimeouts[key], timedOut: true }, onRetry: onToggleServer }),
						enabled && native && !discovery && h("span", { className: "cpm-mcp-discovery" }, dshStatus(native)),
						enabled && (!native || discovery) && h(McpDiscoveryStatus, { info: discovery,
							expanded: isExpanded && (!native || !!info), onExpand: expand, onRetry: retry }),
					),
					(!native || native.canEdit) && h("button", {
						type: "button",
						className: "cpm-icon-btn",
						"aria-label": "编辑 MCP 配置 " + name,
						onClick: () => onGear(),
					}, h(IconSettings, { size: 15 })),
					h("button", {
						type: "button",
						className: "cpm-toggle" + (enabled ? " on" : ""),
						"aria-label": authExpired ? `重新登录 ${name}` : native ? name : (enabled ? "停用" : "启用"),
						role: authExpired ? undefined : "switch",
						"aria-checked": authExpired ? undefined : enabled,
						"aria-haspopup": authExpired ? "dialog" : undefined,
						"aria-busy": toggling,
						disabled: toggling || !!(native && !native.canToggle),
						onClick: onToggleServer,
					}),
				),
				isExpanded && enabled && info && !info.loading && !info.error && h(McpToolsPanel, {
					loading: info?.loading,
					error: info?.error,
					tools: toolsList,
					disabledTools,
					onRetry: retry,
					onHoverTool: (tool, rect, anchor, pointer, keyboard) => globalHover.enter({ owner, connectorName: name, tool, rect }, anchor, pointer, keyboard),
					onHoverEnd: (anchor) => globalHover.leave(anchor),
					onToggleTool: official || (native && !info.canToggleTools) ? null : native
						? toolName => dsh.toggleTool(native, toolName)
						: toolName => toggleGlobalTool(owner, name, toolName),
				}),
			);
		};

		const renderPluginConnection = (r, index) => renderMcpServerRow({
			owner: r.owner, plugin: r.record,
			name: r.name, transport: r.type, connected: r.connected, conn: r.conn,
			canEdit: false, first: index === 0,
		});

		const refreshMcpView = async () => {
			setIsRefreshing(true);
			bgRefreshQueueRef.current?.clearPending();
			try {
				const [freshMcps, freshState] = await Promise.all([
					refreshMcps(),
					refreshState({ quiet: true, signal: readsRef.current?.signal }),
					dsh.refresh?.(),
				]);
				if (browseUnmountedRef.current) return;
				bgRefreshQueueRef.current?.clearPending();
				if (freshMcps === null && freshState === null) {
					showToast("刷新失败", "无法获取最新 MCP 列表", { restart: false });
					return;
				}
				const latestMcps = Array.isArray(freshMcps) ? freshMcps : mcpsRef.current;
				const latestPlugins = Array.isArray(freshState?.plugins) ? freshState.plugins : (state?.plugins || []);
				const targets = [];
				const seenTargets = new Set();
				for (const m of (latestMcps || [])) {
					if (!m?.name || m.enabled !== true) continue;
					const key = `user-mcp::${m.name}`;
					if (seenTargets.has(key)) continue;
					seenTargets.add(key);
					targets.push({ owner: "user-mcp", name: m.name });
				}
				for (const rec of (latestPlugins || [])) {
					if (!rec?.name || rec.enabled === false) continue;
					for (const c of (Array.isArray(rec.connectors) ? rec.connectors : [])) {
						const obj = typeof c === "object" && c ? c : { name: String(c) };
						if (!obj.name || !String(obj.name).trim()) continue;
						if (obj.enabled !== true || (obj.pending && obj.connected !== true)) continue;
						const key = `${rec.name}::${obj.name}`;
						if (seenTargets.has(key)) continue;
						seenTargets.add(key);
						targets.push({ owner: rec.name, name: obj.name });
					}
				}
				if (targets.length === 0) {
					showToast("已刷新", "MCP 列表已更新", { restart: false });
					return;
				}
				const outcomes = await runWithConcurrency(
					targets,
					MCP_TOOLS_MANUAL_CONCURRENCY,
					(target) => loadGlobalTools(target.owner, target.name, true, { preserveDisplay: true }),
				);
				if (browseUnmountedRef.current) return;
				const failures = [];
				outcomes.forEach((outcome, idx) => {
					if (outcome && !outcome.ok && !outcome.superseded) {
						const { name, owner } = targets[idx];
						failures.push({ name: owner === "user-mcp" ? name : `${name}（${owner}）`, error: outcome.error });
					}
				});
				// The pre-refresh read predates authentication and tool discovery.
				// A rejected or recovered probe may change a connector's login state.
				if (targets.some(t => t.owner !== "user-mcp")) {
					await refreshState({ quiet: true, signal: readsRef.current?.signal });
					if (browseUnmountedRef.current) return;
				}
				if (failures.length === 0) {
					showToast("已刷新", "MCP 工具列表已更新", { restart: false });
				} else if (failures.length < targets.length) {
					const preview = failures.slice(0, 3).map((f) => f.name).join("、");
					const suffix = failures.length > 3 ? ` 等 ${failures.length} 个` : "";
					showToast("部分 MCP 刷新失败", `${preview}${suffix} 保留了上次解析结果`, { restart: false });
				} else {
					const detailMsg = failures.length === 1 && failures[0].error
						? `${failures[0].name} · ${failures[0].error}`
						: `共 ${failures.length} 个已启用 MCP 刷新失败，已保留旧缓存`;
					showToast("刷新失败", detailMsg, { restart: false });
				}
			} catch (e) {
				if (!browseUnmountedRef.current && e?.name !== "AbortError") showToast("刷新失败", e.message, { restart: false });
			} finally {
				if (!browseUnmountedRef.current) setIsRefreshing(false);
			}
		};

		const renderMcpSurface = (mcpGridRef, gridMaskClass, updateGridMask) => h(React.Fragment, null,
			dsh.dialog,
			mcpsOpen && (openingLists
				? h("div", { className: "cpm-empty", role: "status" }, "正在加载 MCP…")
				: h(McpOverview, {
				searching: !!mcpQuery.trim(),
				officialRows: groups.official.map((row, i) => renderMcpServerRow({
					owner: row.key, native: row, name: row.name, connected: row.enabled, canEdit: true, first: i === 0,
					plugin: { name: row.packageName.slice("@deepseek-ai/dsh-".length), displayName: row.name,
						icons: row.icon ? { light: [row.icon] } : undefined },
				})),
				containerRef: mcpGridRef,
				scrollState: view,
				maskClass: gridMaskClass,
				updateMask: updateGridMask,
				suspendHover: globalHover.suspend,
				serverRows: groups.servers.map(({ native, row: m, badge }, i) => renderMcpServerRow({
					badge,
					owner: native ? m.key : "user-mcp",
					native: native ? m : null,
					row: m,
					name: m.name,
					transport: m.transport,
					connected: m.enabled === true,
					canEdit: true,
					first: i === 0,
				})),
				pluginRows: groups.plugins.map(renderPluginConnection),
			})),

			globalHoveredTool && mcpsOpen && h(McpToolPopover, {
				hovered: globalHoveredTool,
				session: globalHover,
				isDisabled: (() => {
					const key = `${globalHoveredTool.owner}::${globalHoveredTool.connectorName}`;
					const tName = typeof globalHoveredTool.tool === "string" ? globalHoveredTool.tool : globalHoveredTool.tool?.name;
					const host = dsh.rows.find(row => row.key === globalHoveredTool.owner);
					return ((host ? host.toolInfo : globalToolData[key])?.disabledTools || []).includes(tName);
				})(),
			}),
		);
		return {
			mcpsOpen, isMcpTab, showMcpTab, mcpQuery, setMcpQuery, dsh,
			mcpDialog, setMcpDialog, editMcp, setEditMcp, editMcpOwner, setEditMcpOwner,
			refreshMcps, refreshMcpView, loadGlobalTools, renderMcpSurface,
		};
	}

	function useSkillsCatalog(available, setRows) {
		const [failed, setFailed] = useState(false);
		useEffect(() => {
			if (!available) return;
			let active = true;
			const previous = SESSION_STORE.rows?.["skills-local"];
			setFailed(false);
			api("/skills").then(body => {
				if (!active) return;
				const skills = body.skills || [];
				setRows(prev => {
					if (prev?.["skills-local"] !== previous || JSON.stringify(previous) === JSON.stringify(skills)) return prev;
					return { ...prev, "skills-local": skills };
				});
			}).catch(() => {
				if (active) setFailed(true);
			});
			return () => { active = false; };
		}, [available, setRows]);
		return failed;
	}

	function useWarmSkillIcons(skills, isDark) {
		const warmed = useRef(new Map());
		useEffect(() => {
			if (!skills?.length || typeof Image !== "function") return;
			for (const skill of skills.slice(0, 12)) {
				const first = getPluginIconCandidates(skill, isDark)[0];
				const icon = first?.startsWith("/universal-plugin-hub/api/skills/icon?") ? first : null;
				if (!icon || warmed.current.has(icon)) continue;
				if (warmed.current.size >= 24) warmed.current.delete(warmed.current.keys().next().value);
				const image = new Image();
				image.src = icon;
				warmed.current.set(icon, image);
				image.decode?.().catch(() => {
					if (warmed.current.get(icon) === image) warmed.current.delete(icon);
				});
			}
		}, [skills, isDark]);
	}

	function BrowseView({
		ctx,
		view,
		setView,
		state,
		setState,
		refreshState,
		loadMarketSource,
		refreshMarketSource,
		acceptChecks,
		patchPluginInState,
		showToast,
		openManage,
		onInstalled,
		isDark,
		query,
		setQuery,
		sortBy,
		setSortBy,
		activeSourceId,
		setActiveSourceId,
		rows,
		setRows,
		addedGitSourceIds,
	}) {
		const [installedFilterSources, setInstalledFilterSourcesRaw] = useState(() => SESSION_STORE.installedFilterSources);
		const showingUpdates = view.type === "updates";
		const [seenPluginUpdates, setSeenPluginUpdates] = useState(() => SESSION_STORE.seenPluginUpdates);
		const availableUpdates = useMemo(() => getAvailablePluginUpdates(state.sources, state.plugins, rows, state.updateChecks), [state.sources, state.plugins, rows, state.updateChecks]);
		const totalUpdates = availableUpdates.size;
		const hasNewUpdates = Array.from(availableUpdates.values()).some(({ key, version }) => compareSemver(version, seenPluginUpdates.get(key)) > 0);
		const filter = showingUpdates
			? "updates"
			: (installedFilterSources.has(activeSourceId) ? "installed" : "all");
		const filterLabel = { all: "全部插件", installed: "已安装", updates: "可更新" }[filter];
		const setInstalledFilterSources = useCallback((sourceIds) => {
			SESSION_STORE.installedFilterSources = sourceIds;
			setInstalledFilterSourcesRaw(sourceIds);
		}, []);
		const topMenuTrigger = useRef(null);
		const [openTopMenu, setOpenTopMenu] = useState(null);
		const [busy, setBusy] = useState(null);
		const [isRefreshing, setIsRefreshing] = useState(false);
		const [updatingPlugins, setUpdatingPlugins] = useState(() => new Set());
		const updatingPluginsRef = useRef(new Set());
		// An optimistic patch can empty the list before the final refresh settles.
		// Only the still-visible overview owns the return trip.
		useSafeLayoutEffect(() => {
			if (showingUpdates && !totalUpdates && !updatingPlugins.size && SESSION_STORE.view === view) {
				setView(view.origin);
			}
		}, [showingUpdates, totalUpdates, updatingPlugins, view, setView]);
		const [skillBusy, setSkillBusy] = useState(null);
		const [loadingSourceId, setLoadingSourceId] = useState(null);
		const skillsLoadFailed = useSkillsCatalog(state.sources.some(source => source.id === "skills-local"), setRows);
		useWarmSkillIcons(rows?.["skills-local"], isDark);
		const [addDialog, setAddDialog] = useState(false);
		const addDialogBusyRef = useRef(false);
		useEffect(() => {
			if (!addDialog) addDialogBusyRef.current = false;
		}, [addDialog]);
		const localSource = state.sources.find((s) => s.id === "local");
		const hasLocalPlugins = typeof localSource?.pluginCount === "number" ? localSource.pluginCount > 0 : (rows?.local?.length || 0) > 0;
		const ensureActiveSource = useCallback((sources) => {
			const currentView = SESSION_STORE.view;
			if (currentView.type === "mcp" || currentView.returnView?.type === "mcp") return;
			const visibleSources = sources.filter((s) => s.id !== "local" || hasLocalPlugins);
			const selectedId = SESSION_STORE.activeSourceId;
			if (visibleSources.some((s) => s.id === selectedId)) return;
			const nextSourceId = visibleSources[0]?.id || "";
			if (nextSourceId !== selectedId) setActiveSourceId(nextSourceId);
		}, [hasLocalPlugins, setActiveSourceId]);
		useSafeLayoutEffect(() => { ensureActiveSource(state.sources); }, [state.sources, ensureActiveSource]);
		const browseUnmountedRef = useRef(false);
		useEffect(() => {
			browseUnmountedRef.current = false;
			return () => { browseUnmountedRef.current = true; };
		}, []);
		const {
			mcpsOpen, isMcpTab, showMcpTab, mcpQuery, setMcpQuery, dsh,
			mcpDialog, setMcpDialog, editMcp, setEditMcp, editMcpOwner, setEditMcpOwner,
			refreshMcps, refreshMcpView, loadGlobalTools, renderMcpSurface,
		} = useMcpBrowser({
			ctx, view, state, refreshState, patchPluginInState, showToast, openManage, isDark,
			browseUnmountedRef, setIsRefreshing,
		});

		const [confirmRemoveSource, setConfirmRemoveSource] = useState(null);
		const [installFor, setInstallFor] = useState(null);
		const installDialogBusyRef = useRef(false);
		useEffect(() => {
			if (!installFor) installDialogBusyRef.current = false;
		}, [installFor]);
		const installingNamesRef = useRef(new Set());
		const [installingNames, setInstallingNames] = useState(() => new Set());
		const isPluginInstalling = (name) => installingNames.has(String(name || "").toLowerCase());
		const [hoveredPreview, closePluginHover, pluginHover] = useHoverPreview(240);
		const installedByName = useMemo(() => new Map(state.plugins.map(plugin => [plugin.name, plugin])), [state.plugins]);
		const resolveMarketplaceIcon = useMemo(() => createMarketplaceIconResolver(installedByName, state.sources), [installedByName, state.sources]);
		const gridRef = useRef(null);
		const mcpGridRef = useRef(null);
		const detailContainerRef = useRef(null);
		const tabsRef = useRef(null);
		const tabRefs = useRef({});
		const [tabsMaskClass, setTabsMaskClass] = useState("");
		const [gridMaskClass, setGridMaskClass] = useState("");
		// Detail View Data Fetching & LRU Cache
		const [detail, setDetail] = useState(null);
		const detailCacheRef = useRef({});
		const detailEpochRef = useRef({});
		const invalidateSourceDetailCache = useCallback((sourceId) => {
			if (!sourceId) return;
			detailEpochRef.current[sourceId] = (detailEpochRef.current[sourceId] || 0) + 1;
			if (detailCacheRef.current) {
				const prefix = `${sourceId}:`;
				for (const k of Object.keys(detailCacheRef.current)) {
					if (k.startsWith(prefix)) delete detailCacheRef.current[k];
				}
			}
		}, []);
		const omitSourceKey = (prev, removedId) => {
			if (!prev || typeof prev !== "object") return prev;
			const next = { ...prev };
			delete next[removedId];
			return next;
		};
		const stripDeletedSource = (prev, removedId) => {
			if (!prev || typeof prev !== "object") return prev;
			const next = { ...prev };
			if (Array.isArray(prev.sources)) {
				next.sources = prev.sources.filter((s) => s && s.id !== removedId);
			}
			if (Array.isArray(prev.tabOrder)) {
				next.tabOrder = prev.tabOrder.filter((id) => id !== removedId);
			}
			return next;
		};
		const syncCachedStore = (storeKey, storageKey, fallbackValue, transform) => {
			let base = SESSION_STORE[storeKey];
			if (!base || typeof base !== "object") {
				try {
					const raw = localStorage.getItem(storageKey);
					base = raw ? JSON.parse(raw) : null;
				} catch {
					base = null;
				}
			}
			if ((!base || typeof base !== "object") && fallbackValue && typeof fallbackValue === "object") {
				base = fallbackValue;
			}
			if (!base || typeof base !== "object") return;
			const next = transform(base);
			SESSION_STORE[storeKey] = next;
			try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
		};

		const prefetchDetail = useCallback((sourceId, pluginName) => {
				if (!sourceId || !pluginName || sourceId === "skills-local") return;
			const cacheKey = `${sourceId}:${pluginName}`;
			if (!detailCacheRef.current[cacheKey]) {
				const epoch = detailEpochRef.current[sourceId] || 0;
				api("/plugins/" + encodeURIComponent(sourceId) + "/" + encodeURIComponent(pluginName))
					.then((body) => {
						if ((detailEpochRef.current[sourceId] || 0) !== epoch) return;
						if (body && body.plugin) {
						acceptChecks?.(body.updateChecks);
							detailCacheRef.current[cacheKey] = body.plugin;
						}
					})
					.catch(() => {});
			}
		}, []);

		const updateGridMask = useCallback(() => {
			const el = mcpGridRef.current || gridRef.current;
			if (!el) return;
			const maxScroll = el.scrollHeight - el.clientHeight;
			setGridMaskClass(maxScroll > 4 && el.scrollTop < maxScroll - 4 ? " mask-bottom" : "");
		}, []);

		const scrollContentToTop = useCallback(() => {
			if (gridRef.current && gridRef.current.scrollTop > 0) {
				smoothScrollToTop(gridRef.current, 280, updateGridMask);
			}
			if (detailContainerRef.current && detailContainerRef.current.scrollTop > 0) {
				smoothScrollToTop(detailContainerRef.current, 280);
			}
		}, [updateGridMask]);

		const selectPluginFilter = (next) => {
			if (next === "updates") {
				if (hasNewUpdates) {
					const seen = new Map(seenPluginUpdates);
					for (const { key, version } of availableUpdates.values()) {
						if (compareSemver(version, seen.get(key)) > 0) seen.set(key, version);
					}
					SESSION_STORE.seenPluginUpdates = seen;
					setSeenPluginUpdates(seen);
					try { localStorage.setItem(STORAGE_KEY_SEEN_UPDATES, JSON.stringify([...seen])); } catch {}
				}
				if (showingUpdates) return;
				stopScrollTopAnim();
				if (view.type === "browse" && gridRef.current) {
					SESSION_STORE.scrollTops[activeSourceId] = gridRef.current.scrollTop;
				}
				setView({ type: "updates", origin: view, query: "", sortBy });
				return;
			}
			if (showingUpdates) setView({ type: "browse", sourceId: activeSourceId });
			if (next === "all" && !showingUpdates && !installedFilterSources.has(activeSourceId)) return;
			const scrollTops = SESSION_STORE.scrollTops ||= {};
			if (next === "all") {
				for (const sourceId of installedFilterSources) delete scrollTops[sourceId];
				setInstalledFilterSources(new Set());
			} else {
				setInstalledFilterSources(new Set(installedFilterSources).add(activeSourceId));
			}
			scrollTops[activeSourceId] = 0;
			scrollContentToTop();
		};

		// Measure the committed rows before paint, including navigation back to
		// a remounted grid. A timer/rAF here exposes the previous view's mask.
		useSafeLayoutEffect(() => { updateGridMask(); });
		useEffect(() => {
			updateGridMask();
			const el = gridRef.current;
			const observer = el && typeof ResizeObserver === "function" ? new ResizeObserver(updateGridMask) : null;
			if (observer) { observer.observe(el); Array.from(el.children).forEach(child => observer.observe(child)); }
			window.addEventListener("resize", updateGridMask);
			return () => {
				observer?.disconnect();
				window.removeEventListener("resize", updateGridMask);
			};
		}, [activeSourceId, rows, filter, query, view?.type, mcpsOpen, updateGridMask]);

		const isScrollingRef = useRef(false);
		const lastCatalogScrollRef = useRef(0);
		const scrollTimerRef = useRef(null);
		const pendingHoverRef = useRef(null);

		const triggerPendingHover = useCallback(() => {
			if (!pendingHoverRef.current || !gridRef.current) return;
			const { plugin, el } = pendingHoverRef.current;
			if (el && document.body.contains(el)) {
				const rect = el.getBoundingClientRect();
				const gridRect = gridRef.current.getBoundingClientRect();
				if (rect.bottom >= gridRect.top + 8 && rect.top <= gridRect.bottom - 8) {
					pluginHover.enter({ plugin, rect, gridRect }, el, pendingHoverRef.current.point);
					if (!installedByName.has(plugin.name)) prefetchDetail(plugin.sourceId || activeSourceId, plugin.name);
				}
			}
		}, [activeSourceId, installedByName, prefetchDetail, pluginHover]);

		const handleCardMouseEnter = useCallback((p, el, point) => {
			pendingHoverRef.current = { plugin: p, el, point };
			if (isScrollingRef.current) {
				return;
			}
			triggerPendingHover();
		}, [triggerPendingHover]);

		const handleCardMouseLeave = useCallback((p) => {
			if (pendingHoverRef.current && (!p || pendingHoverRef.current.plugin.id === p.id)) {
				pendingHoverRef.current = null;
			}
			pluginHover.leave();
		}, [pluginHover]);

		const updateTabsMask = useCallback(() => {
			const el = tabsRef.current;
			if (!el) return;
			const { scrollLeft, scrollWidth, clientWidth } = el;
			const maxScroll = scrollWidth - clientWidth;
			if (maxScroll <= 2) {
				setTabsMaskClass("");
				return;
			}
			const canScrollLeft = scrollLeft > 2;
			const canScrollRight = scrollLeft < maxScroll - 2;

			if (canScrollLeft && canScrollRight) {
				setTabsMaskClass(" mask-both");
			} else if (canScrollRight) {
				setTabsMaskClass(" mask-right");
			} else if (canScrollLeft) {
				setTabsMaskClass(" mask-left");
			} else {
				setTabsMaskClass("");
			}
		}, []);

		// Native wheel listener for smooth horizontal tab scrolling with passive: false
		useEffect(() => {
			const el = tabsRef.current;
			if (!el) return;

			const handleWheel = (e) => {
				const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
				if (Math.abs(delta) < 0.1) return;

				const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
				if (maxLeft <= 0) return;

				e.preventDefault();
				e.stopPropagation();

				if (hoveredPreview) closePluginHover();

				const baseLeft = (currentTabAnim && currentTabTarget !== null) ? currentTabTarget : el.scrollLeft;
				const targetLeft = Math.max(0, Math.min(maxLeft, baseLeft + delta));
				smoothScrollTabsTo(el, targetLeft, 180, updateTabsMask);
			};

			el.addEventListener("wheel", handleWheel, { passive: false });
			return () => {
				el.removeEventListener("wheel", handleWheel);
			};
		}, [hoveredPreview, updateTabsMask, state.sources]);

		useEffect(() => {
			closePluginHover();
		}, [activeSourceId, view?.type]);

		const activeTabId = isMcpTab || view.origin?.type === "mcp" ? "__mcps" : activeSourceId;
		const prevTabIdRef = useRef(activeTabId);
		const pendingRevealTabRef = useRef(null);
		const didRestoreTabScrollRef = useRef(false);
		const tabsScrollLeftRef = useRef(typeof SESSION_STORE.tabsScrollLeft === "number" ? SESSION_STORE.tabsScrollLeft : 0);

		const scrollActiveTabIntoView = useCallback((tabId, animated = true) => {
			const container = tabsRef.current;
			const tabEl = tabRefs.current[tabId];
			if (!container || !tabEl) return;

			const baseScroll = (currentTabAnim && currentTabTarget !== null) ? currentTabTarget : container.scrollLeft;
			const targetScroll = computeTabRevealScrollLeft(container, tabEl, baseScroll);
			if (targetScroll === null) return;

			if (Math.abs(targetScroll - container.scrollLeft) > 1) {
				if (animated) {
					smoothScrollTabsTo(container, targetScroll, 280, updateTabsMask);
				} else {
					if (currentTabAnim) {
						cancelAnimationFrame(currentTabAnim);
						currentTabAnim = null;
					}
					currentTabTarget = null;
					container.scrollLeft = targetScroll;
					tabsScrollLeftRef.current = targetScroll;
					if (didRestoreTabScrollRef.current) SESSION_STORE.tabsScrollLeft = targetScroll;
					updateTabsMask();
				}
			} else {
				updateTabsMask();
			}
		}, [updateTabsMask]);

		const restoreOrRevealTabScroll = useCallback(() => {
			const container = tabsRef.current;
			if (!container) return;
			if (didRestoreTabScrollRef.current) {
				if (pendingRevealTabRef.current && tabRefs.current[pendingRevealTabRef.current]) {
					const pendingId = pendingRevealTabRef.current;
					pendingRevealTabRef.current = null;
					scrollActiveTabIntoView(pendingId, true);
				}
				updateTabsMask();
				return;
			}
			// Wait until the tab strip has a measurable box before locking in initial scroll.
			if (container.clientWidth <= 0) return;
			currentTabTarget = null;
			const saved = SESSION_STORE.tabsScrollLeft;
			if (typeof saved === "number") {
				if (container.scrollWidth > container.clientWidth || state.sources.length > 0 || showMcpTab) {
					const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
					const restored = Math.max(0, Math.min(maxScroll, saved));
					container.scrollLeft = restored;
					tabsScrollLeftRef.current = restored;
					didRestoreTabScrollRef.current = true;
					updateTabsMask();
				}
				return;
			}
			if (tabRefs.current[activeTabId]) {
				didRestoreTabScrollRef.current = true;
				scrollActiveTabIntoView(activeTabId, false);
				tabsScrollLeftRef.current = container.scrollLeft;
				SESSION_STORE.tabsScrollLeft = container.scrollLeft;
				return;
			}
			updateTabsMask();
		}, [activeTabId, state.sources.length, showMcpTab, scrollActiveTabIntoView, updateTabsMask]);

		useSafeLayoutEffect(() => {
			updateTabsMask();
			const el = tabsRef.current;
			const onTabsResize = () => {
				if (!didRestoreTabScrollRef.current) restoreOrRevealTabScroll();
				else updateTabsMask();
			};
			const observer = el && typeof ResizeObserver === "function" ? new ResizeObserver(onTabsResize) : null;
			if (observer) observer.observe(el);
			window.addEventListener("resize", onTabsResize);
			return () => {
				observer?.disconnect();
				window.removeEventListener("resize", onTabsResize);
			};
		}, [updateTabsMask, restoreOrRevealTabScroll, state.sources, showMcpTab, activeTabId, view?.type]);

		useSafeLayoutEffect(() => {
			if (view?.type === "browse" || !view?.type) {
				updateTabsMask();
			}
		}, [view?.type, updateTabsMask]);

		useEffect(() => {
			if (prevTabIdRef.current !== activeTabId) {
				prevTabIdRef.current = activeTabId;
				if (tabRefs.current[activeTabId]) {
					pendingRevealTabRef.current = null;
					scrollActiveTabIntoView(activeTabId, true);
				} else {
					pendingRevealTabRef.current = activeTabId;
				}
			}
		}, [activeTabId, scrollActiveTabIntoView]);

		// Restore or initially reveal the active tab once on mount, and never
		// clobber the user's current tab scroll when `state.sources` refreshes
		// (e.g. entering ManagePage or background polling).
		useSafeLayoutEffect(() => {
			restoreOrRevealTabScroll();
		}, [restoreOrRevealTabScroll, state.sources]);

		useEffect(() => {
			const el = tabsRef.current;
			if (!el) return;
			const handler = () => {
				tabsScrollLeftRef.current = el.scrollLeft;
				if (didRestoreTabScrollRef.current) SESSION_STORE.tabsScrollLeft = el.scrollLeft;
			};
			el.addEventListener("scroll", handler, { passive: true });
			return () => el.removeEventListener("scroll", handler);
		}, []);

		useEffect(() => {
			return () => {
				if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
				if (!SESSION_STORE.panelUnmounting && didRestoreTabScrollRef.current) {
					const final = (currentTabAnim && currentTabTarget !== null)
						? currentTabTarget
						: tabsScrollLeftRef.current;
					SESSION_STORE.tabsScrollLeft = final;
				}
				if (currentTabAnim) {
					cancelAnimationFrame(currentTabAnim);
					currentTabAnim = null;
					currentTabTarget = null;
				}
			};
		}, []);

		// ────────────────────────────── Tab Long-Press Drag Reorder ──────────────────────────────
		const [dragState, setDragState] = useState(null);

		// Re-assert the mask whenever the drag state re-renders the tab bar.
		// The mask class now lives in React state, so it survives the className
		// swap to `is-dragging-mode` — imperative classList edits were being
		// wiped by React's className diff on every dragState change.
		// (`dragState` must be declared above this hook, not before updateTabsMask.)
		useSafeLayoutEffect(() => {
			updateTabsMask();
		}, [dragState?.active, updateTabsMask]);

		const dragLiveRef = useRef({
			active: false,
			isSnapping: false,
			sourceId: null,
			sourceName: "",
			fromIndex: -1,
			toIndex: -1,
			startX: 0,
			startY: 0,
			startScrollLeft: 0,
			lastClientX: 0,
			startOverlayX: 0,
			startOverlayY: 0,
			pointerOffsetX: 0,
			currentOverlayX: 0,
			currentOverlayY: 0,
			pointerId: null,
			baseSlots: [],
			draggedWidth: 0,
			draggedHeight: 0,
			slotSize: 0,
			scrollSpeed: 0,
			containerRect: null,
		});
		const longPressTimerRef = useRef(null);
		const autoScrollRafRef = useRef(null);
		const isLongPressTriggeredRef = useRef(false);
		const snapTimerRef = useRef(null);
		const snapFinishRef = useRef(null);
		const dragOverlayRef = useRef(null);

		const stopAutoScroll = useCallback(() => {
			if (autoScrollRafRef.current) {
				cancelAnimationFrame(autoScrollRafRef.current);
				autoScrollRafRef.current = null;
			}
		}, []);

		const updateDragPosition = useCallback((clientX) => {
			if (!dragLiveRef.current.active || dragLiveRef.current.isSnapping) return;
			const container = tabsRef.current;
			if (!container) return;

			const { pointerOffsetX, startOverlayY, fromIndex, baseSlots, draggedWidth } = dragLiveRef.current;
			const overlayX = clientX - pointerOffsetX;
			dragLiveRef.current.currentOverlayX = overlayX;

			const cRect = container.getBoundingClientRect();
			const curScroll = container.scrollLeft;

			// Visual center of dragged tab in container scroll content coordinate
			const contentCenter = (overlayX + (draggedWidth / 2)) - cRect.left + curScroll;
			let newIdx = fromIndex;
			let nearestDistance = Infinity;
			// Each candidate is where THIS tab's center would land after reordering,
			// not the original occupant's center. This keeps every insertion slot
			// reachable even when a short tab sits between two much wider tabs.
			// Frozen geometry also prevents animated neighbors feeding back on hit tests.
			for (const slot of baseSlots) {
				if (!slot) continue;
				const left = slot.offsetLeft + (slot.index > fromIndex ? slot.width - draggedWidth : 0);
				const distance = Math.abs(contentCenter - (left + draggedWidth / 2));
				if (distance < nearestDistance) {
					nearestDistance = distance;
					newIdx = slot.index;
				}
			}
			if (dragOverlayRef.current) {
				dragOverlayRef.current.style.transform = `translate3d(${overlayX}px, ${startOverlayY - 4}px, 0) scale(1.04)`;
			}
			// Pointer tracking stays off React's render path. Only crossing an
			// insertion boundary needs to render a new surrounding-tab preview.
			if (newIdx === dragLiveRef.current.toIndex) return;
			dragLiveRef.current.toIndex = newIdx;
			setDragState((prev) => prev ? {
				...prev,
				toIndex: newIdx,
				overlayX,
				overlayY: startOverlayY,
			} : null);
		}, []);

		const startAutoScroll = useCallback(() => {
			if (autoScrollRafRef.current) return;
			const step = () => {
				const container = tabsRef.current;
				const speed = dragLiveRef.current.scrollSpeed;
				if (!container || !dragLiveRef.current.active || dragLiveRef.current.isSnapping || Math.abs(speed) < 0.1) {
					autoScrollRafRef.current = null;
					return;
				}
				container.scrollLeft += speed;
				updateTabsMask();

				updateDragPosition(dragLiveRef.current.lastClientX);

				autoScrollRafRef.current = requestAnimationFrame(step);
			};
			autoScrollRafRef.current = requestAnimationFrame(step);
		}, [updateTabsMask, updateDragPosition]);

		const cancelOrResetDrag = useCallback(() => {
			if (longPressTimerRef.current) {
				clearTimeout(longPressTimerRef.current);
				longPressTimerRef.current = null;
			}
			stopAutoScroll();
			if (dragLiveRef.current.isSnapping && snapFinishRef.current) {
				snapFinishRef.current();
				return;
			}
			if (snapTimerRef.current) {
				clearTimeout(snapTimerRef.current);
				snapTimerRef.current = null;
			}
			snapFinishRef.current = null;

			const { pointerId } = dragLiveRef.current;
			const wasActive = dragLiveRef.current.active;
			dragLiveRef.current.active = false;
			dragLiveRef.current.isSnapping = false;
			dragLiveRef.current.pointerId = null;
			if (wasActive || pointerId !== null) {
				if (pointerId !== null) {
					try {
						const el = tabRefs.current[dragLiveRef.current.sourceId];
						if (el && typeof el.releasePointerCapture === "function") {
							el.releasePointerCapture(pointerId);
						}
					} catch {}
				}

				dragLiveRef.current.startX = 0;
				dragLiveRef.current.startY = 0;
				isLongPressTriggeredRef.current = false;
				setDragState(null);
				updateTabsMask();
			}
		}, [stopAutoScroll, updateTabsMask]);

		const handleTabPointerDown = useCallback((e, s, idx) => {
			if (e.button !== 0 || e.isPrimary === false) return;
			if (e.target && e.target.closest && e.target.closest(".cpm-tab-del-zone")) return;
			if (dragLiveRef.current.active || dragState) {
				cancelOrResetDrag();
			}
			if (!state.sources.some((item) => item.id !== s.id && tabRefs.current[item.id]?.isConnected)) return;

			const pointerId = e.pointerId;
			const clientX = e.clientX;
			const clientY = e.clientY;
			const targetEl = e.currentTarget;

			isLongPressTriggeredRef.current = false;
			if (snapTimerRef.current) {
				clearTimeout(snapTimerRef.current);
				snapTimerRef.current = null;
			}

			// Immediately initialize start coordinates and reset active state for clean subsequent drags
			dragLiveRef.current.startX = clientX;
			dragLiveRef.current.startY = clientY;
			dragLiveRef.current.lastClientX = clientX;
			dragLiveRef.current.pointerId = pointerId;
			dragLiveRef.current.sourceId = s.id;
			dragLiveRef.current.active = false;
			dragLiveRef.current.isSnapping = false;
			try { targetEl.setPointerCapture(pointerId); } catch {}

			if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
			longPressTimerRef.current = setTimeout(() => {
				longPressTimerRef.current = null;
				const cont = tabsRef.current;
				if (!cont || !targetEl.isConnected) return;
				if (currentTabAnim) cancelAnimationFrame(currentTabAnim);
				currentTabAnim = null;
				currentTabTarget = null;
				isLongPressTriggeredRef.current = true;
				if (targetEl && typeof targetEl.setPointerCapture === "function") {
					try { targetEl.setPointerCapture(pointerId); } catch {}
				}
				const cRect = cont.getBoundingClientRect();
				const tRect = targetEl.getBoundingClientRect();
				const curScroll = cont.scrollLeft;

				// Use one scroll-content coordinate system; offsetLeft may refer to
				// an ancestor outside this scroller. Hidden sources have no slot.
				const baseSlots = state.sources.map((item, mIdx) => {
					const el = tabRefs.current[item.id];
					if (!el || !el.isConnected || !el.getClientRects().length) return null;
					const rect = el.getBoundingClientRect();
					return {
						id: item.id,
						index: mIdx,
						offsetLeft: rect.left - cRect.left + curScroll,
						width: rect.width,
						height: rect.height || 30,
					};
				});

				const draggedSlot = baseSlots[idx];
				if (!draggedSlot) return;

				const startOverlayX = tRect.left;
				const startOverlayY = tRect.top;
				const pointerOffsetX = clientX - startOverlayX;
				const draggedWidth = draggedSlot.width;
				const draggedHeight = draggedSlot.height;
				const slotSize = draggedWidth + (parseFloat(getComputedStyle(cont).columnGap) || 0);

				dragLiveRef.current = {
					active: true,
					isSnapping: false,
					sourceId: s.id,
					sourceName: s.name,
					fromIndex: idx,
					toIndex: idx,
					startX: clientX,
					startY: clientY,
					startScrollLeft: curScroll,
					lastClientX: clientX,
					startOverlayX,
					startOverlayY,
					pointerOffsetX,
					currentOverlayX: startOverlayX,
					currentOverlayY: startOverlayY,
					pointerId,
					baseSlots,
					draggedWidth,
					draggedHeight,
					slotSize,
					scrollSpeed: 0,
					containerRect: cRect,
				};

				setDragState({
					active: true,
					isSnapping: false,
					sourceId: s.id,
					sourceName: s.name,
					fromIndex: idx,
					toIndex: idx,
					overlayX: startOverlayX,
					overlayY: startOverlayY,
					width: draggedWidth,
					height: draggedHeight,
					snapTargetX: startOverlayX,
					snapTargetY: startOverlayY,
				});
			}, 200);
		}, [state.sources, cancelOrResetDrag, dragState]);

		const handleTabPointerMove = useCallback((e) => {
			if (e.pointerId !== dragLiveRef.current.pointerId) return;
			if (longPressTimerRef.current && !dragLiveRef.current.active) {
				if (Math.hypot(e.clientX - dragLiveRef.current.startX, e.clientY - dragLiveRef.current.startY) > 8) {
					clearTimeout(longPressTimerRef.current);
					longPressTimerRef.current = null;
				}
				return;
			}
			if (!dragLiveRef.current.active || dragLiveRef.current.isSnapping) return;

			e.preventDefault();
			dragLiveRef.current.lastClientX = e.clientX;
			updateDragPosition(e.clientX);

			// Edge Auto-Scroll
			const cRect = dragLiveRef.current.containerRect;
			if (cRect) {
				if (e.clientX < cRect.left + 30) {
					dragLiveRef.current.scrollSpeed = -Math.min(10, Math.max(2, (cRect.left + 30 - e.clientX) * 0.3));
					startAutoScroll();
				} else if (e.clientX > cRect.right - 30) {
					dragLiveRef.current.scrollSpeed = Math.min(10, Math.max(2, (e.clientX - (cRect.right - 30)) * 0.3));
					startAutoScroll();
				} else {
					dragLiveRef.current.scrollSpeed = 0;
					stopAutoScroll();
				}
			}
		}, [startAutoScroll, stopAutoScroll, updateDragPosition]);

		const tabSelection = useRef(null);
		useSafeLayoutEffect(() => () => tabSelection.current?.abort(), [isDark, query, sortBy, filter]);
		const prepareMarketTab = useCallback((sourceId, catalog, signal) => {
			const pinned = SESSION_STORE.browseSortSnapshots[sourceId];
			const pinnedOrder = pinned?.filter === "all" && pinned.query === query && pinned.sortBy === sortBy;
			const installed = new Set(state.plugins.filter(plugin => plugin.sourceId !== sourceId || !pinnedOrder
				|| pinned.names.has(plugin.name)).map(plugin => plugin.name));
			const ranked = rankMarketRows(catalog, query, sortBy, plugin => installed.has(plugin.name));
			const screen = marketScreenRows(ranked, SESSION_STORE.scrollTops[sourceId]);
			return prepareCatalogScreen(sourceId, screen.map(resolveMarketplaceIcon), isDark, signal);
		}, [query, sortBy, state.plugins, resolveMarketplaceIcon, isDark]);
		const selectSourceTab = useCallback(async (sourceId) => {
			tabSelection.current?.abort();
			if (isMcpTab || showingUpdates || sourceId !== activeSourceId) {
				const fromView = SESSION_STORE.view;
				if (sourceId !== "skills-local" && typeof Image === "function"
					&& !showingUpdates && !installedFilterSources.has(sourceId)) {
					const controller = new AbortController();
					tabSelection.current = controller;
					const before = SESSION_STORE.rows?.[sourceId];
					const epoch = detailEpochRef.current[sourceId] || 0;
					const isCurrent = () => tabSelection.current === controller
						&& (!controller.signal.aborted || controller.signal.reason?.name === "TimeoutError")
						&& SESSION_STORE.view === fromView
						&& (detailEpochRef.current[sourceId] || 0) === epoch
						&& SESSION_STORE.state.sources.some(source => source.id === sourceId);
					try {
						let catalog = before;
						await withCatalogPreparation(async signal => {
							if (!Array.isArray(catalog)) {
								const body = await loadMarketSource(sourceId, signal);
								if (!isCurrent()) return;
								if (!Array.isArray(body?.plugins)) throw new Error("未收到插件列表");
								rememberCatalogArtworkPreview(sourceId, body.artworkPreview);
								catalog = body.plugins;
							}
							if (isCurrent()) await prepareMarketTab(sourceId, catalog, signal);
						}, controller);
						if (!isCurrent()) return;
						if (catalog !== before && SESSION_STORE.rows?.[sourceId] === before) {
							(SESSION_STORE.checkedCatalogs ||= new Set()).add(sourceId);
							setRows(previous => previous?.[sourceId] === before ? { ...previous, [sourceId]: catalog } : previous);
						}
					} catch (error) {
						if (isCurrent()) showToast("加载失败", error.message, { restart: false });
						return;
					} finally {
						if (tabSelection.current === controller) tabSelection.current = null;
					}
				}
				if (gridRef.current && view.type === "browse") {
					SESSION_STORE.scrollTops[activeSourceId] = gridRef.current.scrollTop;
				}
				setActiveSourceId(sourceId);
				return;
			}
			scrollActiveTabIntoView(sourceId, true);
			SESSION_STORE.scrollTops[sourceId] = 0;
			scrollContentToTop();
		}, [isMcpTab, activeSourceId, view.type, setActiveSourceId, scrollActiveTabIntoView, scrollContentToTop,
			showingUpdates, installedFilterSources, loadMarketSource, setRows, prepareMarketTab, showToast]);

		const handleTabPointerUp = useCallback((e, s) => {
			if (dragLiveRef.current.isSnapping) return;
			if (dragLiveRef.current.pointerId !== null && e?.pointerId !== dragLiveRef.current.pointerId) return;
			if (longPressTimerRef.current) {
				clearTimeout(longPressTimerRef.current);
				longPressTimerRef.current = null;
			}
			stopAutoScroll();

			const wasActive = dragLiveRef.current.active;
			if (wasActive && Number.isFinite(e?.clientX)) updateDragPosition(e.clientX);
			const { fromIndex, toIndex, pointerId, baseSlots, draggedWidth } = dragLiveRef.current;
			// Mark the handoff before releasing capture: lostpointercapture is a
			// cancellation only while tracking, never during the settle animation.
			if (wasActive) dragLiveRef.current.isSnapping = true;

			if (e && e.currentTarget && typeof e.currentTarget.releasePointerCapture === "function" && pointerId !== null) {
				try { e.currentTarget.releasePointerCapture(pointerId); } catch {}
			}

			if (wasActive) {
				const container = tabsRef.current;
				const cRect = container ? container.getBoundingClientRect() : { left: 0, top: 0 };
				const curScroll = container ? container.scrollLeft : 0;

				let snapX = dragLiveRef.current.currentOverlayX;
				let snapY = dragLiveRef.current.startOverlayY;

				if (baseSlots && baseSlots[toIndex]) {
					const targetSlot = baseSlots[toIndex];
					if (toIndex > fromIndex) {
						snapX = cRect.left + (targetSlot.offsetLeft - curScroll) + targetSlot.width - draggedWidth;
					} else {
						snapX = cRect.left + (targetSlot.offsetLeft - curScroll);
					}
				}

				setDragState((prev) => prev ? {
					...prev,
					isSnapping: true,
					snapTargetX: snapX,
					snapTargetY: snapY,
				} : null);

				snapFinishRef.current = () => {
					if (!dragLiveRef.current.isSnapping) return;
					clearTimeout(snapTimerRef.current);
					snapFinishRef.current = null;
					const currentSources = SESSION_STORE.state?.sources || state.sources;
					const currentFrom = currentSources.findIndex((item) => item.id === baseSlots[fromIndex]?.id);
					const currentTo = currentSources.findIndex((item) => item.id === baseSlots[toIndex]?.id);
					if (currentFrom !== currentTo && currentFrom >= 0 && currentTo >= 0) {
						const scrollEl = tabsRef.current;
						if (scrollEl && typeof scrollEl.scrollLeft === "number") {
							if (typeof tabsScrollLeftRef === "object" && tabsScrollLeftRef) tabsScrollLeftRef.current = scrollEl.scrollLeft;
							SESSION_STORE.tabsScrollLeft = scrollEl.scrollLeft;
						}
						const newSources = [...currentSources];
						const [moved] = newSources.splice(currentFrom, 1);
						newSources.splice(currentTo, 0, moved);
						setState((prev) => ({ ...prev, sources: newSources }));
						SESSION_STORE.state = { ...(SESSION_STORE.state || {}), sources: newSources };
						try {
							localStorage.setItem(STORAGE_KEY_STATE, JSON.stringify(SESSION_STORE.state));
						} catch {}
						api("/sources/reorder", {
							method: "POST",
							body: JSON.stringify({ sourceIds: newSources.map((item) => item.id) }),
						}).catch(() => {});
						showToast("标签排序已更新", `已将「${moved.name}」移至第 ${currentTo + 1} 位`, { restart: false });
					}
					dragLiveRef.current.active = false;
					dragLiveRef.current.isSnapping = false;
					dragLiveRef.current.pointerId = null;
					dragLiveRef.current.startX = 0;
					dragLiveRef.current.startY = 0;
					isLongPressTriggeredRef.current = false;
					setDragState(null);
					snapTimerRef.current = null;
					updateTabsMask();
				};
				// transitionend is the normal completion path; the timer handles
				// interrupted transitions and reduced-motion (which has no event).
				const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
				snapTimerRef.current = setTimeout(() => snapFinishRef.current?.(), reducedMotion ? 0 : 320);
				return;
			}

			if (!isLongPressTriggeredRef.current && s) selectSourceTab(s.id);
		}, [state.sources, selectSourceTab, setState, showToast, stopAutoScroll, updateTabsMask, updateDragPosition]);

		useEffect(() => {
			const handleWindowBlurOrCancel = () => {
				cancelOrResetDrag();
			};

			const handleGlobalPointerUp = (e) => {
				if ((dragLiveRef.current.active || longPressTimerRef.current) && !dragLiveRef.current.isSnapping) {
					handleTabPointerUp(e, null);
				}
			};

			window.addEventListener("blur", handleWindowBlurOrCancel);
			window.addEventListener("pointerup", handleGlobalPointerUp);
			window.addEventListener("pointercancel", handleWindowBlurOrCancel);
			document.addEventListener("visibilitychange", handleWindowBlurOrCancel);

			return () => {
				window.removeEventListener("blur", handleWindowBlurOrCancel);
				window.removeEventListener("pointerup", handleGlobalPointerUp);
				window.removeEventListener("pointercancel", handleWindowBlurOrCancel);
				document.removeEventListener("visibilitychange", handleWindowBlurOrCancel);
				if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
				if (autoScrollRafRef.current) cancelAnimationFrame(autoScrollRafRef.current);
			};
		}, [cancelOrResetDrag, handleTabPointerUp]);
		useEffect(() => () => {
			clearTimeout(snapTimerRef.current);
			snapFinishRef.current = null;
		}, []);

		const cleanError = formatHubError;

		// MCP is a separate surface; keep the source's list/detail view intact
		// underneath it so returning to that source resumes the same page.
		const isBrowse = mcpsOpen || !view || view.type === "browse" || view.type === "updates";
		const isSourceBrowse = isBrowse && !mcpsOpen && !showingUpdates;

		// Per-source Scroll restoration and wheel scroll suppression
		const onGridWheel = useCallback(() => {
			pluginHover.suspend();
			isScrollingRef.current = true;
			if (hoveredPreview) closePluginHover();

			if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
			scrollTimerRef.current = setTimeout(() => {
				isScrollingRef.current = false;
				if (pendingHoverRef.current) {
					triggerPendingHover();
				}
			}, 180);
		}, [hoveredPreview, triggerPendingHover]);

		const onGridScroll = useCallback((e) => {
			lastCatalogScrollRef.current = Date.now();
			pluginHover.suspend();
			isScrollingRef.current = true;
			if (hoveredPreview) closePluginHover();

			if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
			scrollTimerRef.current = setTimeout(() => {
				isScrollingRef.current = false;
				if (pendingHoverRef.current) {
					triggerPendingHover();
				}
			}, 180);

			updateGridMask();
			const waitingForCatalog = filter === "all" && pendingScrollTopRef.current?.type === "restore" && !Array.isArray(rows?.[activeSourceId]);
			if (e && e.target === gridRef.current && isSourceBrowse && !waitingForCatalog) {
				const top = e.target.scrollTop;
				if (!SESSION_STORE.scrollTops) SESSION_STORE.scrollTops = {};
				SESSION_STORE.scrollTops[activeSourceId] = top;
			}
		}, [isSourceBrowse, activeSourceId, filter, rows, hoveredPreview, updateGridMask, triggerPendingHover]);

		// Per-source scroll state.
		//
		// `pendingScrollTopRef` is the single source of truth for what the
		// grid should be scrolled to after the next commit:
		//   - { type: "restore" } — active source changed: back to the saved
		//     scrollTop for the source the user switched to.
		//   - { type: "reset", filter } — the current source switched
		//     between 全部插件 and 已安装: back to 0.
		//   - null               — nothing pending: installs, detail view
		//     open/close, plain re-renders leave scroll alone.
		//
		// The change detection uses dedicated last-* refs, NOT the pending
		// value: after the apply-step clears pending back to null, a fresh
		// unrelated re-render (e.g. the refreshState that follows an install)
		// must NOT re-detect "filter changed". Only genuine user-driven
		// changes set a new pending intent.
		//
		// Ref-based, so the apply-step only tracks the visible source surface
		// and source identity. The restore therefore never
		// fires spuriously on unrelated re-renders and never gets clobbered by
		// onGridScroll overwriting the store with a stale value.
		const pendingScrollTopRef = useRef(null);
		const lastActiveSourceRef = useRef(activeSourceId);
		const lastFilterRef = useRef(filter);
		const lastQueryRef = useRef(query);
		const prevIsBrowseRef = useRef(isSourceBrowse);
		const firstBrowseRenderRef = useRef(true);

		if (lastActiveSourceRef.current !== activeSourceId) {
			lastActiveSourceRef.current = activeSourceId;
			pendingScrollTopRef.current = { type: "restore" };
		}
		// The updates page has its own search and scroller. Keep the source's
		// last filter and query intact so returning requests a restore, not a reset.
		if (filter !== "updates" && filter !== lastFilterRef.current) {
			lastFilterRef.current = filter;
			// A tab switch can change the remembered filter for the newly
			// active source. That must NOT win over the restore intent that
			// was just set above — switching tabs should put you back where
			// you left that source, not at the top. So only set reset when
			// there is no restore already pending for this commit.
			if (pendingScrollTopRef.current?.type !== "restore") {
				pendingScrollTopRef.current = { type: "reset", filter };
			}
		}
		if (filter !== "updates" && lastQueryRef.current !== query) {
			lastQueryRef.current = query;
			pendingScrollTopRef.current = { type: "reset", filter };
		}
		// Details and MCP both unmount the source grid. Returning to either the
		// same source or another source must restore that source's saved position.
		if (isSourceBrowse && prevIsBrowseRef.current === false && !pendingScrollTopRef.current) {
			pendingScrollTopRef.current = { type: "restore" };
		}
		prevIsBrowseRef.current = isSourceBrowse;
		// A fresh panel mount can reuse a remembered source position. Management
		// round trips are handled by the source-surface transition above.
		if (firstBrowseRenderRef.current && isSourceBrowse && pendingScrollTopRef.current === null) {
			const saved = SESSION_STORE.scrollTops && SESSION_STORE.scrollTops[activeSourceId];
			if (typeof saved === "number") {
				pendingScrollTopRef.current = { type: "restore" };
			}
		}
		firstBrowseRenderRef.current = false;

		// `appliedScrollTopRef` records the position the layout effect just
		// applied (null = nothing pending). The rAF below re-asserts it once
		// after layout has fully settled, because the layout effect runs
		// synchronously after commit while the grid's content (installed
		// groups / market rows / late-loading avatars) may not be laid out
		// yet, and the browser clamps scrollTop when it exceeds the current
		// scrollHeight. Re-applying on the next frame makes the restore stick.
		//
		// NOTE: the apply layout effect deliberately depends on `isSourceBrowse`
		// and `activeSourceId` — a tab switch changes activeSourceId, and
		// that MUST trigger the restore. The change-detection (last-* refs)
		// above runs during render and only sets pending for genuine changes,
		// so a spurious re-render (install-triggered refreshState) won't
		// fire this.
		const appliedScrollTopRef = useRef(null);
		const hasSourceCatalog = filter !== "all" || Array.isArray(rows?.[activeSourceId]);
		useSafeLayoutEffect(() => {
			if (!isSourceBrowse || !gridRef.current) return;
			const pending = pendingScrollTopRef.current;
			if (!pending) return;
			if (pending.type === "reset" && pending.filter !== filter) return;
			const target = pending.type === "restore"
				? ((SESSION_STORE.scrollTops && SESSION_STORE.scrollTops[activeSourceId]) || 0)
				: 0;
			if (target && !hasSourceCatalog) return;
			// A scroll-to-top still animating from the source we are leaving
			// writes this shared container's scrollTop on every frame. It used
			// to stop itself by detecting that its container had been detached
			// — but the container now survives a source switch, so it would
			// keep dragging the new source to the old one's top (and each
			// intermediate value lands in that source's stored scrollTop).
			// Cancel it before restoring this source's own position.
			stopScrollTopAnim();
			// Capture sourceId so the follow-up rAF can re-validate against
			// this source's store value instead of a stale closure.
			appliedScrollTopRef.current = { sourceId: activeSourceId, target };
			gridRef.current.scrollTop = target;
			pendingScrollTopRef.current = null;
			updateGridMask();
		}, [isSourceBrowse, activeSourceId, filter, query, hasSourceCatalog, updateGridMask]);

		useEffect(() => {
			if (!isSourceBrowse) return;
			const applied = appliedScrollTopRef.current;
			if (applied === null) return;
			const { sourceId, target } = applied;
			const raf = requestAnimationFrame(() => {
				appliedScrollTopRef.current = null;
				// Only re-assert if the store still wants this position. If the
				// user scrolled elsewhere (wheel) or programmatically moved the
				// scroll to top (clicked the current tab / picked a filter) this
				// source's stored value differs, so skip — otherwise this would
				// undo the user's explicit scroll-to-top with a stale restore.
				if (gridRef.current && target > 0 && gridRef.current.scrollTop !== target) {
					const still = SESSION_STORE.scrollTops && SESSION_STORE.scrollTops[sourceId];
					if (still === target) {
						gridRef.current.scrollTop = target;
						updateGridMask();
					}
				}
			});
			return () => cancelAnimationFrame(raf);
		}, [isSourceBrowse, activeSourceId, filter, query, hasSourceCatalog, updateGridMask]);

		useEffect(() => {
			const onDocClick = (e) => {
				if (!e.target.closest(".cpm-filter") && !e.target.closest(".cpm-sort") && !e.target.closest(".cpm-add-btn") && !e.target.closest(".cpm-menu-pop")) {
					setOpenTopMenu(null);
				}
			};
			const onKeyDown = (e) => {
				if (e.key === "Escape") {
					topMenuTrigger.current?.focus?.();
					setOpenTopMenu(null);
				}
			};
			if (openTopMenu) {
				document.addEventListener("mousedown", onDocClick);
				document.addEventListener("keydown", onKeyDown);
				return () => {
					document.removeEventListener("mousedown", onDocClick);
					document.removeEventListener("keydown", onKeyDown);
				};
			}
		}, [openTopMenu]);

		useEffect(() => {
			setOpenTopMenu(null);
		}, [activeSourceId, mcpsOpen, view.type]);

		const loadMarket = useCallback(async (sourceId) => {
			if (!sourceId) return;
			const previous = SESSION_STORE.rows?.[sourceId];
			const epoch = detailEpochRef.current[sourceId] || 0;
			if (!previous) setLoadingSourceId(sourceId);
			try {
				const body = await loadMarketSource(sourceId);
				if ((detailEpochRef.current[sourceId] || 0) !== epoch) return;
				rememberCatalogArtworkPreview(sourceId, body.artworkPreview);
				const plugins = body.plugins || [];
				setRows(prev => prev?.[sourceId] !== previous || previous === plugins
					? prev : { ...prev, [sourceId]: plugins });
			} catch (e) {
				if ((detailEpochRef.current[sourceId] || 0) !== epoch) return;
				SESSION_STORE.checkedCatalogs?.delete(sourceId);
				if (!previous) showToast("加载失败", e.message, { restart: false });
			} finally {
				setLoadingSourceId(current => current === sourceId ? null : current);
			}
		}, [showToast, setRows, loadMarketSource]);

		useEffect(() => {
			if (!activeSourceId || activeSourceId === "skills-local") return;
			const checked = SESSION_STORE.checkedCatalogs ||= new Set();
			if (checked.has(activeSourceId)) return;
			checked.add(activeSourceId);
			void loadMarket(activeSourceId);
		}, [activeSourceId, loadMarket]);

		const currentSourceInstalledNames = useMemo(() => new Set((state.plugins || []).filter((p) => p.sourceId === activeSourceId).map((p) => p.name)), [state.plugins, activeSourceId]);
		const crossSourceInstalledNames = useMemo(() => new Set((state.plugins || []).filter(p => p.sourceId !== activeSourceId).map(p => p.name)), [state.plugins, activeSourceId]);
		// Each source retains its browsing order for this Hub session, including
		// tab navigation and panel remounts. Filtering or sorting takes a new
		// snapshot — derived here, committed below, so a render that React
		// discards leaves the session store untouched.
		const sortInstalledSnapshots = SESSION_STORE.browseSortSnapshots;
		const sortInstalledNames = useMemo(() => {
			const saved = sortInstalledSnapshots && sortInstalledSnapshots[activeSourceId];
			if (!saved || saved.filter !== filter || saved.query !== query || saved.sortBy !== sortBy) {
				return currentSourceInstalledNames;
			}
			// The captured order only ever loses names, never gains them: an
			// uninstall has to release the plugin's pinned slot at once (it drops
			// back into the current order like any other row), while an install
			// must still leave the list alone until the order is re-snapshotted.
			if (![...saved.names].some((n) => !currentSourceInstalledNames.has(n))) return saved.names;
			return new Set([...saved.names].filter((n) => currentSourceInstalledNames.has(n)));
		}, [sortInstalledSnapshots, activeSourceId, filter, query, sortBy, currentSourceInstalledNames]);
		// Only a new browsing order (or a tab switch) re-captures what is
		// installed. A plain install must leave the remembered order alone, so
		// the pruned set is never written back.
		useEffect(() => {
			if (filter === "updates") return;
			if (!SESSION_STORE.browseSortSnapshots) SESSION_STORE.browseSortSnapshots = Object.create(null);
			const saved = SESSION_STORE.browseSortSnapshots[activeSourceId];
			if (saved && saved.filter === filter && saved.query === query && saved.sortBy === sortBy) return;
			SESSION_STORE.browseSortSnapshots[activeSourceId] = { filter, query, sortBy, names: currentSourceInstalledNames };
		}, [activeSourceId, filter, query, sortBy, currentSourceInstalledNames]);
		const installedNames = useMemo(() => new Set(state.plugins.map((p) => p.name)), [state.plugins]);
		const totalInstalledCount = Array.isArray(state?.plugins) ? state.plugins.length : 0;
		const currentSourcePlugins = useMemo(() => (rows && rows[activeSourceId]) || [], [rows, activeSourceId]);
		const totalSourcePluginsCount = currentSourcePlugins.length;

		// Grouped installed plugins and available updates across all sources. The active source's
		// installed plugins pin to the top of the manage view (mirroring the
		// browse view, where the active source is also foregrounded); the
		// remaining sources keep their stored order in `state.sources`.
		const installedSourceGroups = useMemo(() => {
			if (filter === "all") return [];

			const orderedSources = state.sources || [];
			const activeFirstSources = activeSourceId
				? [
					...orderedSources.filter((s) => s && s.id === activeSourceId),
					...orderedSources.filter((s) => s && s.id !== activeSourceId),
				]
				: orderedSources;

			const groups = [];

			for (const src of activeFirstSources) {
				let srcInstalled = state.plugins.filter((p) => p.sourceId === src.id && (filter === "installed" || availableUpdates.has(p.name)));
				if (srcInstalled.length === 0) continue; // If 0 installed, do NOT display this section!

				// Enrich each installed plugin record with market metadata if present
				srcInstalled = srcInstalled.map((p) => {
					const marketRow = (rows && rows[src.id]) ? rows[src.id].find((r) => r.name === p.name) : null;
					return marketRow ? { ...marketRow, ...p } : p;
				});

				// Search query filter
				if (query.trim()) {
					srcInstalled = srcInstalled
						.map((p) => ({ plugin: p, score: calcSearchScore(query, p) }))
						.filter((r) => r.score > 0)
						.sort((a, b) => b.score - a.score)
						.map((r) => r.plugin);
				}

				if (srcInstalled.length === 0) continue;

				// Sorting
				if (sortBy === "name-asc") {
					srcInstalled = [...srcInstalled].sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name));
				} else if (sortBy === "name-desc") {
					srcInstalled = [...srcInstalled].sort((a, b) => (b.displayName || b.name).localeCompare(a.displayName || a.name));
				}

				groups.push({
					source: src,
					plugins: srcInstalled,
				});
			}

			return groups;
		}, [filter, state.sources, state.plugins, activeSourceId, rows, query, sortBy, availableUpdates]);

		useEffect(() => {
			if (!view || view.type !== "detail" || !view.plugin) {
				setDetail(null);
				return;
			}
			const cacheKey = `${view.sourceId}:${view.plugin.name}`;
			const cached = detailCacheRef.current[cacheKey];
			if (cached && ((cached.skills && cached.skills.length > 0) || (cached.detail && cached.detail.skills && cached.detail.skills.length > 0))) {
				setDetail(cached);
				return;
			}
			// Set initial detail immediately from view.plugin so there is 0ms delay / no blank loading screen
			setDetail(view.plugin);
			let alive = true;
			const epoch = detailEpochRef.current[view.sourceId] || 0;
			api("/plugins/" + encodeURIComponent(view.sourceId) + "/" + encodeURIComponent(view.plugin.name))
				.then((body) => {
					if ((detailEpochRef.current[view.sourceId] || 0) !== epoch) return;
					if (body && body.plugin) {
						acceptChecks?.(body.updateChecks);
						const fetchedDetail = body.plugin.detail || body.plugin;
						const merged = {
							...view.plugin,
							...body.plugin,
							detail: fetchedDetail,
							skills: (fetchedDetail && Array.isArray(fetchedDetail.skills) && fetchedDetail.skills.length > 0)
								? fetchedDetail.skills
								: (view.plugin.detail?.skills || view.plugin.skills || []),
							agents: (fetchedDetail && Array.isArray(fetchedDetail.agents) && fetchedDetail.agents.length > 0)
								? fetchedDetail.agents
								: (view.plugin.detail?.agents || view.plugin.agents || []),
							connectors: (fetchedDetail && Array.isArray(fetchedDetail.connectors) && fetchedDetail.connectors.length > 0)
								? fetchedDetail.connectors
								: (view.plugin.detail?.connectors || view.plugin.connectors || []),
							hooks: (fetchedDetail && Array.isArray(fetchedDetail.hooks) && fetchedDetail.hooks.length > 0)
								? fetchedDetail.hooks
								: (view.plugin.detail?.hooks || view.plugin.hooks || []),
							prompts: (fetchedDetail && Array.isArray(fetchedDetail.prompts) && fetchedDetail.prompts.length > 0)
								? fetchedDetail.prompts
								: (view.plugin.detail?.prompts || view.plugin.prompts || []),
						};
						if (merged.skills.length > 0 || merged.agents.length > 0) {
							detailCacheRef.current[cacheKey] = merged;
						}
						if (alive) setDetail(merged);
					}
				})
				.catch(() => {
					if (alive && (detailEpochRef.current[view.sourceId] || 0) === epoch) setDetail(view.plugin);
				});
			return () => { alive = false; };
		}, [view]);

		useDialogEscape(!!(installFor || addDialog || confirmRemoveSource || mcpDialog), () => {
			if (installFor && !installDialogBusyRef.current) setInstallFor(null);
			if (addDialog && !addDialogBusyRef.current) setAddDialog(false);
			if (confirmRemoveSource && !busy) setConfirmRemoveSource(null);
			if (mcpDialog) {
				setMcpDialog(false);
				setEditMcp(null);
				setEditMcpOwner(null);
			}
		});

		const cleanupRemovedSource = (removedId) => {
			invalidateSourceDetailCache(removedId);
			forgetCatalogArtwork(removedId);
			setOtherArtwork(previous => {
				if (!previous.has(removedId)) return previous;
				const remaining = new Map(previous);
				remaining.delete(removedId);
				return remaining;
			});
			const currentSources = SESSION_STORE.state?.sources || state.sources;
			const remainingSources = currentSources.filter((s) => s && s.id !== removedId);
			ensureActiveSource(remainingSources);
			const remainingFilters = new Set(SESSION_STORE.installedFilterSources);
			if (remainingFilters.delete(removedId)) setInstalledFilterSources(remainingFilters);
			for (const mapKey of ["sourceViews", "scrollTops", "browseSortSnapshots"]) {
				if (SESSION_STORE[mapKey]) delete SESSION_STORE[mapKey][removedId];
			}
			if (SESSION_STORE.checkedCatalogs) SESSION_STORE.checkedCatalogs.delete(removedId);
			addedGitSourceIds.current.delete(removedId);
			if (tabRefs?.current) delete tabRefs.current[removedId];
			setRows((prev) => omitSourceKey(prev, removedId));
			syncCachedStore("rows", STORAGE_KEY_ROWS, rows, (prev) => omitSourceKey(prev, removedId));
			setState((prev) => stripDeletedSource(prev, removedId));
			syncCachedStore("state", STORAGE_KEY_STATE, state, (prev) => stripDeletedSource(prev, removedId));
			const nextVisible = remainingSources.filter((s) => s.id !== "local" || hasLocalPlugins);
			return nextVisible[0]?.id || "";
		};

		const deleteLocalPlugin = async (plugin) => {
			if (!plugin?.name) return;
			try {
				const result = await api("/plugins/local/" + encodeURIComponent(plugin.name), { method: "DELETE" });
				if (result?.ok === false) {
					await refreshState();
					showToast("删除失败", result.error || "删除未能完成，请稍后重试", { restart: false });
					return;
				}
				const localName = state.sources.find((s) => s.id === "local")?.name || "Local Plugins";
				if (result?.sourceRemoved) {
					const nextSourceId = cleanupRemovedSource("local");
					showToast("已删除本地插件", `已删除「${plugin.displayName || plugin.name}」，空的「${localName}」标签页已自动移除`, { restart: false });
					setView({ type: "browse", sourceId: nextSourceId });
					try { await refreshState(); } catch {}
					return;
				}
				invalidateSourceDetailCache("local");
				const nextLocalPlugins = Array.isArray(result?.plugins)
					? result.plugins
					: ((SESSION_STORE.rows?.local || rows?.local || []).filter((p) => p?.name !== plugin.name));
				const nextCount = typeof result?.remainingCount === "number" ? result.remainingCount : nextLocalPlugins.length;
				const updateLocalRows = (prev) => ({ ...(prev || {}), local: nextLocalPlugins });
				const updateLocalCount = (prev) => {
					if (!prev || !Array.isArray(prev.sources)) return prev;
					return {
						...prev,
						sources: prev.sources.map((s) => (s && s.id === "local" ? { ...s, pluginCount: nextCount } : s)),
					};
				};
				setRows(updateLocalRows);
				syncCachedStore("rows", STORAGE_KEY_ROWS, rows, updateLocalRows);
				setState(updateLocalCount);
				syncCachedStore("state", STORAGE_KEY_STATE, state, updateLocalCount);
				showToast("已删除本地插件", `已从「${localName}」列表中移除「${plugin.displayName || plugin.name}」`, { restart: false });
				setView({ type: "browse", sourceId: "local" });
				try { await refreshState(); } catch {}
			} catch (e) {
				showToast("删除失败", cleanError(e), { restart: false });
			}
		};

		const removePlugin = async (pluginName) => {
			try {
				const result = await api("/plugins/" + encodeURIComponent(pluginName), { method: "DELETE" });
				if (result?.ok === false) {
					await refreshState();
					showToast("卸载失败", result.error || "卸载未能完成，请稍后重试", { restart: false });
					return;
				}
				clearMcpToolsCache((k) => k.startsWith(`${pluginName}::`));
				void showApplicationToast(showToast, result, "已卸载插件", "插件副本与技能注册已实时移除并生效。");
				setView({ type: "browse", sourceId: activeSourceId });
				await refreshState();
				onInstalled();
			} catch (e) {
				showToast("卸载失败", e.message, { restart: false });
			}
		};

		// Upgraded smart fuzzy search, filter, and sort
		const visible = useMemo(() => rankMarketRows(currentSourcePlugins, query, sortBy,
			plugin => sortInstalledNames.has(plugin.name) || crossSourceInstalledNames.has(plugin.name)),
		[currentSourcePlugins, query, sortBy, sortInstalledNames, crossSourceInstalledNames]);

		const marketGridOpen = isSourceBrowse && filter === "all" && activeSourceId !== "skills-local";
		const browseGridOpen = marketGridOpen || (isSourceBrowse && activeSourceId === "skills-local");
		const pagedMarket = marketGridOpen && visible.length >= MARKET_PAGE_THRESHOLD;
		useMarketGridResize(gridRef, activeSourceId, marketGridOpen);
		const currentDetailPlugin = detail || (view && view.type === "detail" ? view.plugin : null);
		const manageRecord = view.type === "manage" ? state.plugins.find(r => r.name === view.pluginName) : null;
		const artworkDetailKey = view.type === "detail" ? currentDetailPlugin : manageRecord?.name;
		const { icons: sourceArtwork, localReady, ready: artworkComplete, pending: artworkPending, fallbackNames, updatedAt: artworkUpdatedAt } = useCatalogArtwork(activeSourceId, rows?.[activeSourceId], lastCatalogScrollRef, artworkDetailKey);
		const [artworkRefreshes, setArtworkRefreshes] = useState(() => new Map());
		const artworkRefresh = artworkRefreshes.get(activeSourceId);
		const refreshedArtwork = artworkComplete && artworkRefresh?.pending && artworkUpdatedAt > artworkRefresh.after ? artworkUpdatedAt : null;
		useSafeLayoutEffect(() => {
			if (refreshedArtwork === null) return;
			forgetPreparedCatalogScreen(activeSourceId);
			setArtworkRefreshes(previous => new Map(previous).set(activeSourceId, { acceptedAt: refreshedArtwork }));
		}, [activeSourceId, refreshedArtwork]);
		const preparedIcons = refreshedArtwork === null ? readPreparedCatalogScreen(activeSourceId, isDark) : undefined;
		const catalogKey = JSON.stringify([activeSourceId, isDark, refreshedArtwork ?? artworkRefresh?.acceptedAt]);
		const presentation = useMemo(() => ({ catalogKey }), [marketGridOpen, catalogKey]);
		const displayedIcons = useMemo(() => new Map(), [catalogKey, filter]);
		const [otherArtwork, setOtherArtwork] = useState(() => new Map());
		const rememberOtherArtwork = useCallback((id, icons) => {
			setOtherArtwork(previous => {
				if (previous.get(id) === icons) return previous;
				const recent = new Map(previous);
				recent.delete(id);
				if (recent.size >= 12) recent.delete(recent.keys().next().value);
				return recent.set(id, icons);
			});
		}, []);
		const relatedSources = new Set(isBrowse && filter !== "all" && !mcpsOpen ? installedSourceGroups.map(group => group.source.id) : []);
		if (!mcpsOpen && view.type === "manage" && manageRecord?.sourceId) relatedSources.add(manageRecord.sourceId);
		relatedSources.delete(activeSourceId);
		relatedSources.delete("skills-local");
		const artworkBySource = useMemo(() => new Map(state.sources.map(({ id }) => [id, id === activeSourceId ? sourceArtwork
			: catalogArtwork.get(id)?.icons || otherArtwork.get(id) || readCatalogArtworkSeed(id)?.icons])), [state.sources, activeSourceId, sourceArtwork, otherArtwork]);
		const artworkFor = (plugin) => artworkBySource.get(plugin?.sourceId || activeSourceId)?.[plugin?.name];
		const iconFor = (plugin) => {
			if (!plugin) return undefined;
			const listed = rows?.[plugin.sourceId || activeSourceId]?.find(row => row.name === plugin.name);
			return resolveMarketplaceIcon(listed || plugin);
		};
		useEffect(() => {
			if (marketGridOpen && sourceArtwork && artworkUpdatedAt && visible.length && !query.trim() && sortBy === "default") {
				saveCatalogArtworkHead(activeSourceId, sourceArtwork, marketScreenRows(visible), artworkUpdatedAt, artworkPending);
			}
		}, [marketGridOpen, artworkPending, artworkUpdatedAt, activeSourceId, sourceArtwork, visible, query, sortBy]);

		const refresh = async () => {
			if (isRefreshing) return;
			if (mcpsOpen) return refreshMcpView();
			const refreshSourceId = activeSourceId;
			const artworkBefore = Math.max(catalogArtwork.get(refreshSourceId)?.updatedAt || 0,
				readCatalogArtworkSeed(refreshSourceId)?.updatedAt || 0);
			setIsRefreshing(true);
			if (detailEpochRef.current) {
				const seen = new Set(Object.keys(detailEpochRef.current));
				if (refreshSourceId) seen.add(refreshSourceId);
				for (const s of (state?.sources || [])) {
					if (s?.id) seen.add(s.id);
				}
				for (const id of seen) detailEpochRef.current[id] = (detailEpochRef.current[id] || 0) + 1;
			}
			if (detailCacheRef.current) detailCacheRef.current = {};
			try {
				if (!refreshSourceId) {
					await refreshState();
					return;
				}
				if (refreshSourceId === "skills-local") {
					const body = await api("/skills/refresh", { method: "POST" });
					setRows(prev => ({ ...(prev || {}), "skills-local": body.skills || [] }));
					await refreshState();
					showToast("已刷新", "Skills 列表已更新", { restart: false });
					return;
				}
				const installedSources = new Set(state.plugins.map((plugin) => plugin.sourceId));
				const targets = new Set([refreshSourceId]);
				for (const source of state.sources) {
					if (!source.virtual && installedSources.has(source.id)) targets.add(source.id);
				}
				const epochs = new Map(Array.from(targets, (id) => [id, detailEpochRef.current[id] || 0]));
				const results = await runWithConcurrency([...targets], 3, async (id) => {
					try {
						const body = await refreshMarketSource(id, id === refreshSourceId);
					acceptChecks?.(body?.updateChecks);
						if (body?.ok === false || !Array.isArray(body?.plugins)) throw new Error(body?.error || "未收到插件列表");
						return { id, plugins: body.plugins };
					} catch (error) {
						return { id, error };
					}
				});
				if (browseUnmountedRef.current) return;
				const current = results.filter(({ id }) => (detailEpochRef.current[id] || 0) === epochs.get(id));
				const loaded = current.filter((result) => !result.error);
				if (loaded.length) {
					if (loaded.some(({ id }) => id === refreshSourceId)) {
						setArtworkRefreshes(previous => new Map(previous).set(refreshSourceId, {
							acceptedAt: previous.get(refreshSourceId)?.acceptedAt, after: artworkBefore, pending: true,
						}));
					}
					const catalogs = Object.fromEntries(loaded.map(({ id, plugins }) => [id, plugins]));
					setRows((prev) => ({ ...prev, ...catalogs }));
				}
				const failures = current.filter((result) => result.error);
				if (failures.length) {
					if (state.updateChecks) void api("/updates").then(acceptChecks).catch(() => {});
					const title = loaded.length ? "部分来源刷新失败" : "刷新失败";
					const message = failures.length === 1 ? failures[0].error.message : `${failures.length} 个插件来源未能刷新`;
					showToast(title, message, { restart: false });
				} else if (loaded.length) {
					showToast("已刷新", "市场清单已更新", { restart: false });
				}
			} catch (e) {
				showToast("刷新失败", e.message, { restart: false });
			} finally {
				setIsRefreshing(false);
			}
		};

			const removeUploadedSkill = async (skill) => {
				if (skillBusy) return;
				setSkillBusy(skill.id);
				try {
					const body = await api("/skills/uninstall", { method: "POST", body: JSON.stringify({ name: skill.name }) });
					setRows(prev => ({ ...(prev || {}), "skills-local": body.skills || [] }));
					setView({ type: "browse", sourceId: "skills-local" });
					showToast("Skill 已卸载", skill.name, { restart: false });
				} catch (e) { showToast("卸载失败", e.message, { restart: false }); }
				finally { setSkillBusy(null); }
			};

			const toggleSkill = async (skill, enabled) => {
			if (skillBusy) return;
			setSkillBusy(skill.id);
			const prevSkills = rows?.["skills-local"];
			if (Array.isArray(prevSkills)) {
				setRows(prev => ({ ...(prev || {}), "skills-local": prevSkills.map(s => s && s.id === skill.id ? { ...s, enabled } : s) }));
			}
			try {
					const body = await api("/skills/toggle", { method: "POST", body: JSON.stringify({ id: skill.id, enabled }) });
				setRows(prev => ({ ...(prev || {}), "skills-local": body.skills || [] }));
					showToast(enabled ? "Skill 已开启" : "Skill 已关闭", skill.name, { restart: false });
			} catch (e) {
				if (Array.isArray(prevSkills)) {
					setRows(prev => ({ ...(prev || {}), "skills-local": prevSkills }));
				}
				showToast("操作失败", e.message, { restart: false });
			}
			finally { setSkillBusy(null); }
		};

		const doInstall = async () => {
			const target = installFor;
			if (!target) return;
			const key = String(target.name || "").toLowerCase();
			if (installingNamesRef.current.has(key)) return;
			installingNamesRef.current.add(key);
			setInstallingNames((prev) => { const next = new Set(prev); next.add(key); return next; });
			try {
				const result = await api("/plugins/install", {
					method: "POST",
					body: JSON.stringify({
						sourceId: target.sourceId,
						pluginName: target.name,
					}),
				});
				const parts = [];
				if (result.skills && result.skills.length) parts.push(`${result.skills.length} 个技能`);
				if (result.subagents && result.subagents.length) parts.push(`${result.subagents.length} 个子代理`);
				else if (result.converted && result.converted.length) parts.push(`${result.converted.length} 个子代理`);
				if (result.connectors && result.connectors.length) parts.push(`${result.connectors.length} 个 MCP 服务`);
				const summary = parts.length ? `${parts.join("、")}已就绪。` : "插件已安装就绪。";
				void showApplicationToast(showToast, result, "安装完成", summary);
				setInstallFor((cur) => (cur && cur.name === target.name && cur.sourceId === target.sourceId ? null : cur));
				await refreshState();
				onInstalled();
			} catch (e) {
				showToast("安装失败", e.message, { restart: false });
			} finally {
				installingNamesRef.current.delete(key);
				setInstallingNames((prev) => { if (!prev.has(key)) return prev; const next = new Set(prev); next.delete(key); return next; });
			}
		};

		const closeManage = () => {
			// A removal can finish after the user has switched to another tab.
			if (SESSION_STORE.view !== view) return;
			setView(view.returnView || { type: "browse", sourceId: activeSourceId });
		};
		const openPlugin = useCallback((plugin) => {
			closePluginHover();
			if (isSourceBrowse && gridRef.current) {
				if (!SESSION_STORE.scrollTops) SESSION_STORE.scrollTops = {};
				SESSION_STORE.scrollTops[activeSourceId] = gridRef.current.scrollTop;
			}
			const record = installedByName.get(plugin.name);
			if (record) openManage(record, showingUpdates ? view : undefined);
			else setView({ type: "detail", sourceId: activeSourceId, plugin });
		}, [activeSourceId, installedByName, openManage, setView, closePluginHover, isSourceBrowse, showingUpdates, view]);
		const onMarketHover = useCallback((event, plugin) => handleCardMouseEnter(plugin, event.currentTarget, {
			x: event.clientX, y: event.clientY, buttons: event.buttons,
		}), [handleCardMouseEnter]);
		const onMarketLeave = useCallback((_event, plugin) => handleCardMouseLeave(plugin), [handleCardMouseLeave]);
		const onMarketOpen = useCallback((_event, plugin) => openPlugin(plugin), [openPlugin]);
		const onMarketManage = useCallback((event, plugin) => { event.stopPropagation(); openPlugin(plugin); }, [openPlugin]);
		const onMarketInstall = useCallback((event, plugin) => {
			event.stopPropagation();
			closePluginHover();
			if (!installDialogBusyRef.current && !installingNamesRef.current.has(plugin.name.toLowerCase())) setInstallFor(plugin);
		}, [closePluginHover]);
		const marketCards = useMemo(() => marketGridOpen ? renderMarketCards(visible, (plugin, index) => {
			const installKey = plugin.name.toLowerCase();
			const hasPreview = sourceArtwork?.[plugin.name] || fallbackNames.has(plugin.name);
			const unresolved = artworkPending === true ? !localReady : artworkPending?.has?.(plugin.name);
			const prepared = preparedIcons?.get(plugin.name);
			const preparedIcon = prepared?.key === catalogIconIdentity(plugin) ? prepared.src : undefined;
			const wait = preparedIcon === undefined && !hasPreview && unresolved;
			return h(MarketplaceCard, {
				key: "plugin:" + plugin.id,
				plugin,
				marketplaceIndex: index,
				catalog: true,
				paged: pagedMarket,
				iconPlugin: resolveMarketplaceIcon(plugin),
				artwork: sourceArtwork?.[plugin.name],
				artworkPending: wait,
				presentation: wait ? null : presentation,
				displayedIcons,
				preparedIcon,
				eagerIcon: index < MARKET_OPENING_CARDS || !!preparedIcon,
				installed: installedNames.has(plugin.name),
				installing: installingNames.has(installKey),
				isDark,
				onMouseEnter: onMarketHover,
				onMouseLeave: onMarketLeave,
				onClick: onMarketOpen,
				onManage: onMarketManage,
				onInstall: onMarketInstall,
			});
		}) : null, [marketGridOpen, pagedMarket, visible, sourceArtwork, artworkPending, fallbackNames, localReady, presentation, displayedIcons, preparedIcons, resolveMarketplaceIcon, installedNames, installingNames, isDark, onMarketHover, onMarketLeave, onMarketOpen, onMarketManage, onMarketInstall]);
		const updateInstalledPlugin = async (name) => {
			const pending = updatingPluginsRef.current;
			if (pending.has(name)) return;
			closePluginHover();
			pending.add(name);
			setUpdatingPlugins(new Set(pending));
			try {
				await performPluginUpdate(name, refreshState, showToast, patchPluginInState);
			} finally {
				pending.delete(name);
				if (!browseUnmountedRef.current) setUpdatingPlugins(new Set(pending));
			}
		};

		const renderTopMenu = (kind, title, trigger, items, select, selected) => {
			const open = openTopMenu === kind;
			const notice = kind === "filter" && hasNewUpdates;
			const buttonClass = kind === "add" ? "cpm-add-btn" : "cpm-" + kind;
			return h("div", { className: "cpm-top-menu-anchor" },
				h("button", {
					type: "button",
					className: buttonClass + (open ? " open" : "") + (notice ? " has-new-updates" : ""),
					"aria-expanded": open,
					"aria-label": notice ? `${filterLabel}，有新更新` : kind === "add" ? title : undefined,
					onClick: (event) => {
						topMenuTrigger.current = event?.currentTarget;
						setOpenTopMenu(open ? null : kind);
					},
				}, trigger, h("span", { className: "cpm-filter-chevron" }, h(IconArrow))),
				open && h("div", { className: `cpm-menu-pop cpm-${kind}-menu`, role: "group", "aria-label": title },
					items.filter(Boolean).map(({ id, label, count }) => {
						const updates = id === "updates";
						return h("button", {
							key: id, type: "button",
							className: "cpm-menu-item" + (updates ? " cpm-updates-menu-item" : "") + (updates && notice ? " is-unread" : ""),
							"aria-pressed": selected == null ? undefined : selected === id,
							"aria-label": count == null ? undefined : `${label} (${count})`,
							"aria-description": updates && notice ? "有新更新" : undefined,
							onClick: () => {
								setOpenTopMenu(null);
								topMenuTrigger.current?.focus?.();
								select(id);
							},
						}, h(TopMenuIcon, { kind: id }), label,
							count != null && h("span", {
								className: updates ? "cpm-updates-count" + (count >= 10 ? " is-multidigit" : "") : "cpm-filter-count",
							}, updates ? h("span", { className: "cpm-badge-num" }, count) : count));
					}),
				),
			);
		};

		return h("div", { className: "cpm-main" },
			[...relatedSources].map(sourceId => h(CatalogArtworkSubscription, {
				key: sourceId, sourceId, rows: rows?.[sourceId], lastScroll: lastCatalogScrollRef, onChange: rememberOtherArtwork,
			})),
			// Top bar matching Claude official: Row 1 (Full width search) & Row 2 (Tabs on Left + Filter & Sort on Right)
			h("div", { className: "cpm-topbar" },
				h("div", { className: "cpm-topbar-row1" },
					h("div", { className: "cpm-search" },
						h(IconSearch),
						h("input", {
							placeholder: mcpsOpen ? "Search MCP..." : "Search plugins...",
							value: mcpsOpen ? mcpQuery : query,
							onChange: (e) => (mcpsOpen ? setMcpQuery : setQuery)(e.target.value),
						}),
						h(ClearBtn, { value: mcpsOpen ? mcpQuery : query, onClear: () => (mcpsOpen ? setMcpQuery : setQuery)("") }),
					),
				),
				h("div", { className: "cpm-topbar-row2" },
					h("div", {
						ref: tabsRef,
						className: "cpm-topbar-left" + (dragState?.active ? " is-dragging-mode" : "") + tabsMaskClass,
						onScroll: updateTabsMask,
					},
						// MCP is a fixed entry pinned ahead of the source tabs; it has no
						// drag handlers, so it can never be reordered. It must also show
						// when only plugin-provided servers exist — the page lists both.
						showMcpTab && h("button", {
							key: "__mcps",
							ref: (el) => { tabRefs.current["__mcps"] = el; },
							className: "cpm-tab" + (isMcpTab ? " active" : ""),
							onClick: () => {
								if (isSourceBrowse && gridRef.current) {
									if (!SESSION_STORE.scrollTops) SESSION_STORE.scrollTops = {};
									SESSION_STORE.scrollTops[activeSourceId] = gridRef.current.scrollTop;
								}
								stopScrollTopAnim();
								setView(SESSION_STORE.mcpView);
								refreshMcps({ onOpen: true });
								if (isMcpTab) scrollActiveTabIntoView("__mcps", true);
							},
						}, h("span", null, "MCP")),
						state.sources.map((s, idx) => {
							if (s.id === "local" && !hasLocalPlugins) return null;
							const isBeingDragged = dragState?.active && dragState.sourceId === s.id;
							let tabTransform = undefined;
							let tabClassExtra = "";

							if (dragState?.active) {
								if (isBeingDragged) {
									tabClassExtra = " is-placeholder";
								} else {
									const slotSize = dragLiveRef.current.slotSize || (dragLiveRef.current.draggedWidth ? dragLiveRef.current.draggedWidth + 2 : 60);
									if (dragState.fromIndex < dragState.toIndex) {
										if (idx > dragState.fromIndex && idx <= dragState.toIndex) {
											tabTransform = `translate3d(${-slotSize}px, 0, 0)`;
										} else {
											tabTransform = "translate3d(0, 0, 0)";
										}
									} else if (dragState.fromIndex > dragState.toIndex) {
										if (idx >= dragState.toIndex && idx < dragState.fromIndex) {
											tabTransform = `translate3d(${slotSize}px, 0, 0)`;
										} else {
											tabTransform = "translate3d(0, 0, 0)";
										}
									} else {
										tabTransform = "translate3d(0, 0, 0)";
									}
									tabClassExtra = " is-shifting";
								}
							}

							return h("button", {
								key: s.id,
								ref: (el) => { tabRefs.current[s.id] = el; },
								className: "cpm-tab" + (s.id === activeSourceId && !isMcpTab && !showingUpdates ? " active" : "") + tabClassExtra,
								style: tabTransform ? { transform: tabTransform } : undefined,
								onPointerDown: (e) => handleTabPointerDown(e, s, idx),
								onPointerMove: handleTabPointerMove,
								onPointerUp: (e) => handleTabPointerUp(e, s),
								onPointerCancel: cancelOrResetDrag,
								onLostPointerCapture: (e) => {
									if (e.pointerId === dragLiveRef.current.pointerId && !dragLiveRef.current.isSnapping) cancelOrResetDrag();
								},
								onContextMenu: (e) => e.preventDefault(),
								onMouseDown: (e) => e.preventDefault(),
								onClick: (e) => { if (e.detail === 0) selectSourceTab(s.id); },
							},
								h("span", null, s.name),
								!s.virtual && h("span", {
									className: "cpm-tab-del-zone",
									onPointerDown: (e) => e.stopPropagation(),
									onClick: (e) => {
										e.stopPropagation();
										setConfirmRemoveSource(s);
									},
								},
									h("span", { className: "cpm-tab-close" },
										h("svg", {
											width: 8,
											height: 8,
											viewBox: "0 0 24 24",
											fill: "none",
											stroke: "currentColor",
											strokeWidth: 2.8,
											strokeLinecap: "round",
											strokeLinejoin: "round",
										},
											h("line", { x1: 18, y1: 6, x2: 6, y2: 18 }),
											h("line", { x1: 6, y1: 6, x2: 18, y2: 18 }),
										),
									),
								),
							);
						}),
					),
					h("div", { className: "cpm-topbar-right" },
				h("button", {
					className: "cpm-icon-btn" + (isRefreshing || (!mcpsOpen && activeSourceId !== "skills-local"
						&& !state.updateChecks?.unavailable && state.updateChecks?.checking?.length) ? " is-refreshing" : ""),
					"aria-label": "刷新", onClick: refresh, disabled: isRefreshing,
				}, h(IconRefresh)),
						!mcpsOpen && ((activeSourceId && activeSourceId !== "skills-local") || (showingUpdates && totalUpdates > 0)) &&
							renderTopMenu("filter", "筛选插件", h("span", null, filterLabel), [
								{ id: "all", label: "全部插件", count: totalSourcePluginsCount },
								{ id: "installed", label: "已安装", count: totalInstalledCount },
								totalUpdates > 0 && { id: "updates", label: "可更新", count: totalUpdates },
							], selectPluginFilter, filter),
						!mcpsOpen && renderTopMenu("sort", "排序方式", h("span", null, sortBy === "name-asc" ? "名称 A-Z" : sortBy === "name-desc" ? "名称 Z-A" : "默认排序"), [
							{ id: "default", label: "默认排序" },
							{ id: "name-asc", label: "名称 (A-Z)" },
							{ id: "name-desc", label: "名称 (Z-A)" },
						], setSortBy, sortBy),
						renderTopMenu("add", "添加", h(IconPlus), [
							{ id: "market", label: "添加插件市场" },
							{ id: "upload", label: "上传插件 / Skills" },
							{ id: "mcp", label: "添加 MCP" },
						], (id) => {
							if (id === "mcp") {
								setEditMcp(null);
								setMcpDialog(true);
							} else {
								setAddDialog({ initialPhase: id === "market" ? "url" : "upload" });
							}
						}),
					),
				),
			),

			!mcpsOpen && view.type === "skill-detail" && (() => {
				const skills = (rows && rows["skills-local"]) || [];
				// An overwrite re-exposes the skill at a new path, so the id the card
				// was opened with is no longer any card's own id. It is still one of
				// that card's locations, though: the re-uploaded copy is the same
				// card. Name is the last resort, and only after the location ids run
				// out, because two same-named skills are two different cards.
				const known = new Set([view.skill.id, ...(view.skill.locations || []).map((l) => l.id)]);
				const selected = skills.find(s => s.id === view.skill.id)
					|| skills.find(s => (s.locations || []).some((l) => known.has(l.id)))
					|| skills.find(s => s.path === view.skill.path)
					|| skills.find(s => s.name === view.skill.name)
					|| view.skill;
				return h(SkillDetail, { skill: selected, isDark, containerRef: detailContainerRef, scrollState: view, busy: skillBusy === selected.id, onToggle: toggleSkill, onRemove: removeUploadedSkill, onBack: () => setView({ type: "browse", sourceId: "skills-local" }) });
			})(),

			// Detail view — 0ms instant transition without intermediate loading screen
			!mcpsOpen && view.type === "detail" && currentDetailPlugin && h(DetailView, {
				plugin: {
					...currentDetailPlugin,
					installed: installedNames.has(currentDetailPlugin.name),
					enabled: state.plugins.find((r) => r.name === currentDetailPlugin.name)?.enabled !== false,
				},
				pluginRecord: state.plugins.find((r) => r.name === currentDetailPlugin.name),
				iconPlugin: iconFor(currentDetailPlugin), artwork: artworkFor(currentDetailPlugin), displayedIcons,
				scrollState: view,
				isDark,
				installing: Boolean(currentDetailPlugin && isPluginInstalling(currentDetailPlugin.name)),
				containerRef: detailContainerRef,
				canDeleteLocal: (currentDetailPlugin.sourceId || view.sourceId || activeSourceId) === "local" && state.sources.some((s) => s.id === "local"),
				localSourceName: state.sources.find((s) => s.id === "local")?.name || "Local Plugins",
				onBack: () => setView({ type: "browse", sourceId: activeSourceId }),
				onInstall: () => { if (!installDialogBusyRef.current && !installingNamesRef.current.has(String(currentDetailPlugin.name || "").toLowerCase())) setInstallFor(currentDetailPlugin); },
				onRemove: () => removePlugin(currentDetailPlugin.name),
				onDeleteLocal: () => deleteLocalPlugin(currentDetailPlugin),
				onManage: () => openManage(state.plugins.find((r) => r.name === currentDetailPlugin.name), { type: "detail", sourceId: activeSourceId, plugin: currentDetailPlugin }),
				onTogglePlugin: async (enabled) => {
					const res = await api("/plugins/" + encodeURIComponent(currentDetailPlugin.name) + "/toggle", {
						method: "POST",
						body: JSON.stringify({ enabled }),
					});
					if (res?.ok !== false) {
						const targetRecord = res?.plugin || state.plugins.find((r) => r.name === currentDetailPlugin.name);
						if (targetRecord && typeof syncPluginToggleCooldown === "function") {
							syncPluginToggleCooldown(targetRecord, enabled);
						}
					}
					if (res?.ok !== false && res?.plugin && patchPluginInState) {
						patchPluginInState(res.plugin);
						void refreshState();
					} else {
						await refreshState();
					}
					return res;
				},
				showToast,
			}),
			!mcpsOpen && view.type === "manage" && h(ManagePage, {
				key: view.pluginName || manageRecord?.name,
				record: manageRecord || null, state, rows, isDark, refreshState, patchPluginInState, showToast, acceptChecks,
				iconPlugin: iconFor(manageRecord), artwork: artworkFor(manageRecord), displayedIcons,
				updating: updatingPlugins.has(view.pluginName), onUpdate: updateInstalledPlugin,
				containerRef: detailContainerRef,
				initialTab: view.initialTab, initialConnector: view.initialConnector,
				scrollState: view,
				onBack: closeManage, onClose: closeManage,
			}),

			// Installed and update lists share the same grouped grid.
			(showingUpdates || (isSourceBrowse && activeSourceId !== "skills-local" && filter === "installed")) && h("div", {
				key: filter,
				ref: gridRef,
				onWheel: onGridWheel,
				onScroll: onGridScroll,
				className: "cpm-grid-container" + gridMaskClass,
			},
				installedSourceGroups.length === 0 && h("div", { className: "cpm-empty", style: { textAlign: "center", padding: "40px 16px" } },
					filter === "updates" ? "未找到匹配的可更新插件" : (query.trim() ? "未找到匹配的已安装插件" : "暂无已安装插件")),
				installedSourceGroups.map((grp, idx) => {
					return h("div", { key: grp.source.id, className: "cpm-installed-group" },
						h("div", { className: "cpm-installed-group-header" },
							h("div", { className: "cpm-installed-group-title-wrap" },
								h("span", { className: "cpm-installed-group-title" }, grp.source.name),
								renderCountBadge(grp.plugins.length),
							),
							idx > 0 && h("div", { className: "cpm-installed-group-line" }),
						),
						h("div", { className: "cpm-grid-installed" },
							grp.plugins.map((p) => {
								const updating = updatingPlugins.has(p.name);
								return h(PluginCard, {
									key: p.id || `${grp.source.id}/${p.name}`,
									plugin: p,
									catalog: true, iconPlugin: iconFor(p), artwork: artworkFor(p), displayedIcons,
									installed: true,
									isDark,
							onMouseEnter: (e) => handleCardMouseEnter(p, e.currentTarget, { x: e.clientX, y: e.clientY, buttons: e.buttons }),
									onMouseLeave: () => handleCardMouseLeave(p),
									onClick: () => openPlugin(p),
									action: filter === "updates" ? h("button", {
										type: "button",
										className: "cpm-card-pill cpm-card-pill-installed",
										"aria-label": `${updating ? "正在更新" : "更新"} ${p.displayName || p.name}`,
										disabled: updating,
										onClick: (e) => {
											e.stopPropagation();
											if (availableUpdates.has(p.name)) return updateInstalledPlugin(p.name);
										},
									}, updating ? "更新中…" : "更新") : undefined,
									onManage: (e) => {
										e.stopPropagation();
										openPlugin(p);
									},
								});
							}),
						),
					);
				}),
			),

			// Browse View — Mode B: Normal Source Browser Grid
			//
			// Skills share this very element instead of rendering a second grid.
			// The active source uses the shared scroller, including Skills.
			// Inactive sources keep their own cards outside the document.
			h("div", {
				hidden: !browseGridOpen,
				ref: browseGridOpen ? gridRef : null,
				onWheel: onGridWheel,
				onScroll: onGridScroll,
				className: "cpm-grid" + (pagedMarket ? " cpm-paged-grid" : "") + gridMaskClass,
			},
				h(RetainedBrowseRows, { sourceId: browseGridOpen ? activeSourceId : null, sources: state.sources, cards: marketCards, paged: pagedMarket, count: visible.length }, activeSourceId === "skills-local"
					? [
						visible.length === 0 && h("div", { key: "empty", className: "cpm-empty", style: { gridColumn: "1 / -1", textAlign: "center", padding: 30 } },
							!rows?.["skills-local"] ? (skillsLoadFailed ? "加载 Skills 失败" : "正在加载 Skills…") : "没有找到匹配的 Skills"),
						// A skill's identity is its file path, a plugin's its name; the
						// `skill:` prefix keeps the two from ever colliding while they
						// share one grid.
						visible.map((skill, index) => h(PluginCard, { key: "skill:" + skill.id, plugin: skill, isDark, eagerIcon: index < 12,
							onMouseEnter: (e) => handleCardMouseEnter(skill, e.currentTarget, { x: e.clientX, y: e.clientY, buttons: e.buttons }),
							onMouseLeave: () => handleCardMouseLeave(skill),
							onClick: () => { closePluginHover(); setView({ type: "skill-detail", sourceId: "skills-local", skill }); },
							action: h(SkillSwitch, { skill, busy: skillBusy === skill.id, onToggle: toggleSkill }) })),
					]
					: visible.length === 0 && h("div", { className: "cpm-empty", style: { gridColumn: "1 / -1", textAlign: "center", padding: "30px" } },
							loadingSourceId === activeSourceId ? "正在加载插件…" : (query.trim() ? "没有找到匹配的插件" : "该插件源暂无插件")
						)),
			),

			renderMcpSurface(mcpGridRef, gridMaskClass, updateGridMask),

			hoveredPreview && isBrowse && h(PluginPreviewPopover, {
				preview: hoveredPreview,
					iconPlugin: iconFor(hoveredPreview.plugin), artwork: artworkFor(hoveredPreview.plugin), displayedIcons,
					catalog: hoveredPreview.plugin.sourceId !== "skills-local",
				session: pluginHover,
				isDark,
				installed: installedNames.has(hoveredPreview.plugin.name),
			}),

			installFor && h(InstallDialog, {
				plugin: installFor,
				iconPlugin: iconFor(installFor), artwork: artworkFor(installFor), displayedIcons,
				isDark,
				onBusyChange: (v) => { installDialogBusyRef.current = !!v; },
				onCancel: () => { if (!installDialogBusyRef.current) setInstallFor(null); },
				onConfirm: doInstall,
			}),

			addDialog && h(AddSourceDialog, {
				isDark,
				initialPhase: addDialog.initialPhase,
				onBusyChange: (v) => { addDialogBusyRef.current = !!v; },
				onCancel: () => { if (!addDialogBusyRef.current) setAddDialog(false); },
				onAdded: async (newSourceId, keepOpen, market) => {
					const opening = market?.openingArtwork;
					const hasOpening = !!opening && opening.sourceId === newSourceId;
					if (hasOpening) rememberCatalogArtwork(newSourceId, opening);
					if (!keepOpen) setAddDialog(false);
					if (newSourceId && market?.kind !== "marketplace" && market?.source?.id === newSourceId && Array.isArray(market.plugins)) {
						const fromView = SESSION_STORE.view;
						if (typeof Image === "function") {
							await withCatalogPreparation(signal => prepareMarketTab(newSourceId, market.plugins, signal));
						}
						addedGitSourceIds.current.add(newSourceId);
						(SESSION_STORE.checkedCatalogs ||= new Set()).add(newSourceId);
						setRows((prev) => ({ ...prev, [newSourceId]: market.plugins }));
						setState((prev) => prev.sources.some((source) => source.id === newSourceId)
							? prev : { ...prev, sources: [...prev.sources, market.source] });
						if (SESSION_STORE.view === fromView && (isMcpTab || newSourceId !== activeSourceId)) {
							tabSelection.current?.abort();
							setActiveSourceId(newSourceId);
						}
						void refreshState({ quiet: true });
						return;
					}
					await refreshState();
					// The tab list and the rows both come from the server state.
					if (newSourceId) {
						SESSION_STORE.checkedCatalogs?.delete(newSourceId);
						// The Skills tab is not a market: /market has nothing for it, and
						// an overwrite re-exposes the skill under a new path, so its cached
						// rows hold ids the server no longer knows. Whether this tab is
						// active or about to become active, load it from /skills.
						const isSkills = newSourceId === "skills-local";
						const loadRows = async () => {
							try {
								const body = isSkills
									? await api("/skills")
									: await api("/market?sourceId=" + encodeURIComponent(newSourceId));
								const list = isSkills ? body?.skills : body?.plugins;
								if (Array.isArray(list)) {
									setRows((prev) => ({ ...(prev || {}), [newSourceId]: list }));
								}
							} catch {}
						};
						if (isMcpTab || newSourceId !== activeSourceId) await selectSourceTab(newSourceId);
						// A tab that is already active has no effect to re-run for the
						// same id, and the Skills tab has no browse effect at all, so
						// both need the load here. A newly opened market tab refetches
						// on its own; loading it here too would double the request.
						if (isSkills || newSourceId === activeSourceId) await loadRows();
					}
				},
				showToast,
			}),

			mcpDialog && h(AddMcpDialog, {
				initial: editMcp,
				owner: editMcpOwner,
				onAuthExpired: () => editMcpOwner ? refreshState() : refreshMcps(),
				onCancel: () => { setMcpDialog(false); setEditMcp(null); setEditMcpOwner(null); },
				onSaved: async (savedName) => {
					if (editMcp?.dsh) {
						setMcpDialog(false);
						setEditMcp(null);
						setEditMcpOwner(null);
						await dsh.refresh();
						return;
					}
					await refreshMcps();
					await refreshState();
					if (browseUnmountedRef.current) return;
					if (savedName) void loadGlobalTools(editMcpOwner || "user-mcp", savedName);
					if (SESSION_STORE.view === view) setView(SESSION_STORE.mcpView);
					setMcpDialog(false);
					setEditMcp(null);
					setEditMcpOwner(null);
				},
				showToast,
			}),

			confirmRemoveSource && h("div", { className: "cpm-dialog", ...backdropDismissProps(() => { if (!busy) setConfirmRemoveSource(null); }) },
				h(ConfirmDialogBox, {
					titleId: "cpm-confirm-remove-source-title",
					title: `删除插件源「${confirmRemoveSource.name}」`,
					description: "将从插件市场中移除该源及其分类标签。如需再次使用，可随时通过右上角「+」重新添加。",
					confirmLabel: "确认删除",
					confirmBusyLabel: "删除中…",
					confirmStyle: { background: "#dc2626", borderColor: "#dc2626", color: "#fff" },
					busy: !!busy,
					onCancel: () => setConfirmRemoveSource(null),
					onConfirm: async () => {
						const toRemove = confirmRemoveSource;
						setConfirmRemoveSource(null);
						setBusy("正在删除插件源…");
						try {
							await api("/sources/" + encodeURIComponent(toRemove.id), { method: "DELETE" });
							showToast("插件源已删除", `已移除分类「${toRemove.name}」`, { restart: false });
							cleanupRemovedSource(toRemove.id);
							try { await refreshState(); } catch {}
						} catch (e) {
							showToast("删除失败", cleanError(e), { restart: false });
						} finally {
							setBusy(null);
						}
					},
				}),
			),

			// ────────────────────────────── Modern Floating Drag Overlay (Zero Container Clipping) ──────────────────────────────
			dragState?.active && h("div", {
				ref: dragOverlayRef,
				className: "cpm-tab-drag-overlay" + (isDark ? " cpm-dark" : ""),
				onTransitionEnd: (e) => {
					if (e.target === e.currentTarget && e.propertyName === "transform") snapFinishRef.current?.();
				},
				style: {
					width: dragState.width || "auto",
					height: dragState.height || 30,
					transform: dragState.isSnapping
						? `translate3d(${dragState.snapTargetX}px, ${dragState.snapTargetY}px, 0) scale(1)`
						: `translate3d(${dragLiveRef.current.currentOverlayX}px, ${dragLiveRef.current.startOverlayY - 4}px, 0) scale(1.04)`,
					transition: dragState.isSnapping ? "transform 260ms cubic-bezier(0.16, 1, 0.3, 1)" : "none",
				},
			},
				h("span", null, dragState.sourceName)
			),
		);
	}

	function backdropDismissProps(onDismiss) {
		let pressedBackdrop = false;
		return {
			onPointerDown: (event) => { pressedBackdrop = event.button === 0 && event.target === event.currentTarget; },
			onPointerCancel: () => { pressedBackdrop = false; },
			onClick: (event) => {
				const dismiss = pressedBackdrop && event.target === event.currentTarget;
				pressedBackdrop = false;
				if (dismiss) onDismiss();
			},
		};
	}

	function useDialogEscape(open, onDismiss, capture = false) {
		const onDismissRef = useRef(onDismiss);
		onDismissRef.current = onDismiss;
		useEffect(() => {
			if (!open) return undefined;
			const onKey = (e) => {
				if (e.key !== "Escape") return;
				if (capture) {
					e.stopPropagation();
					e.preventDefault();
				}
				onDismissRef.current?.(e);
			};
			window.addEventListener("keydown", onKey, capture);
			return () => window.removeEventListener("keydown", onKey, capture);
		}, [open, capture]);
	}

	function ConfirmDialogBox({
		titleId,
		title,
		description,
		descriptionStyle,
		cancelLabel = "取消",
		confirmLabel,
		confirmBusyLabel,
		confirmStyle,
		busy = false,
		cancelDisabled = false,
		onCancel,
		onConfirm,
	}) {
		return h("div", {
			className: "cpm-dialog-box",
			role: "dialog",
			"aria-modal": "true",
			"aria-labelledby": titleId,
			onClick: (e) => e.stopPropagation(),
		},
			h("div", { id: titleId, className: "cpm-dialog-title" }, title),
			description && h("div", {
				className: "cpm-field",
				style: descriptionStyle || { fontSize: 13, lineHeight: 1.6, color: "var(--cpm-muted)" },
			}, description),
			h("div", { className: "cpm-dialog-actions" },
				h("button", {
					className: "cpm-btn cpm-btn-secondary",
					disabled: !!cancelDisabled,
					onClick: onCancel,
				}, cancelLabel),
				h("button", {
					className: "cpm-btn cpm-btn-primary",
					style: confirmStyle,
					disabled: !!busy,
					onClick: onConfirm,
				}, busy && confirmBusyLabel ? confirmBusyLabel : confirmLabel),
			),
		);
	}

	// ────────────────────────────── Modern Install Dialog ──────────────────────────────
	function InstallDialog({ plugin, iconPlugin, artwork, displayedIcons, isDark, onCancel, onConfirm, onBusyChange }) {
		const [busy, setBusyState] = useState(false);
		const busyRef = useRef(false);
		const unmountedRef = useRef(false);
		useEffect(() => () => { unmountedRef.current = true; }, []);
		const setBusy = (next) => {
			const val = !!next;
			busyRef.current = val;
			if (!unmountedRef.current) {
				setBusyState(val);
				if (typeof onBusyChange === "function") onBusyChange(val);
			}
		};
		const handleCancel = () => {
			if (busyRef.current) return;
			onCancel();
		};
		const handleConfirm = async () => {
			if (busyRef.current) return;
			setBusy(true);
			try {
				await onConfirm();
			} finally {
				setBusy(false);
			}
		};
		const titleId = "cpm-install-dialog-title";
		return h("div", { className: "cpm-dialog", ...backdropDismissProps(handleCancel) },
			h("div", {
				className: "cpm-dialog-box cpm-install-dialog",
				role: "dialog",
				"aria-modal": "true",
				"aria-labelledby": titleId,
				onClick: (e) => e.stopPropagation(),
			},
				h("div", { className: "cpm-install-dialog-header" },
					h(PluginIcon, { plugin: iconPlugin || plugin, artwork, displayedIcons, catalog: !!iconPlugin, isDark }),
					h("div", { className: "cpm-install-dialog-header-info" },
						h("div", { id: titleId, className: "cpm-install-dialog-title" }, `安装 ${plugin.displayName || plugin.name}`),
						plugin.author && h("div", { className: "cpm-install-dialog-sub" }, `by ${plugin.author}`),
					),
				),
				plugin.description && h("div", { className: "cpm-install-desc" }, plugin.description),
				h("div", { className: "cpm-dialog-actions", style: { marginTop: 18 } },
					h("button", { className: "cpm-btn cpm-btn-secondary", onClick: handleCancel, disabled: busy }, "取消"),
					h("button", {
						className: "cpm-btn cpm-btn-primary",
						disabled: busy,
						onClick: handleConfirm,
					}, busy ? "正在安装…" : "确认安装"),
				),
			),
		);
	}

	function UploadDropIcon() {
		return h("svg", { width: 24, height: 24, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" },
			h("path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }),
			h("polyline", { points: "17 8 12 3 7 8" }),
			h("line", { x1: "12", y1: "3", x2: "12", y2: "15" })
		);
	}

	// ────────────────────────────── Add Source Dialog (2-Step Naming) ──────────────────────────────
	function AddSourceDialog({ onCancel, onAdded, showToast, isDark, initialPhase, onBusyChange }) {
		const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
		const [url, setUrl] = useState("");
		const [phase, setPhase] = useState(initialPhase || "url");
		const [suggested, setSuggested] = useState("");
		const [mode, setMode] = useState("suggest");
		const [customName, setCustomName] = useState("");
		const [normalizedUrl, setNormalizedUrl] = useState("");
		const [repoLabel, setRepoLabel] = useState("");
		const [pluginCount, setPluginCount] = useState(0);
		const [busy, setBusyState] = useState(false);
		const [uploadProgress, setUploadProgress] = useState(null);
		const [importProgress, setImportProgress] = useState(null);
		const [isDragging, setIsDragging] = useState(false);
		const [localPreview, setLocalPreview] = useState(null);
		const [localDuplicate, setLocalDuplicate] = useState(null);
		const [localName, setLocalName] = useState("本地插件");
		const customInputRef = useRef(null);
		const uploadInputRef = useRef(null);
		const stagedUploadIdRef = useRef(null);
		const activeXhrRef = useRef(null);
		const unmountedRef = useRef(false);
		const busyRef = useRef(false);

		const setBusy = (next) => {
			const val = !!next;
			busyRef.current = val;
			if (!unmountedRef.current) setBusyState(val);
			if (typeof onBusyChange === "function") onBusyChange(val);
		};

		const formatUploadBytes = (bytes) => {
			const n = Number(bytes) || 0;
			if (n < 1024) return `${n} B`;
			if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
			return `${(n / (1024 * 1024)).toFixed(n >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
		};

		const discardStagedUpload = (uploadId) => {
			const id = uploadId || stagedUploadIdRef.current;
			if (!id) return;
			if (!uploadId || uploadId === stagedUploadIdRef.current) stagedUploadIdRef.current = null;
			try {
				Promise.resolve(api("/plugins/local/upload-cancel", {
					method: "POST",
					body: JSON.stringify({ uploadId: id }),
				})).catch(() => {});
			} catch {}
		};

		useEffect(() => () => {
			unmountedRef.current = true;
			if (activeXhrRef.current) {
				try { activeXhrRef.current.abort(); } catch {}
				activeXhrRef.current = null;
			}
			if (stagedUploadIdRef.current) discardStagedUpload(stagedUploadIdRef.current);
			if (busyRef.current) {
				busyRef.current = false;
				if (typeof onBusyChange === "function") onBusyChange(false);
			}
		}, []);

		useEffect(() => {
			if (!busy) return;
			if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
			const onKey = (e) => {
				if (e.key !== "Escape") return;
				e.preventDefault();
				e.stopPropagation();
			};
			window.addEventListener("keydown", onKey, true);
			return () => window.removeEventListener("keydown", onKey, true);
		}, [busy]);

		useEffect(() => {
			if (phase !== "upload") return;
			if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
			const preventPageDrop = (e) => {
				e.preventDefault();
				try { if (e.dataTransfer) e.dataTransfer.dropEffect = "none"; } catch {}
				if (e.type === "drop") setIsDragging(false);
			};
			window.addEventListener("dragover", preventPageDrop);
			window.addEventListener("drop", preventPageDrop);
			return () => {
				window.removeEventListener("dragover", preventPageDrop);
				window.removeEventListener("drop", preventPageDrop);
			};
		}, [phase]);

		useEffect(() => {
			if (!isDragging) return;
			if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
			const clearDrag = () => setIsDragging(false);
			window.addEventListener("dragend", clearDrag);
			window.addEventListener("drop", clearDrag);
			window.addEventListener("blur", clearDrag);
			return () => {
				window.removeEventListener("dragend", clearDrag);
				window.removeEventListener("drop", clearDrag);
				window.removeEventListener("blur", clearDrag);
			};
		}, [isDragging]);

		useEffect(() => {
			if ((phase !== "upload" || busy) && isDragging) setIsDragging(false);
		}, [phase, busy, isDragging]);

		const isLocalPath = (str) => /^[a-zA-Z]:[\\/]|^\/|^file:\/\/|\.(zip|tgz|tar\.gz)$/i.test(String(str || "").trim().replace(/^["']|["']$/g, ""));

		// The name the user picked, shown verbatim so the preview says which file
		// is being imported and not just which plugin it happened to contain.
		const uploadLabel = (payload) => String(
			payload?.filename || payload?.path || "",
		).split(/[\\/]/).filter(Boolean).pop() || "";

		// The preview header names what was actually recognised, so a marketplace
		// never reads as a plain plugin.
		const PREVIEW_TITLES = {
			marketplace: { title: "发现插件市场", hint: "检测到 marketplace 清单，将作为独立标签页添加" },
			skills: { title: "发现 Skills", hint: "将直接加入 Skills 标签页" },
			plugin: { title: "发现插件", hint: "将加入本地插件标签" },
		};

		const formatVersionBadge = (version) => {
			const raw = String(version ?? "").trim().replace(/^v(?=\d)/i, "");
			return raw ? `v${raw}` : null;
		};

		const renderChoiceCard = ({ groupName, value, selected, onSelect, title, badge, desc, children }) => h("label", {
			key: value,
			className: "cpm-radio-card" + (selected ? " is-selected" : ""),
			onClick: onSelect,
		},
			h("input", {
				className: "cpm-sr-only",
				type: "radio",
				name: groupName,
				value,
				checked: selected,
				onChange: onSelect,
			}),
			h("div", { className: "cpm-custom-radio" + (selected ? " checked" : ""), "aria-hidden": "true" },
				h("div", { className: "cpm-custom-radio-inner" }),
			),
			h("div", { className: "cpm-radio-card-content" },
				h("div", { className: "cpm-radio-card-header" },
					h("div", { className: "cpm-radio-card-title" }, title),
					badge || null,
				),
				desc && h("div", { className: "cpm-radio-card-desc" }, desc),
				children || null,
			),
		);

		// A dedicated class: .cpm-preview-header is already the hover card's
		// layout row, and reusing it collapsed the title into two lines.
		const previewHeader = (preview, kind, hintOverride) => {
			const meta = PREVIEW_TITLES[kind] || PREVIEW_TITLES.plugin;
			return h("div", { className: "cpm-source-header cpm-detect-header", key: "header" },
				h("div", { className: "cpm-source-header-title", id: "cpm-dialog-title" }, meta.title),
				h("div", { className: "cpm-detect-hint" }, hintOverride || meta.hint),
			);
		};

		// The well only exists for a collection that can actually overflow; a
		// single plugin is shown as itself, with no frame around a frame. The
		// list carries the fade, reusing the mask-top / mask-bottom / mask-both
		// classes the rest of the plugin already uses.
		const [wellMask, setWellMask] = useState("");
		const listRef = useRef(null);
		const syncWellMask = (el) => {
			if (!el) return;
			// The fade is 24px tall, so a shorter overflow cannot be faded without
			// swallowing the last row: treat it as no scroll at all.
			const max = el.scrollHeight - el.clientHeight;
			if (max < 24) { setWellMask(""); return; }
			const up = el.scrollTop > 3;
			const down = el.scrollTop < max - 3;
			setWellMask(up && down ? " mask-both" : down ? " mask-bottom" : up ? " mask-top" : "");
		};
		const previewItem = (p, flag, muted) => h("li", { className: "cpm-detect-row", key: p.name },
			h(PluginIcon, { plugin: p, isDark }),
			h("div", { className: "cpm-detect-body" },
				h("div", { className: "cpm-detect-name-row" },
					h("div", { className: "cpm-detect-name" }, p.displayName || p.name),
					flag && h("span", { className: "cpm-detect-flag" + (muted ? " cpm-detect-flag-muted" : "") }, flag),
				),
				h("div", { className: "cpm-detect-desc" }, p.description || "未提供描述"),
			),
		);
		const previewCount = (items, noun) => `${items.length} 个${noun}`;
		const previewMeta = (p) => {
			const pills = [
				p.skillsCount > 0 && `${p.skillsCount} 个技能`,
				p.agentsCount > 0 && `${p.agentsCount} 个智能体`,
				p.author && `by ${p.author}`,
			].filter(Boolean);
			return pills.length ? h("div", { className: "cpm-detect-meta" }, pills.map((t) => h("span", { key: t }, t))) : null;
		};
		// A single item has nothing to scroll, so it drops the summary row and the
		// frame entirely: one card, no nesting.
		const previewSingle = (p, flag, muted) => h("div", { className: "cpm-detect-single", key: "single" },
			h(PluginIcon, { plugin: p, isDark }),
			h("div", { className: "cpm-detect-body" },
				h("div", { className: "cpm-detect-name-row" },
					h("div", { className: "cpm-detect-name" }, p.displayName || p.name),
					flag && h("span", { className: "cpm-detect-flag" + (muted ? " cpm-detect-flag-muted" : "") }, flag),
				),
				h("div", { className: "cpm-detect-desc" }, p.description || "未提供描述"),
				previewMeta(p),
			),
		);
		// One renderer for every preview body: the marketplace, a skill pack and a
		// plugin folder differ only in nouns and in what each row calls a flag.
		const previewBody = (preview, { noun, source, ariaLabel, flagOf, muted = false }) => {
			const rows = preview.plugins || [];
			// An empty package has nothing to show as a card: say so instead of
			// rendering a blank one and calling it "1".
			if (!rows.length) return h("div", { className: "cpm-detect-well", key: "well" },
				h("div", { className: "cpm-detect-summary", key: "summary" },
					h("span", { className: "cpm-detect-count" }, previewCount(rows, noun)),
					h("span", { className: "cpm-detect-sep" }),
					h("span", { className: "cpm-detect-source" }, preview.uploadName || source),
				),
				h("div", { className: "cpm-detect-empty", key: "empty" }, `未识别到任何${noun}`));
			if (rows.length === 1) return previewSingle(preview.plugin, flagOf(preview.plugin), muted);
			return h("div", { className: "cpm-detect-well", key: "well" },
				h("div", { className: "cpm-detect-summary", key: "summary" },
					h("span", { className: "cpm-detect-count" }, previewCount(rows, noun)),
					h("span", { className: "cpm-detect-sep" }),
					h("span", { className: "cpm-detect-source" }, preview.uploadName || source),
				),
				h("ul", {
					className: "cpm-detect-list" + wellMask, key: "list", tabIndex: 0, role: "region",
					"aria-label": ariaLabel, ref: listRef, onScroll: (e) => syncWellMask(e.currentTarget),
				}, rows.map((p) => previewItem(p, flagOf(p), muted))),
			);
		};

		// A fresh preview mounts at the top, and may already overflow: measure once
		// so a list that was never scrolled still shows the fade.
		useEffect(() => {
			setWellMask("");
			syncWellMask(listRef.current);
		}, [phase, localPreview?.kind, localPreview?.plugins?.length]);


		const handleInspectLocal = async (rawPath) => {
			if (busyRef.current) {
				showToast("正在解析中", "请等待当前解析完成后再操作", { restart: false });
				return;
			}
			const clean = String(rawPath || "").trim();
			if (!clean) return;
			const payload = { path: clean };
			const baseName = clean.split(/[\\/]/).pop() || clean;
			setBusy(true);
			setUploadProgress(null);
			try {
				const res = await api("/plugins/local/inspect", {
					method: "POST",
					body: JSON.stringify(payload)
				}, (evt) => {
					if (unmountedRef.current) return;
					setUploadProgress((prev) => ({
						...(prev || {}),
						stage: evt.stage || "extracting",
						percent: Math.max(prev?.percent || 0, Math.min(99, Number(evt.percent) || 0)),
						detail: evt.detail || prev?.detail || "",
						filename: baseName,
					}));
				});
				if (unmountedRef.current) return;
				if (!res.ok) {
					showToast("无法解析导入内容", res.error || "请选择含 SKILL.md 的技能、Claude/Codex 插件或插件市场", { restart: false });
					return;
				}
				await settleInspect(res, payload);
			} catch (e) {
				if (unmountedRef.current) return;
				showToast("不符合规范，不可以上传", cleanError(e), { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setUploadProgress(null);
				}
			}
		};

		const fileToBase64 = (file) => new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => {
				const result = String(reader.result || "");
				resolve(result.slice(result.indexOf(",") + 1));
			};
			reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
			reader.readAsDataURL(file);
		});

		// Decide where an inspected upload goes. A plain plugin joins the local
		// tab, which was named on its very first upload — asking again would let
		// a second tab appear beside the first one. A marketplace keeps its own
		// tab and therefore keeps asking, seeded with the manifest's name.
		const settleInspect = async (res, payload) => {
			const kind = res.kind;
			if (kind === "skills") {
				setLocalPreview({ plugin: res.plugin, plugins: res.plugins, payload, kind, uploadName: uploadLabel(payload), takenSkillNames: res.takenSkillNames || [] });
				setPhase("local-preview");
				return;
			}
			if (kind === "marketplace") {
				setSuggested(res.suggestedName || "");
				setMode("suggest");
				setCustomName("");
				if (res.exists) {
					// A same-named market is already here: confirm the overwrite.
					setLocalDuplicate({ plugin: res.plugin, plugins: res.plugins, existingVersion: res.existingVersion, existingUpdatedAt: res.existingUpdatedAt, payload, kind });
					setPhase("local-duplicate");
					return;
				}
				setLocalPreview({
					plugin: res.plugin,
					plugins: res.plugins,
					payload,
					kind,
					uploadName: uploadLabel(payload),
					localTabName: res.localTabName || "",
					localConflicts: res.localConflicts || [],
				});
				setPhase("local-preview");
				return;
			}
			// Every upload is shown before it is imported, including one that lands
			// in an already-named local tab: the preview is the only chance to see
			// what was recognised. No sourceName is sent for these, so the tab keeps
			// the name it was born with.
			if (res.exists) {
				setLocalDuplicate({
					plugin: res.plugin,
					plugins: res.plugins,
					existingVersion: res.existingVersion,
					existingUpdatedAt: res.existingUpdatedAt,
					localTabName: res.localTabName || "",
					payload,
					kind,
				});
				setPhase("local-duplicate");
			} else {
				setLocalPreview({ plugin: res.plugin, plugins: res.plugins, payload, kind, uploadName: uploadLabel(payload), localTabName: res.localTabName });
				setPhase("local-preview");
			}
		};

		const inspectArchiveStream = (file) => new Promise((resolve, reject) => {
			const xhr = new XMLHttpRequest();
			activeXhrRef.current = xhr;
			xhr.open("POST", "/universal-plugin-hub/api/plugins/local/inspect?filename=" + encodeURIComponent(file.name || "plugin.zip"), true);
			xhr.setRequestHeader("Content-Type", "application/octet-stream");
			xhr.setRequestHeader("Accept", "application/x-ndjson");
			xhr.timeout = 0;

			let parsedOffset = 0;
			let streamResult = null;
			let hasStreamResult = false;
			let streamError = null;

			const consumeStreamChunks = (flushAll = false) => {
				const text = String(xhr.responseText || "");
				if (text.length <= parsedOffset) return;
				let end = text.length;
				if (!flushAll) {
					const lastNl = text.lastIndexOf("\n");
					if (lastNl < parsedOffset) return;
					end = lastNl + 1;
				}
				const chunk = text.slice(parsedOffset, end);
				parsedOffset = end;
				for (const rawLine of chunk.split("\n")) {
					const line = rawLine.trim();
					if (!line) continue;
					let msg;
					try { msg = JSON.parse(line); } catch { continue; }
					if (!msg || typeof msg !== "object") continue;
					if (msg.type === "progress") {
						const pct = Math.min(99, Math.max(0, Number(msg.percent) || 0));
						setUploadProgress((prev) => ({
							...(prev || {}),
							stage: msg.stage || "extracting",
							percent: Math.max(prev?.percent || 0, pct),
							detail: msg.detail || prev?.detail || "",
							extracted: msg.extracted,
							totalEntries: msg.totalEntries,
							filename: file.name,
						}));
					} else if (msg.type === "result") {
						streamResult = msg.data;
						hasStreamResult = true;
						setUploadProgress((prev) => ({
							...(prev || {}),
							stage: "finalizing",
							percent: 100,
							detail: "解析完成",
							filename: file.name,
						}));
					} else if (msg.type === "error") {
						const err = new Error(msg.error || "解析失败");
						err.status = msg.status || 500;
						streamError = err;
					}
				}
			};

			if (xhr.upload) {
				xhr.upload.onprogress = (ev) => {
					if (unmountedRef.current) return;
					const total = ev.lengthComputable && ev.total > 0 ? ev.total : (file.size || 0);
					const loaded = total > 0 ? Math.min(ev.loaded, total) : ev.loaded;
					const doneUpload = total > 0 && loaded >= total;
					const percent = total > 0 ? Math.min(30, Math.round((loaded / total) * 30)) : 0;
					setUploadProgress((prev) => ({
						...(prev || {}),
						stage: doneUpload ? (prev?.stage && prev.stage !== "uploading" ? prev.stage : "extracting") : "uploading",
						loaded,
						total,
						percent: doneUpload ? Math.max(prev?.percent || 0, 30) : Math.max(prev?.percent || 0, percent),
						detail: doneUpload ? (prev?.detail || "上传完成，正在解压档案…") : undefined,
						filename: file.name,
					}));
				};
				xhr.upload.onload = () => {
					if (unmountedRef.current) return;
					setUploadProgress((prev) => ({
						...(prev || {}),
						stage: prev?.stage && prev.stage !== "uploading" ? prev.stage : "extracting",
						loaded: file.size || prev?.total || 0,
						total: file.size || prev?.total || 0,
						percent: Math.max(prev?.percent || 0, 30),
						detail: prev?.detail || "上传完成，正在解压档案…",
						filename: file.name,
					}));
				};
			}
			xhr.onprogress = () => {
				if (unmountedRef.current) return;
				consumeStreamChunks(false);
			};
			const clearXhr = () => {
				if (activeXhrRef.current === xhr) activeXhrRef.current = null;
			};
			xhr.onload = () => {
				clearXhr();
				consumeStreamChunks(true);
				if (streamError) {
					reject(streamError);
					return;
				}
				if (hasStreamResult) {
					if (xhr.status >= 200 && xhr.status < 300) {
						resolve(streamResult || {});
						return;
					}
					const err = new Error((streamResult && streamResult.error) || `HTTP ${xhr.status}`);
					err.status = xhr.status;
					reject(err);
					return;
				}
				let body = null;
				try { body = JSON.parse(xhr.responseText || "null"); } catch {}
				if (xhr.status >= 200 && xhr.status < 300) {
					resolve(body || {});
					return;
				}
				const err = new Error((body && body.error) || `HTTP ${xhr.status}`);
				err.status = xhr.status;
				reject(err);
			};
			xhr.onerror = () => {
				clearXhr();
				reject(new Error("上传连接中断，请检查网络或服务状态后重试"));
			};
			xhr.onabort = () => {
				clearXhr();
				reject(new Error("上传已取消"));
			};
			xhr.send(file);
		});

		const handleInspectLocalUpload = async (file) => {
			if (busyRef.current) {
				showToast("正在解析中", "请等待当前解析完成后再操作", { restart: false });
				return;
			}
			if (!/\.(zip|tgz|tar\.gz)$/i.test(file.name) && !/^skill\.md$/i.test(file.name)) {
				showToast("不支持的文件格式", "请选择 .zip、.tgz、.tar.gz 或 SKILL.md", { restart: false });
				return;
			}
			if (file.size > MAX_UPLOAD_BYTES) {
				showToast("超出 500MB 上限", `文件「${file.name}」（${formatUploadBytes(file.size)}）超出 500MB 上限，无法上传`, { restart: false, duration: 4500 });
				return;
			}
			setBusy(true);
			setUploadProgress({ stage: "uploading", loaded: 0, total: file.size || 0, percent: 0, filename: file.name });
			try {
				let res;
				let payload;
				if (typeof XMLHttpRequest === "function") {
					res = await inspectArchiveStream(file);
					payload = res.uploadId ? { uploadId: res.uploadId, filename: file.name } : { filename: file.name };
				} else {
					const data = await fileToBase64(file);
					if (unmountedRef.current) return;
					setUploadProgress((prev) => ({
						stage: "extracting",
						loaded: file.size || prev?.total || 0,
						total: file.size || prev?.total || 0,
						percent: 30,
						detail: "上传完成，正在解压档案…",
						filename: file.name,
					}));
					payload = { data, filename: file.name };
					res = await api("/plugins/local/inspect", {
						method: "POST",
						body: JSON.stringify(payload)
					}, (evt) => {
						if (unmountedRef.current) return;
						const pct = Math.min(99, Math.max(30, Number(evt?.percent) || 30));
						setUploadProgress((prev) => ({
							...(prev || {}),
							stage: evt.stage || "extracting",
							percent: Math.max(prev?.percent || 0, pct),
							detail: evt.detail || prev?.detail || "",
							filename: file.name,
						}));
					});
					if (res?.uploadId) payload = { uploadId: res.uploadId, filename: file.name };
				}
				if (unmountedRef.current) {
					if (res?.uploadId) discardStagedUpload(res.uploadId);
					return;
				}
				if (!res.ok) {
					showToast("无法解析导入内容", res.error || "请选择含 SKILL.md 的技能、Claude/Codex 插件或插件市场", { restart: false });
					return;
				}
				if (res.uploadId) {
					if (stagedUploadIdRef.current && stagedUploadIdRef.current !== res.uploadId) {
						discardStagedUpload(stagedUploadIdRef.current);
					}
					stagedUploadIdRef.current = res.uploadId;
				}
				await settleInspect(res, payload);
			} catch (e) {
				if (unmountedRef.current) return;
				const msg = cleanError(e);
				if (e?.status === 413 || /超出\s*500\s*MB/i.test(msg)) {
					showToast("超出 500MB 上限", `文件「${file.name}」${file.size > 0 ? `（${formatUploadBytes(file.size)}）` : ""}超出 500MB 上限，无法上传`, { restart: false, duration: 4500 });
					return;
				}
				showToast("不符合规范，不可以上传", msg, { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setUploadProgress(null);
				}
			}
		};

		async function handleImportLocal(payload, overwrite, sourceName, kindOverride, overwriteNames, targetOverride) {
			if (busyRef.current) return;
			setBusy(true);
			setImportProgress(null);
			try {
				// A pure skill package must not go through the plugin pipeline:
				// it belongs in the Skills tab as a directly managed skill.
				// The duplicate branch never sets localPreview, so it passes its
				// own kind: overwriting must reach the same endpoint as the first
				// import, not the plugin pipeline.
				const kind = kindOverride || (localPreview && localPreview.kind);
				const isSkillPackage = kind === "skills";
				const isMarketplace = kind === "marketplace";
				// A skill collection names the members it agreed to replace, so
				// uploading a pack does not silently take over the others.
				const res = await api(isSkillPackage ? "/skills/import" : isMarketplace ? "/marketplaces/import" : "/plugins/local/import", {
					method: "POST",
					body: JSON.stringify(isSkillPackage
						? { ...payload, overwrite, ...(overwriteNames?.length ? { overwriteNames } : {}) }
						: { ...payload, overwrite, sourceName, ...(targetOverride ? { target: targetOverride } : {}) })
				}, (evt) => {
					if (unmountedRef.current) return;
					setImportProgress((prev) => ({
						stage: evt.stage || "copying",
						percent: Math.max(prev?.percent || 0, Math.min(99, Number(evt.percent) || 0)),
						detail: evt.detail || prev?.detail || "",
					}));
				});
				if (payload?.uploadId && payload.uploadId === stagedUploadIdRef.current) {
					stagedUploadIdRef.current = null;
				}
				if (res.kind === "marketplace") {
					const mergedIntoLocal = res.target === "local" || targetOverride === "local";
					const sourceId = res.sourceId || (mergedIntoLocal ? "local" : undefined);
					setImportProgress({ stage: "artwork", percent: 98, detail: "正在准备插件图标…" });
					const openingArtwork = await loadCatalogOpeningArtwork(sourceId, isDark);
					if (unmountedRef.current) return;
					const tabLabel = res.source?.name || localPreview?.localTabName || localDuplicate?.localTabName || localName;
					showToast(
						mergedIntoLocal ? "插件已加入本地标签" : "插件市场已添加",
						mergedIntoLocal ? `「${tabLabel}」已导入 ${res.plugins?.length || 1} 个插件` : `「${tabLabel}」已作为独立标签页加入`,
						{ restart: false },
					);
					await onAdded(sourceId, undefined, { ...res, openingArtwork });
					if (unmountedRef.current) return;
					setUrl("");
					setPhase(initialPhase || "url");
					setLocalPreview(null);
					setLocalDuplicate(null);
					return;
				}
				if (res.kind === "skills") {
					const count = res.skills?.length || 1;
					showToast("Skill 已导入", count > 1 ? `${count} 个 Skill 已加入 Skills 标签页` : `「${res.skills?.[0]?.name || ""}」已加入 Skills 标签页`, { restart: false });
					await onAdded("skills-local");
					if (unmountedRef.current) return;
					setUrl("");
					setPhase(initialPhase || "url");
					setLocalPreview(null);
					setLocalDuplicate(null);
					return;
				}
				showToast("导入成功", res.plugins?.length > 1 ? `成功导入 ${res.plugins.length} 项插件 / Skills` : `成功导入「${res.plugin.displayName || res.plugin.name}」`, { restart: false });
				await onAdded("local", true);
				if (unmountedRef.current) return;
				setUrl("");
				setPhase(initialPhase || "url");
				setLocalPreview(null);
				setLocalDuplicate(null);
			} catch (e) {
				if (unmountedRef.current) return;
				const msg = cleanError(e);
				if (e?.status === 410 || /上传缓存已过期/.test(msg)) {
					if (payload?.uploadId && payload.uploadId === stagedUploadIdRef.current) {
						stagedUploadIdRef.current = null;
					}
					setLocalPreview(null);
					setLocalDuplicate(null);
					setPhase(initialPhase || "url");
					showToast("上传缓存已过期", "请重新选择文件上传", { restart: false });
					return;
				}
				showToast("添加本地插件失败", msg, { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setImportProgress(null);
				}
			}
		}

		const extractRepoLabel = (raw) => {
			if (!raw) return "";
			let s = String(raw).trim().replace(/^['"]|['"]$/g, "");
			const sshMatch = s.match(/^git@[^:]+:([^/]+)\/(.+?)(\.git)?$/);
			if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
			const httpMatch = s.match(/^https?:\/\/[^/]+\/([^/]+)\/([^/]+?)(\.git)?$/i);
			if (httpMatch) return `${httpMatch[1]}/${httpMatch[2]}`;
			const shortMatch = s.match(/^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+?)(\.git)?$/);
			if (shortMatch) return `${shortMatch[1]}/${shortMatch[2]}`;
			return s.replace(/^https?:\/\//i, "").replace(/\.git$/i, "");
		};

		const cleanError = (err) => {
			if (!err) return "操作失败";
			let msg = String(err.message || err).replace(/^Error:\s*/i, "").trim();
			if (msg.length > 50) msg = msg.slice(0, 48) + "…";
			return msg;
		};

		const ensure = async (input) => {
			if (busyRef.current) return;
			const raw = (typeof input === "string" ? input : url).trim();
			if (!raw) {
				showToast("请输入地址或上传文件", "支持 Claude / Codex 仓库、插件 / Skills 文件夹及压缩包", { restart: false });
				return;
			}
			if (isLocalPath(raw)) {
				await handleInspectLocal(raw);
				return;
			}
			setBusy(true);
			try {
				const body = await api("/sources/ensure", {
					method: "POST",
					headers: { "X-UPH-Catalog-View": "compact" },
					body: JSON.stringify({ url: raw }),
				});
				if (unmountedRef.current) return;
				const finalRepoLabel = body.repoLabel || extractRepoLabel(raw);
				setRepoLabel(finalRepoLabel);
				setSuggested(body.suggestedName || finalRepoLabel.split("/").pop() || "Custom");
				setCustomName("");
				setMode("suggest");
				setNormalizedUrl(body.normalizedUrl || raw);
				setPluginCount(body.pluginCount || 0);
				setPhase("name");
			} catch (e) {
				if (unmountedRef.current) return;
				showToast("校验失败", cleanError(e), { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setImportProgress(null);
				}
			}
		};

		const confirm = async () => {
			if (busyRef.current) return;
			const name = mode === "custom" ? customName.trim() : suggested;
			if (!name) {
				showToast("名称不能为空", "请输入或选择分类标签名", { restart: false });
				return;
			}
			setBusy(true);
			try {
				const res = await api("/sources", {
					method: "POST",
					headers: { "X-UPH-Catalog-View": "compact" },
					body: JSON.stringify({ url: normalizedUrl || url.trim(), name }),
				});
				const openingArtwork = await loadCatalogOpeningArtwork(res.source?.id, isDark);
				if (unmountedRef.current) return;
				const count = res.pluginCount !== undefined ? res.pluginCount : pluginCount;
				showToast("插件源已添加", `分类「${name}」已创建，成功导入 ${count} 个插件`, { restart: false });
				await onAdded(res.source?.id, false, { ...res, openingArtwork });
			} catch (e) {
				if (unmountedRef.current) return;
				showToast("添加源失败", cleanError(e), { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setImportProgress(null);
				}
			}
		};

		const urlBusyLabel = isLocalPath(url) ? "正在解析…" : "正在安装…";
		const inlineBusyProgress = () => {
			if (!busy) return null;
			const hasDet = importProgress && typeof importProgress.percent === "number";
			return h("div", { className: "cpm-upload-inline-progress", key: "imp-prog" },
				hasDet && h("div", { className: "cpm-upload-progress-meta" },
					h("span", null, importProgress.detail || "正在导入文件…"),
					h("span", null, `${importProgress.percent}%`),
				),
				hasDet
					? h("progress", { className: "cpm-upload-progress", max: 100, value: importProgress.percent, "aria-label": "正在导入插件" })
					: h("progress", { className: "cpm-upload-progress", "aria-label": "正在导入插件" }),
				!hasDet && h("div", { className: "cpm-upload-status", role: "status", "aria-live": "polite", style: { marginTop: 0 } }, "正在导入文件，请勿关闭弹窗…"),
			);
		};

		return h("div", { className: "cpm-dialog" },
			h("div", {
				role: "dialog",
				"aria-modal": "true",
				"aria-labelledby": "cpm-dialog-title",
				className: "cpm-dialog-box cpm-source-dialog-box" + (phase === "upload" ? " cpm-upload-dialog" : "") + (isDragging ? " is-dragging" : ""),
				style: { position: "relative" },
				onClick: (e) => e.stopPropagation(),
				onDragEnter: (e) => {
					e.preventDefault();
					e.stopPropagation?.();
					if (phase === "upload" && !busyRef.current && !isDragging) setIsDragging(true);
				},
				onDragOver: (e) => {
					e.preventDefault();
					e.stopPropagation?.();
					try { if (e.dataTransfer) e.dataTransfer.dropEffect = phase === "upload" && !busyRef.current ? "copy" : "none"; } catch {}
					if (phase === "upload" && !busyRef.current && !isDragging) setIsDragging(true);
				},
				onDragLeave: (e) => {
					const target = e.currentTarget;
					if (target && e.relatedTarget && typeof target.contains === "function" && target.contains(e.relatedTarget)) {
						return;
					}
					// Chromium on Windows occasionally fires spurious dragleave(relatedTarget=null)
					// over nested drag ghosts while the pointer stays inside the dialog bounds.
					if (
						e.relatedTarget == null
						&& target
						&& typeof target.getBoundingClientRect === "function"
						&& typeof e.clientX === "number"
						&& typeof e.clientY === "number"
						&& (e.clientX !== 0 || e.clientY !== 0)
					) {
						const rect = target.getBoundingClientRect();
						if (
							rect && rect.width > 0 && rect.height > 0
							&& e.clientX > rect.left && e.clientX < rect.right
							&& e.clientY > rect.top && e.clientY < rect.bottom
						) {
							return;
						}
					}
					setIsDragging(false);
				},
				onDrop: (e) => {
					e.preventDefault();
					e.stopPropagation?.();
					setIsDragging(false);
					if (phase !== "upload" || busyRef.current) return;
					const file = e.dataTransfer?.files?.[0];
					const text = e.dataTransfer?.getData("text/plain")?.trim();
					const dropPath = file?.path || text;
					if (!dropPath && file && (/\.(zip|tgz|tar\.gz)$/i.test(file.name) || /^skill\.md$/i.test(file.name))) {
						// Web drop: no filesystem path available — upload the zip content instead.
						handleInspectLocalUpload(file);
					} else if (!dropPath && file) {
						showToast("无法读取拖入内容", "浏览器环境拿不到文件夹路径，请改为拖入 .zip 压缩包", { restart: false });
					} else if (dropPath) {
						if (/^https?:\/\//i.test(dropPath)) ensure(dropPath); else handleInspectLocal(dropPath);
					}
				},
			},
				phase === "upload" && [
					h("div", { className: "cpm-upload-header", key: "header" },
						h("h2", { className: "cpm-dialog-title", id: "cpm-dialog-title" }, "上传插件 / Skills"),
						h("p", { className: "cpm-upload-subtitle" }, "自动识别本地插件与独立 Skills"),
					),
					h("button", {
						className: "cpm-dropzone" + (busy ? " is-busy" : ""),
						type: "button",
						key: "dz",
						autoFocus: true,
						disabled: busy,
						"aria-busy": busy ? "true" : undefined,
						onClick: () => uploadInputRef.current && uploadInputRef.current.click(),
					},
						h("span", { className: "cpm-dropzone-icon", "aria-hidden": "true" },
							busy ? h("span", { className: "cpm-spin-ring", style: { width: 18, height: 18, borderWidth: 2 } }) : h(UploadDropIcon)
						),
						h("span", { className: "cpm-dropzone-title" }, busy
							? (uploadProgress?.stage === "uploading"
								? "正在流式上传文件…"
								: uploadProgress?.stage === "extracting"
									? "正在解压档案…"
									: (uploadProgress?.stage === "analyzing" || uploadProgress?.stage === "finalizing" || uploadProgress?.stage === "parsing")
										? "正在解析插件内容…"
										: "正在解压并解析文件…")
							: "拖入插件 / Skills，或点击上传"),
						busy
							? h("span", { className: "cpm-upload-progress-wrap" },
								h("span", { className: "cpm-upload-progress-meta" },
									h("span", null, uploadProgress?.stage === "uploading" && uploadProgress.total > 0
										? `${formatUploadBytes(uploadProgress.loaded)} / ${formatUploadBytes(uploadProgress.total)}`
										: (uploadProgress?.detail || uploadProgress?.filename || "正在校验本地路径与清单")),
									h("span", null, (typeof uploadProgress?.percent === "number" && (uploadProgress.total > 0 || uploadProgress.stage !== "uploading"))
										? `${uploadProgress.percent}%`
										: "请勿关闭弹窗"),
								),
								(typeof uploadProgress?.percent === "number" && (uploadProgress.total > 0 || uploadProgress.stage !== "uploading"))
									? h("progress", {
										className: "cpm-upload-progress",
										max: 100,
										value: uploadProgress.percent,
										"aria-label": uploadProgress?.stage === "uploading" ? "文件上传进度" : "文件解压与解析进度",
									})
									: h("progress", {
										className: "cpm-upload-progress",
										"aria-label": "正在解压与识别文件内容",
									}),
							)
							: h("span", { className: "cpm-dropzone-formats" },
								[".zip", ".tgz", ".tar.gz", "SKILL.md"].map((fmt) => h("span", { className: "cpm-dropzone-format", key: fmt }, fmt)),
							),
					),
					h("input", {
						key: "file",
						ref: uploadInputRef,
						type: "file",
						accept: ".zip,.tgz,.tar.gz,.md",
						"aria-label": "选择插件、市场或 Skills 文件",
						style: { display: "none" },
						onChange: (e) => {
							const f = e.target.files && e.target.files[0];
							if (f) handleInspectLocalUpload(f);
							e.target.value = "";
						},
					}),
					busy && h("div", { className: "cpm-upload-status", role: "status", "aria-live": "polite", key: "status" },
						uploadProgress?.stage === "uploading"
							? `正在上传${uploadProgress?.filename ? `「${uploadProgress.filename}」` : "文件"}，上传与解析完成前无法关闭…`
							: (uploadProgress?.stage === "extracting" || uploadProgress?.stage === "analyzing" || uploadProgress?.stage === "finalizing" || uploadProgress?.stage === "parsing")
								? (uploadProgress.detail ? `${uploadProgress.detail}，请勿关闭弹窗…` : "正在解压并识别插件内容，请勿关闭弹窗…")
								: "正在读取并解析本地内容，完成前无法关闭…"
					),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: onCancel }, "取消"),
					),
					h("div", {
						key: "drag-overlay",
						className: "cpm-source-drag-overlay" + (isDragging ? " is-visible" : ""),
						"aria-hidden": isDragging ? undefined : "true",
					}),
					h("div", {
						key: "drag-content",
						className: "cpm-source-drag-content" + (isDragging ? " is-visible" : ""),
						"aria-hidden": isDragging ? undefined : "true",
					},
						h("span", { className: "cpm-dropzone-icon", "aria-hidden": "true" }, h(UploadDropIcon)),
						h("div", { className: "cpm-source-drag-title" }, "释放以解析插件 / Skills"),
					),
				],
				phase === "url" && [
					h("div", { className: "cpm-dialog-title", id: "cpm-dialog-title", key: "title" }, "添加插件市场"),
					h("div", { className: "cpm-field", key: "f" },
						h("label", { htmlFor: "cpm-source-url", style: { marginBottom: 6, display: "block" } }, "Git 仓库地址（Claude / Codex 市场或插件）"),
						h("div", { className: "cpm-input-wrap" },
							h("input", {
								id: "cpm-source-url",
								className: "cpm-input",
								type: "text",
								autoComplete: "off",
								spellCheck: false,
								placeholder: "输入 Git 地址，如 https://github.com/... 或 owner/repo",
								value: url,
								onChange: (e) => setUrl(e.target.value),
								onKeyDown: (e) => {
									if (e.key === "Enter" && !busy && url.trim()) ensure();
								},
								autoFocus: true,
							}),
							h(ClearBtn, { value: url, onClear: () => setUrl("") }),
						),
					),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", disabled: busy, onClick: onCancel }, "取消"),
						h("button", { className: "cpm-btn cpm-btn-primary", disabled: busy || !url.trim(), onClick: ensure }, busy ? urlBusyLabel : "下一步"),
					),
				],
				phase === "local-preview" && localPreview && localPreview.kind === "marketplace" && [
					previewHeader(
						localPreview,
						"marketplace",
						mode === "local" && localPreview.localTabName
							? `检测到 marketplace 清单，将直接合并到「${localPreview.localTabName}」标签页`
							: undefined,
					),
					previewBody(localPreview, {
						noun: "插件",
						source: mode === "local" && localPreview.localTabName ? `加入「${localPreview.localTabName}」` : "导入后可逐个安装",
						ariaLabel: "市场中识别到的插件",
						muted: true,
						flagOf: (p) => formatVersionBadge(p.version),
					}),
					h("fieldset", { className: "cpm-radio-fieldset", key: "group" },
						h("legend", { className: "cpm-source-prompt-label" },
							localPreview.localTabName ? "选择该市场插件的添加方式" : "为这个市场起一个分类标签名",
						),
						h("div", { className: "cpm-radio-group" },
							localPreview.localTabName && renderChoiceCard({
								groupName: "cpm-market-mode",
								value: "local",
								selected: mode === "local",
								onSelect: () => setMode("local"),
								title: "加入本地插件标签",
								badge: localPreview.localConflicts?.length > 0 && h(
									"span",
									{ className: "cpm-conflict-pill" },
									`${localPreview.localConflicts.length} 项同名冲突`,
								),
								desc: ["直接合并到已有标签：", h("span", { className: "cpm-tag-preview", key: "tag" }, localPreview.localTabName)],
							}),
							renderChoiceCard({
								groupName: "cpm-market-mode",
								value: "suggest",
								selected: mode === "suggest",
								onSelect: () => setMode("suggest"),
								title: "使用推荐市场名",
								desc: [
									"分类标签名：",
									// Only the market's own name: falling back to the local
									// tab's label would show a name the server rejects as taken.
									h("span", { className: "cpm-tag-preview", key: "tag" }, suggested || "（未提供，请自行命名）"),
								],
							}),
							renderChoiceCard({
								groupName: "cpm-market-mode",
								value: "custom",
								selected: mode === "custom",
								onSelect: () => { setMode("custom"); if (customInputRef.current) customInputRef.current.focus(); },
								title: "我自己命名",
								desc: "自定义简短易记的分类导航标签名：",
								children: h("div", { className: "cpm-input-wrap" },
									h("input", {
										ref: customInputRef,
										className: "cpm-input cpm-source-custom-input",
										value: customName,
										autoComplete: "off",
										placeholder: "输入自定义标签名",
										onChange: (e) => { setCustomName(e.target.value); setMode("custom"); },
										onFocus: () => setMode("custom"),
										onClick: (e) => e.stopPropagation(),
									}),
									h(ClearBtn, { value: customName, onClear: () => setCustomName("") }),
								),
							}),
						),
					),
					inlineBusyProgress(),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: () => { discardStagedUpload(localPreview?.payload?.uploadId); setLocalPreview(null); setPhase(initialPhase || "url"); } }, "返回"),
						h("button", {
							className: "cpm-btn cpm-btn-primary",
							disabled: busy || (mode === "custom" ? !customName.trim() : mode === "suggest" ? !suggested : false),
							onClick: () => {
								if (mode === "local") {
									const conflicts = localPreview.localConflicts || [];
									if (conflicts.length > 0) {
										const lead = conflicts[0];
										const matchedPlugin = (localPreview.plugins || []).find((p) => p.name === lead.name) || localPreview.plugin;
										setLocalDuplicate({
											plugin: {
												...matchedPlugin,
												name: lead.name,
												displayName: lead.displayName || matchedPlugin?.displayName || lead.name,
												version: lead.newVersion ?? matchedPlugin?.version,
											},
											plugins: localPreview.plugins,
											conflicts,
											existingVersion: lead.existingVersion,
											existingUpdatedAt: lead.existingUpdatedAt,
											localTabName: localPreview.localTabName,
											target: "local",
											payload: localPreview.payload,
											kind: "marketplace",
										});
										setLocalPreview(null);
										setPhase("local-duplicate");
										return;
									}
									handleImportLocal(localPreview.payload, false, undefined, "marketplace", undefined, "local");
									return;
								}
								handleImportLocal(localPreview.payload, false, mode === "custom" ? customName.trim() : suggested, "marketplace");
							},
						}, busy ? "正在导入…" : "确认添加"),
					),
				],
				phase === "local-preview" && localPreview && localPreview.kind === "skills" && [
					previewHeader(localPreview, "skills"),
					// One SKILL.md is one skill, so the common upload gets a single card
					// with no frame around a frame. A folder of skills still lists them.
					previewBody(localPreview, {
						noun: "技能", source: "加入 Skills 标签页", ariaLabel: "识别到的技能",
						flagOf: (p) => (localPreview.takenSkillNames?.includes(p.name) ? "同名" : null),
					}),
					// The name already answers to a skill, so DSH would keep using that
					// copy. Overwriting replaces it in the DSH root, which outranks the
					// agents root, so one switch controls one command again.
					localPreview.takenSkillNames?.length && h("div", { className: "cpm-source-prompt-label", key: "prompt", style: { color: "#d97706" } },
						`已存在同名 Skill：${localPreview.takenSkillNames.join("、")}。覆盖后将使用你上传的这份`),
					inlineBusyProgress(),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: () => { discardStagedUpload(localPreview?.payload?.uploadId); setLocalPreview(null); setPhase(initialPhase || "url"); } }, "取消"),
						localPreview.takenSkillNames?.length
							? h("button", {
								className: "cpm-btn cpm-btn-primary",
								disabled: busy,
								onClick: () => handleImportLocal(localPreview.payload, true, undefined, "skills", localPreview.takenSkillNames),
							}, busy ? "正在覆盖…" : "覆盖")
							: h("button", {
								className: "cpm-btn cpm-btn-primary",
								disabled: busy,
								onClick: () => handleImportLocal(localPreview.payload, false, undefined, "skills"),
							}, busy ? "正在导入…" : "确认添加"),
					),
				],
				phase === "local-preview" && localPreview && localPreview.kind !== "marketplace" && localPreview.kind !== "skills" && [
					previewHeader(localPreview, "plugin"),
					// One plugin is shown as that plugin. Only a multi-plugin folder
					// needs the framed, scrollable list.
					previewBody(localPreview, {
						noun: "插件", ariaLabel: "识别到的插件", muted: true,
						source: localPreview.localTabName ? `加入「${localPreview.localTabName}」` : "将新建本地插件标签",
						flagOf: (p) => formatVersionBadge(p.version),
					}),
					localPreview.localTabName
						? null
						: h("fieldset", { className: "cpm-radio-fieldset", key: "group" },
							h("legend", { className: "cpm-source-prompt-label" }, "请选择本地插件分类标签的显示名称："),
							h("div", { className: "cpm-radio-group" },
								renderChoiceCard({
									groupName: "cpm-local-tab-name",
									value: "本地插件",
									selected: localName === "本地插件",
									onSelect: () => setLocalName("本地插件"),
									title: "使用中文名",
									desc: ["分类标签名：", h("span", { className: "cpm-tag-preview", key: "tag" }, "本地插件")],
								}),
								renderChoiceCard({
									groupName: "cpm-local-tab-name",
									value: "Local Plugins",
									selected: localName === "Local Plugins",
									onSelect: () => setLocalName("Local Plugins"),
									title: "使用英文名",
									desc: ["分类标签名：", h("span", { className: "cpm-tag-preview", key: "tag" }, "Local Plugins")],
								}),
							),
						),
					inlineBusyProgress(),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: () => { discardStagedUpload(localPreview?.payload?.uploadId); setLocalPreview(null); setPhase(initialPhase || "url"); } }, "返回"),
						h("button", {
							className: "cpm-btn cpm-btn-primary",
							disabled: busy,
							onClick: () => handleImportLocal(localPreview.payload, false, localPreview.localTabName ? undefined : localName),
						}, busy ? "正在导入…" : "确认添加"),
					),
				],
				phase === "local-duplicate" && localDuplicate && [
					h("div", { className: "cpm-source-header", key: "header" },
						h("h2", { className: "cpm-source-header-title cpm-dup-title", id: "cpm-dialog-title" }, "存在同名插件 / Skills"),
						h("div", { className: "cpm-source-meta-row" },
							h("span", { className: "cpm-source-repo-text" }, localDuplicate.plugin.name),
							localDuplicate.localTabName && h("span", { className: "cpm-source-meta-sep" }, "·"),
							localDuplicate.localTabName && h("span", { className: "cpm-source-count-text" }, `目标标签：${localDuplicate.localTabName}`),
						),
					),
					h("div", { className: "cpm-dup-body", key: "info" },
						localDuplicate.conflicts?.length > 1
							? [
								h("div", { key: "desc", className: "cpm-dup-multi-lead" },
									`已有 ${localDuplicate.conflicts.length} 个同名插件将被新版本覆盖`),
								h("ul", { className: "cpm-local-dup-list", key: "clist" }, localDuplicate.conflicts.map((c) => {
									const oldVer = formatVersionBadge(c.existingVersion) || "未声明";
									const newVer = formatVersionBadge(c.newVersion) || "未声明";
									return h("li", { className: "cpm-local-dup-item", key: c.name },
										h("span", { className: "cpm-local-dup-item-name" }, c.displayName || c.name),
										h("span", { className: "cpm-local-dup-item-vers" },
											h("span", null, oldVer),
											h("span", { "aria-hidden": "true" }, "→"),
											h("span", { className: "cpm-local-dup-item-new" }, newVer),
										),
									);
								})),
							]
							: [
								h("div", { key: "top", className: "cpm-dup-identity" },
									h(PluginIcon, { plugin: localDuplicate.plugin, isDark }),
									h("div", { className: "cpm-dup-name" }, localDuplicate.plugin.displayName || localDuplicate.plugin.name),
								),
								h("div", { className: "cpm-dup-compare", key: "grid" },
									h("div", { className: "cpm-dup-ver-col" },
										h("div", { className: "cpm-dup-ver-label" }, "当前版本"),
										h("div", { className: "cpm-dup-ver-value" }, formatVersionBadge(localDuplicate.existingVersion) || "未声明"),
										h("div", { className: "cpm-dup-ver-sub" }, localDuplicate.existingUpdatedAt ? new Date(localDuplicate.existingUpdatedAt).toLocaleDateString() : "已存在"),
									),
									h("span", { className: "cpm-dup-arrow", "aria-hidden": "true" },
										h("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" },
											h("path", { d: "M5 12h14" }),
											h("path", { d: "M13 6l6 6-6 6" }),
										),
									),
									h("div", { className: "cpm-dup-ver-col" },
										h("div", { className: "cpm-dup-ver-label" }, "新导入版本"),
										h("div", { className: "cpm-dup-ver-value is-new" }, formatVersionBadge(localDuplicate.plugin.version) || "未声明"),
										h("div", { className: "cpm-dup-ver-sub" }, "准备覆盖"),
									),
								),
							],
						!localDuplicate.conflicts?.length && localDuplicate.plugins?.length > 1 && h("ul", { className: "cpm-local-dup-list" }, localDuplicate.plugins.map((p) => h("li", { className: "cpm-local-dup-item", key: p.name }, h("span", { className: "cpm-local-dup-item-name" }, p.displayName || p.name), formatVersionBadge(p.version) && h("span", { className: "cpm-local-dup-item-vers" }, formatVersionBadge(p.version))))),
					),
					inlineBusyProgress(),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", autoFocus: true, disabled: busy, onClick: () => { discardStagedUpload(localDuplicate?.payload?.uploadId); setLocalDuplicate(null); setPhase(initialPhase || "url"); } }, "取消"),
						h("button", {
							className: "cpm-btn cpm-btn-primary",
							disabled: busy,
							onClick: () => handleImportLocal(localDuplicate.payload, true, undefined, localDuplicate.kind, undefined, localDuplicate.target),
						}, busy ? "正在覆盖…" : "覆盖更新"),
					),
				],
				phase === "name" && [
					h("div", { className: "cpm-source-header", key: "header" },
						h("div", { className: "cpm-source-header-title" }, "命名插件源分类标签"),
						h("div", { className: "cpm-source-meta-row" },
							h("div", { className: "cpm-source-live-dot" }),
							h("span", { className: "cpm-source-repo-text" },
								h("svg", { width: 13, height: 13, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round", style: { opacity: 0.75, flexShrink: 0 } },
									h("line", { x1: "6", y1: "3", x2: "6", y2: "15" }),
									h("circle", { cx: "18", cy: "6", r: "3" }),
									h("circle", { cx: "6", cy: "18", r: "3" }),
									h("path", { d: "M18 9a9 9 0 0 1-9 9" })
								),
								repoLabel || "Git Repository"
							),
							h("span", { className: "cpm-source-meta-sep" }, "·"),
							h("span", { className: "cpm-source-count-text" }, `${pluginCount} 个可用插件`)
						),
					),
					h("fieldset", { className: "cpm-radio-fieldset", key: "group" },
						h("legend", { className: "cpm-source-prompt-label" }, "请选择或输入在顶部导航栏中的显示名称："),
						h("div", { className: "cpm-radio-group" },
							renderChoiceCard({
								groupName: "cpm-git-source-name",
								value: "suggest",
								selected: mode === "suggest",
								onSelect: () => setMode("suggest"),
								title: "使用推荐市场名",
								desc: ["分类标签名：", h("span", { className: "cpm-tag-preview", key: "tag" }, suggested)],
							}),
							renderChoiceCard({
								groupName: "cpm-git-source-name",
								value: "custom",
								selected: mode === "custom",
								onSelect: () => { setMode("custom"); if (customInputRef.current) customInputRef.current.focus(); },
								title: "我自己命名",
								desc: "自定义简短易记的分类导航标签名：",
								children: h("div", { className: "cpm-input-wrap" },
									h("input", {
										ref: customInputRef,
										className: "cpm-input cpm-source-custom-input",
										value: customName,
										autoComplete: "off",
										placeholder: "输入自定义标签名",
										onChange: (e) => { setCustomName(e.target.value); setMode("custom"); },
										onFocus: () => setMode("custom"),
										onClick: (e) => e.stopPropagation(),
										onKeyDown: (e) => {
											if (e.key === "Enter" && !e.nativeEvent.isComposing && !busy && customName.trim()) confirm();
										}
									}),
									h(ClearBtn, { value: customName, onClear: () => setCustomName("") }),
								),
							}),
						),
					),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: () => setPhase("url") }, "上一步"),
						h("button", { className: "cpm-btn cpm-btn-primary", disabled: busy || (mode === "custom" && !customName.trim()), onClick: confirm }, busy ? "正在准备市场…" : "确认添加"),
					),
				],
			),
		);
	}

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
		if (token || pluginOwned) return { authorization: token ? "Bearer " + token : form.savedBearerHeader };
		return { keepBearer: true };
	}

	function mcpUrlChange(form, url) {
		// A partial edit can still contain most of the original secret.
		return form.savedBearerUrl && form.url.trim() !== url.trim() ? { url, bearerToken: "" } : { url };
	}

	function McpBearerInput({ form, onChange, idPrefix }) {
		// Only this editor loads the saved token. Keep it out of the form draft
		// until a native input event actually changes the password.
		const sameUrl = canReuseMcpBearer(form);
		const retained = sameUrl && !form.bearerToken;
		const [saved, setSaved] = useState(() => {
			if (!retained || form.native) return null;
			if (form.savedBearerHeader) return { token: form.savedBearerHeader.replace(/^Bearer\s+/i, "") };
			return { pending: true };
		});
		const [shown, setShown] = useState(false);
		const request = useRef(null);
		const cancelRead = useCallback(() => {
			request.current?.abort();
			request.current = null;
		}, []);
		const read = useCallback(async () => {
			const controller = new AbortController();
			request.current = controller;
			try {
				const { token } = await api("/mcps/reveal-bearer", {
					method: "POST", signal: controller.signal,
					json: { name: form.savedBearerName, url: form.savedBearerUrl },
				});
				if (!token) throw new Error();
				if (request.current === controller) setSaved({ token });
			} catch {
				if (request.current === controller) {
					setShown(false);
					setSaved({ failed: true });
				}
			} finally {
				if (request.current === controller) request.current = null;
			}
		}, [form.savedBearerName, form.savedBearerUrl]);
		useEffect(() => {
			if (saved?.pending) void read();
			return cancelRead;
		}, [saved?.pending, read, cancelRead]);

		const toggle = () => {
			if (saved?.pending && shown) {
				cancelRead();
				setSaved({ cancelled: true });
			} else if (saved?.failed || saved?.cancelled) {
				setSaved({ pending: true });
			}
			setShown(!shown);
		};
		const issue = form.bearerToken.trim() && mcpBearerTokenProblem(form);
		const readErrorId = saved?.failed ? idPrefix + "-bearer-read-error" : undefined;
		let placeholder = "例如 sk-abc123，无需加 Bearer 前缀";
		if (saved?.pending) placeholder = "正在读取令牌…";
		else if (saved?.failed || saved?.cancelled) placeholder = "点击眼睛重试或输入新令牌";
		else if (retained) placeholder = "留空保留已保存的令牌";
		else if (form.savedBearerUrl && !sameUrl) placeholder = "URL 已更改，请重新输入令牌，无需加 Bearer 前缀";
		return h("div", { className: "cpm-mcp-control" },
			h(McpValueInput, {
				toggleable: true, hidden: !shown || !!saved?.pending, onToggle: toggle,
				subject: "令牌", pending: !!saved?.pending && shown,
				input: {
					id: idPrefix + "-bearer", "aria-label": "Bearer Token", autoComplete: "off", spellCheck: false,
					"aria-description": saved?.token ? "令牌已保存，留空保持不变" : undefined,
					"aria-describedby": readErrorId,
					"aria-invalid": !!issue, "aria-busy": !!saved?.pending,
					value: saved?.token ?? form.bearerToken, placeholder,
					onChange: (event) => {
						cancelRead();
						const bearerToken = event.target.value;
						if (!bearerToken || saved?.pending) setShown(false);
						setSaved(null);
						onChange({ bearerToken });
					},
				},
			}),
			issue && h("small", { role: "alert", className: "cpm-mcp-inline-error" }, issue),
			saved?.failed && h("small", { id: readErrorId, role: "alert", className: "cpm-mcp-inline-error" }, "无法读取已保存的令牌，请重试或输入新令牌"),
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
							discoverAuth: false,
							bearerToken: "",
							oauth: value === "bearer" ? "none" : value,
							// Collapse blank rows on entry only. Keep populated headers for conflict checks.
							...(value === "bearer" && !form.headersList.some(row => row.key.trim() || row.value.trim())
								? { headersList: [] } : {}),
						}),
					}),
				),
			),
			form.bearer && h("div", { className: "cpm-mcp-row" },
				h("label", { className: "cpm-mcp-label", htmlFor: idPrefix + "-bearer" }, "Bearer Token"),
				// Reset visibility whenever mcpUrlChange clears a destination's credential.
				h(McpBearerInput, { key: form.savedBearerUrl ? form.url.trim() : "new", form, onChange, idPrefix }),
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
		const errorId = React.useId();
		const json = asJson || !canShowRows;
		const firstEmpty = json ? -1 : args.indexOf("");
		const write = (items) => onChange({ args: JSON.stringify(items) });
		return h("div", { className: "cpm-mcp-row" },
			h("div", { className: "cpm-mcp-label" }, "Arguments"),
			h("div", { className: "cpm-mcp-control" },
				json ? h("input", {
					className: "cpm-mcp-input" + (error ? " is-invalid" : ""), "aria-label": "参数 JSON",
					"aria-invalid": !!error, "aria-describedby": error ? errorId : undefined,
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
				error && h("small", { id: errorId, role: "alert", className: "cpm-mcp-inline-error" }, error),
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
	function DetailView({ plugin, pluginRecord, iconPlugin, artwork, displayedIcons, isDark, installing = false, canDeleteLocal = false, localSourceName = "Local Plugins", onBack, onInstall, onRemove, onDeleteLocal, onManage, onTogglePlugin, showToast, containerRef, scrollState }) {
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
		// A variant's raw skills can be file paths. Only the resolved detail
		// describes its available skills, including an explicitly empty scope.
		let skills = Array.isArray(plugin.detail?.skills) ? plugin.detail.skills : [];
		if (!skills.length && (!plugin.skillVariant || installed)) {
			if (Array.isArray(plugin.skills) && plugin.skills.length) skills = plugin.skills;
			else if (Array.isArray(pluginRecord?.skills)) skills = pluginRecord.skills;
		}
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
							displayedIcons,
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
				author && h("div", { className: "cpm-by" }, `by ${author}`),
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
				plugin.detail?.connectorWarning && h("p", { className: "cpm-skill-warning", role: "alert" }, plugin.detail.connectorWarning),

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

	function groupAgentTools(tools) {
		const names = (Array.isArray(tools) ? tools : [tools])
			.flatMap(value => typeof value === "string" ? value.split(/,(?![^()]*\))/) : [])
			.map(name => name.trim()).filter(Boolean);
		const groups = new Map();
		for (const fullName of names) {
			const separator = fullName.startsWith("mcp__") ? fullName.indexOf("__", 5) : -1;
			const qualified = separator > 5 && separator + 2 < fullName.length;
			const namespace = qualified ? fullName.slice(0, separator) : "";
			if (!groups.has(namespace)) groups.set(namespace, { namespace, tools: [] });
			groups.get(namespace).tools.push({ fullName, name: qualified ? fullName.slice(separator + 2) : fullName });
		}
		return [...groups.values()];
	}

	function AgentCard({ agent }) {
		const info = agent && typeof agent === "object" ? agent : {};
		const file = typeof agent === "string" ? agent : info.file || info.name || "Agent";
		const name = info.displayName || info.name || file.replace(/\.[^.]+$/, "");
		const rawDescription = info.description || "Autonomous sub-agent workflow";
		const description = [">", "|", ">-", "|-"].includes(rawDescription) ? "Autonomous sub-agent workflow" : rawDescription;
		const groups = groupAgentTools(info.tools);
		const count = groups.reduce((total, group) => total + group.tools.length, 0);
		return h("li", { className: "cpm-agent-item" },
			h("div", { className: "cpm-agent-header" },
				h("h3", { className: "cpm-agent-name" }, name),
				h("div", { className: "cpm-agent-meta" },
					h("span", null, "Subagent"),
					info.model && h("span", { className: "cpm-agent-model" }, info.model),
					count > 0 && h("span", null, `${count} ${count === 1 ? "tool" : "tools"}`))),
			h("div", { className: "cpm-agent-description" }, h(SmartMarkdown, { text: description })),
			count > 0 && h("div", { className: "cpm-agent-tools" },
				groups.map(group => h("div", { key: group.namespace, className: "cpm-agent-tool-group" },
					h("span", { className: "cpm-agent-tool-source" }, group.namespace || "Tools"),
					h("ul", { className: "cpm-agent-tool-list", "aria-label": group.namespace || "Tools" },
						group.tools.map((tool, index) => h("li", { key: index },
							h("code", { className: "cpm-agent-tool", "aria-label": tool.fullName, "data-tool-name": tool.fullName }, tool.name))))))));
	}

	class ErrorBoundary extends React.Component {
		constructor(props) {
			super(props);
			this.state = { hasError: false, error: null };
		}
		static getDerivedStateFromError(error) {
			return { hasError: true, error };
		}
		componentDidCatch(error, errorInfo) {
			console.error("UniversalPluginHub error caught by ErrorBoundary:", error, errorInfo);
		}
		render() {
			if (this.state.hasError) {
				return h("div", { style: { padding: 32, color: "#ef4444", fontSize: 13, fontFamily: "sans-serif" } },
					h("div", { style: { fontWeight: 600, fontSize: 15, marginBottom: 8 } }, "插件视图运行异常"),
					h("pre", { style: { background: "rgba(0,0,0,0.06)", padding: 12, borderRadius: 6, overflow: "auto", maxHeight: 300, whiteSpace: "pre-wrap", color: "#b91c1c" } },
						String(this.state.error?.stack || this.state.error?.message || this.state.error)
					),
					h("button", {
						className: "cpm-btn cpm-btn-primary",
						style: { marginTop: 12 },
						onClick: () => this.setState({ hasError: false, error: null })
					}, "重试恢复"),
				);
			}
			return this.props.children;
		}
	}

	// ────────────────────────────── Main sidebar & panel entry ──────────────────────────────
	// DSH's keyed slot adds a display:contents anchor around the fallback row.
	const TOOL_CALL_ROW = ':is([data-chat-call-id], [data-chat-call-id] > [data-slot="tool.call.toolview"]) > [data-variant="others"]';

	function iconNeedsClipping(image, context) {
		if (!context || !image.naturalWidth || !image.naturalHeight) return true;
		const size = 16;
		const scale = size / Math.max(image.naturalWidth, image.naturalHeight);
		const width = image.naturalWidth * scale, height = image.naturalHeight * scale;
		try {
			context.clearRect(0, 0, size, size);
			context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
			const { data } = context.getImageData(0, 0, size, size);
			const opaque = (x, y) => data[(y * size + x) * 4 + 3] >= 235;
			// A filled tile reaches both sides of each edge, even if the source
			// has transparent corners. A circle or a loose mark does not.
			return [2, 13].every(point => opaque(point, 1) && opaque(point, 14)
				&& opaque(1, point) && opaque(14, point));
		} catch {
			// Keep the existing tile shape when pixels cannot be read.
			if (context.canvas) context.canvas.width = size;
			return true;
		}
	}

	function toolCallIconCss(names, url, clip = false) {
		const selectors = [];
		for (const name of names) {
			if (!/^mcp__[A-Za-z0-9_-]{1,59}$/.test(name)) continue;
			// DSH ToolCallTree → generic ToolRow → collapsed DisclosureRow.
			// The idle span fades on hover, so the native chevron still wins.
			const row = `${TOOL_CALL_ROW}[data-tool="${name}"]:not([data-state="error"], [data-state="stopped"]) > div:not([data-open]) > [data-disclosure-header] > [data-disclosure-row]`;
			const leading = `${row} > span:first-child`;
			selectors.push(`${leading} > svg:only-child`, `${leading} > span:first-child > svg:only-child`);
		}
		if (!selectors.length) return "";
		const corners = clip ? `
					border-radius: var(--cpm-icon-tile-radius);
					@supports (corner-shape: squircle) {
						border-radius: 50%;
						corner-shape: var(--cpm-icon-corner-shape);
					}` : "";
		return `@media (forced-colors: none) {
			${selectors.join(",\n")} {
					background: url(${JSON.stringify(url)}) center / contain no-repeat;${corners}
			}
			${selectors.map(selector => `${selector} > *`).join(",\n")} { opacity: 0; }
		}`;
	}

	function formatToolCallLabel(name, summary, pluginName, rawName) {
		if (summary !== name && !summary.startsWith(name + " · ")) return summary;
		const label = `${pluginName} MCP ${rawName.replace(/_+/g, " ").trim()}`;
		return label + summary.slice(name.length);
	}

	function createToolCallLabels(onRow) {
		const rowSelector = `${TOOL_CALL_ROW}[data-tool]`;
		const headerSelector = ':scope > div > [data-disclosure-header] > [data-disclosure-row]';
		const shimmerAttribute = "data-shimmer-text";
		const summaryAttribute = "data-uph-tool-summary";
		const brandKey = "uph-mcp-brand";
		const registry = globalThis.CSS?.highlights;
		const brandHighlight = registry && typeof Highlight === "function" ? new Highlight() : null;
		if (brandHighlight) registry.set(brandKey, brandHighlight);
		const changes = new Map();
		let labelsByName = new Map();
		let observedTextRows = new WeakSet();
		const read = (node, attribute) => attribute ? node.getAttribute(attribute) : node.data;
		const write = (node, attribute, value) => {
			if (!attribute) node.data = value;
			else if (value === null) node.removeAttribute(attribute);
			else node.setAttribute(attribute, value);
		};

		function restoreChange(node) {
			const change = changes.get(node);
			if (!change) return;
			const { attribute, original, label, brandRange } = change;
			if (brandRange) brandHighlight.delete(brandRange);
			if (node.isConnected && read(node, attribute) === label) write(node, attribute, original);
			changes.delete(node);
		}

		function restore() {
			observer?.disconnect();
			observedTextRows = new WeakSet();
			for (const node of changes.keys()) restoreChange(node);
		}

		function updateRow(row) {
			const name = row.getAttribute("data-tool");
			if (name?.startsWith("mcp__")) onRow?.(name);
			const identity = labelsByName.get(name);
			if (!identity && !row.querySelector(`[${summaryAttribute}]`)) return;
			if (identity && observer && !observedTextRows.has(row)) {
				observer.observe(row, { subtree: true, characterData: true });
				observedTextRows.add(row);
			}
			const header = row.querySelector(headerSelector);
			if (!header) return;
			for (const summary of header.querySelectorAll("[data-shimmer-decoration] + *")) {
				const shimmer = summary.querySelector(`[${shimmerAttribute}]`);
				const node = shimmer || document.createTreeWalker(summary, 4).nextNode();
				if (!node || !identity) {
					if (node) restoreChange(node);
					restoreChange(summary);
					continue;
				}
				const attribute = shimmer ? shimmerAttribute : null;
				const original = read(node, attribute);
				const label = formatToolCallLabel(name, original, identity.pluginName, identity.rawName);
				if (label === original) {
					if (changes.get(node)?.label !== original) {
						restoreChange(node);
						restoreChange(summary);
					}
					continue;
				}
				restoreChange(node);
				write(node, attribute, label);
				let brandRange;
				if (brandHighlight && !attribute) {
					brandRange = document.createRange();
					brandRange.setStart(node, 0);
					brandRange.setEnd(node, identity.pluginName.length + " MCP".length);
					brandHighlight.add(brandRange);
				}
				changes.set(node, { attribute, original, label, brandRange });
				if (!changes.has(summary)) {
					changes.set(summary, { attribute: summaryAttribute, original: read(summary, summaryAttribute), label: "" });
					write(summary, summaryAttribute, "");
				}
			}
		}

		const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(records => {
			const rows = new Set();
			for (const { target, addedNodes } of records) {
				const element = target.nodeType === 1 ? target : target.parentElement;
				const row = element?.closest(rowSelector);
				if (row) rows.add(row);
				for (const node of addedNodes) {
					if (node.nodeType !== 1) continue;
					if (node.matches(rowSelector)) rows.add(node);
					for (const child of node.querySelectorAll(rowSelector)) rows.add(child);
				}
			}
			for (const row of rows) if (row.isConnected) updateRow(row);
			if (records.some(record => record.removedNodes.length)) {
				for (const node of changes.keys()) if (!node.isConnected) restoreChange(node);
			}
		});

		return {
			update(groups) {
				restore();
				labelsByName = new Map(groups.flatMap(({ plugin, tools }) =>
					tools.map(({ name, rawName }) => [name, { pluginName: plugin.displayName || plugin.name, rawName }])
				));
				if ((!labelsByName.size && !onRow) || !observer || !document.body) return;
				for (const row of document.querySelectorAll(rowSelector)) updateRow(row);
				observer.observe(document.body, {
					childList: true, subtree: true,
					attributes: true, attributeFilter: [shimmerAttribute, "data-tool"],
				});
			},
			dispose() {
				restore();
				if (brandHighlight && registry.get(brandKey) === brandHighlight) registry.delete(brandKey);
			},
		};
	}

	function installToolCallIcons(ctx) {
		const style = document.createElement("style");
		style.dataset.plugin = "universal-plugin-hub";
		style.dataset.uphToolCallIcons = "";
		const chatCss = `
[data-disclosure-row] [data-shimmer-decoration]:has(+ [data-uph-tool-summary]),
[data-disclosure-row] :has(+ [data-shimmer-decoration] + [data-uph-tool-summary]) {
	display: none;
}
@media (forced-colors: none) {
	::highlight(uph-mcp-brand) { color: #4D6BFE; }
}`;
		style.textContent = chatCss;
		document.head.append(style);
		const labels = createToolCallLabels(onRow);
		const images = new Map();
		const byName = new Map();
		const mcpRowSelector = `${TOOL_CALL_ROW}[data-tool^="mcp__"]`;
		let disposed = false;
		let request;
		let checkedAt = -Infinity;
		let current = "";
		let generation = 0;
		const refreshInterval = 10000;
		let iconContext;

		function getIconContext() {
			if (iconContext !== undefined) return iconContext;
			const canvas = document.createElement("canvas");
			canvas.width = canvas.height = 16;
			return iconContext = canvas.getContext?.("2d", { willReadFrequently: true }) ?? null;
		}

		function decodeIcon(url, warm) {
			if (!images.has(url)) {
				const image = new Image();
				if (warm) image.fetchPriority = "low";
				image.src = url;
				const decoded = image.decode().then(() => ({ clip: iconNeedsClipping(image, getIconContext()) }), () => {
					if (images.get(url) === decoded) images.delete(url);
					return null;
				});
				if (images.size >= 128) images.delete(images.keys().next().value);
				images.set(url, decoded);
			}
			return images.get(url);
		}

		async function publishIcon(group, warm = false) {
			const revision = generation;
			const candidates = warm ? group.urls.slice(0, 1) : group.urls;
			for (const url of candidates) {
				if (disposed || revision !== generation || group.published) return;
				const icon = await decodeIcon(url, warm);
				if (!icon) continue;
				if (disposed || revision !== generation || group.published) return;
				const rule = toolCallIconCss(group.names, url, icon.clip);
				if (rule && style.sheet) style.sheet.insertRule(rule, style.sheet.cssRules.length);
				group.published = true;
				return;
			}
		}

		function onRow(name) {
			const group = byName.get(name);
			const now = Date.now();
			if (group && !group.loading && !group.published && now >= (group.retryAt ?? 0)) {
				group.loading = true;
				void publishIcon(group).catch(() => {}).finally(() => {
					group.loading = false;
					if (!group.published) group.retryAt = Date.now() + refreshInterval;
				});
			}
			if (now - checkedAt >= refreshInterval) void refresh();
		}

		function setGroups(groups, dark, warmInline = false) {
			const signature = JSON.stringify([dark, groups]);
			if (signature === current) return [];
			generation++;
			current = signature;
			byName.clear();
			style.textContent = chatCss;
			// Boot data can style restored conversations before the metadata request completes.
			let warmCount = 0;
			let warmBytes = 0;
			const warming = [];
			for (const { plugin, tools } of groups) {
				const names = tools.map(tool => tool.name);
				const urls = getPluginIconCandidates(plugin, dark)
					.flatMap(url => [plugin.icons?.previews?.[url], url]).filter(Boolean);
				const group = { names, urls };
				for (const name of names) byName.set(name, group);
				const inline = urls[0];
				if (warmInline && warmCount < 12 && inline?.startsWith("data:image/") && warmBytes + inline.length <= 256 * 1024) {
					warmCount++;
					warmBytes += inline.length;
					warming.push(publishIcon(group, true).catch(() => {}));
				}
			}
			labels.update(groups);
			return warming;
		}

		async function refresh() {
			if (disposed || request || document.hidden) return;
			const controller = new AbortController();
			request = controller;
			checkedAt = Date.now();
			try {
				const { groups } = await api("/tool-call-icons", { cache: "no-store", signal: controller.signal });
				if (request === controller) setGroups(groups, isDarkMode(ctx, document.documentElement));
			} catch {
				// A temporary fetch failure can keep the current same-page styles.
			} finally {
				if (request === controller) request = undefined;
			}
		}

		function invalidate() {
			request?.abort();
			request = undefined;
			checkedAt = -Infinity;
			if (document.querySelector?.(mcpRowSelector)) return refresh();
		}

		const onVisibility = () => {
			if (Date.now() - checkedAt >= refreshInterval && document.querySelector?.(mcpRowSelector)) void refresh();
		};
		document.addEventListener("visibilitychange", onVisibility);
		document.addEventListener("uph-mcp-branding-changed", invalidate);
		const boot = globalThis.__UPH_TOOL_CALL_ICONS__;
		delete globalThis.__UPH_TOOL_CALL_ICONS__;
		const warming = setGroups(Array.isArray(boot) ? boot : [], isDarkMode(ctx, document.documentElement),
			!!document.querySelector?.(mcpRowSelector));
		const dispose = () => {
			disposed = true;
			request?.abort();
			request = undefined;
			document.removeEventListener("visibilitychange", onVisibility);
			document.removeEventListener("uph-mcp-branding-changed", invalidate);
			labels.dispose();
			style.remove();
		};
		dispose.ready = Promise.allSettled(warming);
		return dispose;
	}

	function Section({ ctx }) {
		return h(ErrorBoundary, null, h(MarketApp, { ctx }));
	}

	// Filled squircle + U cut-out, one evenodd path: the body is a Lamé superellipse
	// (exponent 3.1) so curvature falls to zero at the edge midpoints — no corner
	// straight-to-arc seam. The U is an elliptical bowl, 0.55 × 0.252 of the body
	// side with 0.115-thick arms and round caps, centred 0.255 down the body.
	const SIDEBAR_ICON_PATH = "M21.75 12C21.75 15.81 21.67 16.03 21.2 17.46C20.56 19.36 19.36 20.56 17.46 21.2C16.03 21.67 15.81 21.75 12 21.75C8.19 21.75 7.97 21.67 6.54 21.2C4.64 20.56 3.44 19.36 2.8 17.46C2.33 16.03 2.25 15.81 2.25 12C2.25 8.19 2.33 7.97 2.8 6.54C3.44 4.64 4.64 3.44 6.54 2.8C7.97 2.33 8.19 2.25 12 2.25C15.81 2.25 16.03 2.33 17.46 2.8C19.36 3.44 20.56 4.64 21.2 6.54C21.67 7.97 21.75 8.19 21.75 12ZM6.64 5.09A5.36 4.06 0 0 0 17.36 5.09A1.12 0.85 0 0 0 15.12 5.09A3.12 2.37 0 0 1 8.88 5.09A1.12 0.85 0 0 0 6.64 5.09Z";

	function SidebarIcon({ size = 18 } = {}) {
		return h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "currentColor",
			fillRule: "evenodd",
			style: { display: "block" },
			"aria-hidden": "true",
		},
			h("path", { d: SIDEBAR_ICON_PATH })
		);
	}

	const AT_PLUGIN_SCHEME = "uph-plugin:";
	// Match the host scanner in src/at-plugins.js: native DSH links are opaque.
	const AT_PLUGIN_WIRE_RE = /@\[(?:\\.|[^\\\]])*\]\(dsh-plugin:(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*\)|@\[([^\]\n]+)\]\(uph-plugin:([^)\s]+)\)/uy;
	const AT_PLUGIN_RAW_TOKEN_RE = /@([^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。；：、！？（）【】《》“”‘’」』]+)/uy;
	const AT_PLUGIN_LEFT_ALLOWED_RE = /[\s(\[{"'“‘（【《，。；：、！？\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
	const AT_PLUGIN_TRAILING_PUNCT_RE = /[.,;:!?，。；：！？)"'\]”’）】》]+$/u;
	const EASY_REWRITE_BUBBLE = '[data-dsh-easyrewrite="user"] .dsh-easyrewrite-bubble';
	const AT_PLUGIN_CLIPBOARD = "data-uph-plugin-clipboard";
	const AT_PLUGINS_CSS = `
[role="listbox"] button[id^="dsh-slash-option-plugins-"] {
	gap: 8px;
}
[role="listbox"] button[id^="dsh-slash-option-plugins-"] > span:first-child {
	--cpm-icon-size: 16px;
	width: var(--cpm-icon-size);
	height: var(--cpm-icon-size);
}
[role="listbox"] button[id^="dsh-slash-option-plugins-"] > span:nth-child(2) {
	font-weight: 600;
	color: var(--dsw-alias-label-primary);
}
[role="listbox"] button[id^="dsh-slash-option-plugins-"] > span:nth-child(3) {
	text-align: left;
}
.cpm-at-plugin-icon {
	--cpm-icon-size: 16px;
	--cpm-icon-radius: 5px;
	display: inline-flex;
}
[data-composer-chip="plugins"] {
	display: inline-flex;
	align-items: baseline;
	gap: 4px;
	max-width: 240px;
	padding: 0 4px;
	border-radius: var(--dsw-radius-sm, 4px);
	color: var(--dsw-alias-label-primary, #18181b);
	background: transparent;
	font-weight: 600;
	line-height: inherit;
	vertical-align: baseline;
	user-select: none;
	cursor: default;
	transition: background-color 120ms ease;
}
.cpm-at-plugin-chip {
	display: inline;
	margin: 0 2px;
	border-radius: var(--dsw-radius-sm, 4px);
	color: var(--dsw-alias-label-primary, #18181b);
	font-weight: 600;
	overflow-wrap: anywhere;
	user-select: all;
}
.cpm-at-plugin-chip > .cpm-at-plugin-chip-icon-wrap {
	margin-inline-end: 4px;
	vertical-align: -0.125em;
	top: auto;
	pointer-events: none;
}
body[data-ds-dark-theme] [data-composer-chip="plugins"],
body[data-ds-dark-theme] .cpm-at-plugin-chip {
	color: var(--dsw-alias-label-primary, #f4f4f5);
}
@media (hover: hover) {
	[data-composer-chip="plugins"]:hover,
	.cpm-at-plugin-chip:hover {
		background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
	}
	body[data-ds-dark-theme] [data-composer-chip="plugins"]:hover,
	body[data-ds-dark-theme] .cpm-at-plugin-chip:hover {
		background: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
	}
}
[data-composer-chip="plugins"] > span:not([data-uph-chip-icon]) {
	display: inline-flex;
	align-items: baseline;
	padding: 0 !important;
	margin: 0 !important;
	border-radius: 0 !important;
	background: transparent !important;
	color: inherit !important;
	font-weight: inherit !important;
	line-height: inherit !important;
	vertical-align: baseline !important;
	max-width: none !important;
	min-width: 0;
	overflow: hidden;
}
[data-composer-chip="plugins"][data-uph-plugin-resolved="true"] > span:not([data-uph-chip-icon]) > span:first-child:not(:last-child) {
	display: none !important;
}
[data-composer-chip="plugins"]:not([data-uph-plugin-resolved="true"]) > span:not([data-uph-chip-icon]) {
	gap: 3px;
}
.cpm-at-plugin-chip.is-unresolved {
	opacity: 0.72;
	font-weight: 500;
}
.cpm-at-plugin-chip-marker {
	flex: none;
	font-weight: 500;
}
.cpm-at-plugin-chip-icon-wrap {
	--cpm-icon-size: clamp(13px, 1em, 16px);
	--cpm-icon-radius: calc(var(--cpm-icon-size) / 3);
	display: inline-flex;
	width: var(--cpm-icon-size);
	height: var(--cpm-icon-size);
	flex: none;
	align-items: center;
	justify-content: center;
	align-self: center;
	line-height: 1;
	position: relative;
	top: 0.05em;
}
.cpm-at-plugin-popover {
	position: fixed;
	inset: auto;
	right: auto;
	bottom: auto;
	margin: 0;
	z-index: 100040;
	width: max-content;
	min-width: 0;
	max-width: min(204px, calc(100vw - 24px));
	max-height: min(160px, 36vh);
	padding: 6px 10px;
	overflow-y: auto;
	overscroll-behavior: contain;
	box-sizing: border-box;
	border-radius: var(--dsw-radius-lg, 16px);
	corner-shape: squircle;
	background: rgba(255, 255, 255, 0.72);
	backdrop-filter: blur(20px) saturate(180%);
	-webkit-backdrop-filter: blur(20px) saturate(180%);
	border: 1px solid rgba(0, 0, 0, 0.08);
	box-shadow: 0 16px 36px -4px rgba(0, 0, 0, 0.10), 0 2px 8px rgba(0, 0, 0, 0.04);
	color: #18181b;
	font-size: 12px;
	line-height: 1.48;
	letter-spacing: -0.005em;
	overflow-wrap: break-word;
	user-select: text;
}
.cpm-at-plugin-popover:not(:popover-open):not(.\:popover-open):not([data-open="true"]) {
	display: none;
}
.cpm-at-plugin-popover:is(:popover-open, .\:popover-open, [data-open="true"]) {
	display: block;
}
body[data-ds-dark-theme] .cpm-at-plugin-popover,
.cpm-at-plugin-popover.cpm-dark {
	background: rgba(32, 32, 35, 0.75);
	backdrop-filter: blur(22px) saturate(180%);
	-webkit-backdrop-filter: blur(22px) saturate(180%);
	border: 1px solid rgba(255, 255, 255, 0.14);
	box-shadow: 0 12px 36px rgba(0, 0, 0, 0.6);
	color: #f4f4f5;
}
.cpm-at-plugin-popover::-webkit-scrollbar {
	width: 0;
	height: 0;
}
.cpm-at-plugin-popover-desc {
	margin: 0;
	white-space: pre-wrap;
	text-wrap: pretty;
	color: inherit;
}
.cpm-at-plugin-popover[data-unresolved="true"] .cpm-at-plugin-popover-desc {
	opacity: 0.72;
}
@media (prefers-reduced-motion: no-preference) {
	.cpm-at-plugin-popover {
		opacity: 0;
		transform: translateY(4px) scale(0.96);
		transition:
			opacity 0.16s cubic-bezier(0.22, 1, 0.36, 1),
			transform 0.22s linear(0 0%, 0.049 2.9%, 0.1685 5.9%, 0.3235 8.8%, 0.4877 11.8%, 0.6428 14.7%, 0.7778 17.6%, 0.8871 20.6%, 0.9694 23.5%, 1.0265 26.5%, 1.0617 29.4%, 1.0792 32.4%, 1.0835 35.3%, 1.0787 38.2%, 1.0683 41.2%, 1.0551 44.1%, 1.0414 47.1%, 1.0286 50%, 1.0176 52.9%, 1.0086 55.9%, 1.002 58.8%, 0.9974 61.8%, 0.9946 64.7%, 0.9933 67.6%, 0.993 70.6%, 0.9935 73.5%, 0.9944 76.5%, 0.9955 79.4%, 0.9966 82.4%, 0.9977 85.3%, 0.9986 88.2%, 0.9993 91.2%, 0.9999 94.1%, 1 100%),
			display 0.16s,
			overlay 0.16s;
		transition-behavior: allow-discrete;
	}
	.cpm-at-plugin-popover[data-placement="bottom"] {
		transform: translateY(-4px) scale(0.96);
	}
	.cpm-at-plugin-popover:is(:popover-open, .\:popover-open, [data-open="true"]) {
		opacity: 1;
		transform: translateY(0) scale(1);
	}
	@starting-style {
		.cpm-at-plugin-popover:is(:popover-open, .\:popover-open, [data-open="true"]) {
			opacity: 0;
			transform: translateY(4px) scale(0.96);
		}
		.cpm-at-plugin-popover[data-placement="bottom"]:is(:popover-open, .\:popover-open, [data-open="true"]) {
			transform: translateY(-4px) scale(0.96);
		}
	}
}
@media (prefers-reduced-motion: reduce) {
	[data-composer-chip="plugins"],
	.cpm-at-plugin-chip,
	.cpm-at-plugin-popover {
		transition: none;
	}
}
@media (prefers-reduced-transparency: reduce) {
	.cpm-at-plugin-popover {
		background: #ffffff;
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
	}
	body[data-ds-dark-theme] .cpm-at-plugin-popover,
	.cpm-at-plugin-popover.cpm-dark {
		background: #27272a;
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
	}
}
@media (prefers-contrast: more) {
	.cpm-at-plugin-popover {
		border-color: rgba(0, 0, 0, 0.24);
		background: rgba(255, 255, 255, 0.94);
	}
	body[data-ds-dark-theme] .cpm-at-plugin-popover,
	.cpm-at-plugin-popover.cpm-dark {
		border-color: rgba(255, 255, 255, 0.32);
		background: rgba(39, 39, 42, 0.96);
	}
}
`;

	function placePluginChipPopover(anchorRect, width, height, viewport) {
		const margin = 12, gap = 8;
		const vw = Math.max(margin * 2 + 80, Number(viewport?.width) || 0);
		const vh = Math.max(margin * 2 + 48, Number(viewport?.height) || 0);
		const w = Math.min(Number(width) || 0, vw - margin * 2);
		const h = Math.min(Number(height) || 0, vh - margin * 2);
		const anchorCenterX = anchorRect.left + anchorRect.width / 2;
		const left = Math.max(margin, Math.min(anchorCenterX - w / 2, vw - w - margin));
		const spaceAbove = anchorRect.top - gap - margin;
		const spaceBelow = vh - anchorRect.bottom - gap - margin;
		const preferBottom = anchorRect.top - h - gap < margin && spaceBelow > spaceAbove;
		const placement = preferBottom ? "bottom" : "top";
		const rawTop = preferBottom ? anchorRect.bottom + gap : anchorRect.top - h - gap;
		const top = Math.max(margin, Math.min(rawTop, vh - h - margin));
		const edgeInset = Math.min(12, Math.floor(w / 2));
		const originX = Math.max(edgeInset, Math.min(w - edgeInset, anchorCenterX - left));
		const originY = placement === "bottom" ? "0%" : "100%";
		return { left: Math.round(left), top: Math.round(top), placement, originX: Math.round(originX), originY };
	}

	function formatAtPluginMention(pluginName, displayName) {
		const id = String(pluginName || "").trim();
		const label = String(displayName || id).replace(/[\r\n\[\]]+/g, " ").trim() || id;
		return `@[${label}](${AT_PLUGIN_SCHEME}${encodeURIComponent(id)})`;
	}

	function parseAtPluginCandidateValue(value) {
		if (typeof value !== "string" || !value) return null;
		try {
			const parsed = JSON.parse(value);
			if (parsed && typeof parsed.name === "string" && parsed.name) {
				return { name: parsed.name, displayName: parsed.displayName || parsed.name };
			}
		} catch {}
		return null;
	}

	function isAtPluginLeftBoundary(text, index) {
		return index === 0 || AT_PLUGIN_LEFT_ALLOWED_RE.test(text[index - 1]);
	}

	function matchAtPluginMention(text, from, byLowerName, wireOnly = false) {
		if (typeof text !== "string" || !text.includes("@")) return undefined;
		let cursor = from;
		while (cursor < text.length) {
			const at = text.indexOf("@", cursor);
			if (at < 0) return undefined;
			AT_PLUGIN_WIRE_RE.lastIndex = at;
			const wire = AT_PLUGIN_WIRE_RE.exec(text);
			if (wire !== null) {
				if (wire[2] !== undefined && isAtPluginLeftBoundary(text, at)) {
					try {
						const decoded = decodeURIComponent(wire[2]);
						const live = byLowerName?.get(decoded.toLowerCase()) || null;
						return {
							id: "uph-plugin",
							start: at,
							end: at + wire[0].length,
							data: { name: live?.name || decoded, label: live?.displayName || wire[1] },
						};
					} catch {}
				}
				cursor = at + wire[0].length;
				continue;
			}
			if (!wireOnly && isAtPluginLeftBoundary(text, at) && byLowerName && byLowerName.size > 0) {
				AT_PLUGIN_RAW_TOKEN_RE.lastIndex = at;
				const raw = AT_PLUGIN_RAW_TOKEN_RE.exec(text);
				if (raw !== null && !raw[1].startsWith("\"")) {
					const cleaned = raw[1].replace(AT_PLUGIN_TRAILING_PUNCT_RE, "");
					if (cleaned.length > 0) {
						const live = byLowerName.get(cleaned.toLowerCase());
						if (live) {
							return {
								id: "uph-plugin",
								start: at,
								end: at + 1 + cleaned.length,
								data: { name: live.name, label: live.displayName || live.name },
							};
						}
					}
				}
			}
			cursor = at + 1;
		}
		return undefined;
	}

	function atPluginReference(mention, label) {
		return { source: "plugins", ref: mention, label, clipboardText: mention };
	}

	function copyAtPluginReferences(event) {
		if (event.defaultPrevented || !event.clipboardData || event.target?.isContentEditable ||
			event.target?.closest?.("input, textarea")) return;
		const selection = document.getSelection?.();
		if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
		const range = selection.getRangeAt(0);
		const common = range.commonAncestorContainer;
		const element = common.nodeType === 1 ? common : common.parentElement;
		const bubble = element?.closest('[data-message-bubble], ' + EASY_REWRITE_BUBBLE);
		const chipSelector = '[' + AT_PLUGIN_CLIPBOARD + ']';
		if (!bubble?.querySelector(chipSelector)) return;

		const fragment = range.cloneContents();
		// User text is inline. Leave structured content such as a host JSON block
		// to the browser so its formatting and rich clipboard formats are kept.
		if (fragment.querySelector("div, p, pre, table, ul, ol, blockquote")) return;
		const enclosingChip = element.closest(chipSelector);
		let text;
		if (enclosingChip && fragment.textContent === enclosingChip.textContent) {
			text = enclosingChip.getAttribute(AT_PLUGIN_CLIPBOARD);
		} else {
			let replaced = false;
			for (const chip of fragment.querySelectorAll(chipSelector)) {
				// A clipped label is ordinary selected text. A whole chip carries the original reference.
				if (chip.querySelector(".cpm-at-plugin-chip-label")?.textContent !== chip.getAttribute("data-uph-plugin-label")) continue;
				chip.replaceWith(chip.getAttribute(AT_PLUGIN_CLIPBOARD));
				replaced = true;
			}
			if (!replaced) return;
			for (const br of fragment.querySelectorAll("br")) br.replaceWith("\n");
			text = fragment.textContent;
		}
		event.clipboardData.setData("text/plain", text);
		event.preventDefault();
	}

	function restoreEasyRewriteBubble({ bubble, mount, original }) {
		if (mount.parentElement === bubble) mount.replaceWith(original);
	}

	function watchEasyRewriteBubbles(publish) {
		const entries = new Map();
		const watchedBubbles = new WeakSet();
		let nextId = 0;

		function collect(root, bubbles) {
			if (root.nodeType !== 1) return;
			if (root.matches(EASY_REWRITE_BUBBLE)) bubbles.add(root);
			for (const bubble of root.querySelectorAll(EASY_REWRITE_BUBBLE)) bubbles.add(bubble);
		}

		function update(bubbles) {
			let changed = false;
			for (const bubble of bubbles) {
				if (bubble.isConnected && !watchedBubbles.has(bubble)) {
					observer.observe(bubble, { subtree: true, characterData: true });
					watchedBubbles.add(bubble);
				}
				const previous = entries.get(bubble);
				const original = bubble.firstChild;
				if (bubble.isConnected && original && !original.nextSibling &&
					(previous?.mount === original || (previous?.original === original && previous.text === original.data))) continue;
				if (entries.delete(bubble)) changed = true;
				// EasyRewrite renders the resting bubble as one text node. Leave its editor,
				// attachments, buttons and any future renderer using structured children alone.
				if (!bubble.isConnected || original?.nodeType !== 3 || original.nextSibling) continue;
				const text = original.data;
				const first = matchAtPluginMention(text, 0, null, true);
				if (!first) continue;
				const mount = document.createElement("span");
				mount.style.display = "contents";
				entries.set(bubble, { id: nextId++, bubble, original, text, first, mount });
				changed = true;
			}
			if (changed) publish([...entries.values()]);
		}

		const observer = new MutationObserver((mutations) => {
			const bubbles = new Set();
			let removed = false;
			for (const mutation of mutations) {
				const target = mutation.type === "characterData" ? mutation.target.parentElement : mutation.target;
				if (target?.matches?.(EASY_REWRITE_BUBBLE)) bubbles.add(target);
				for (const node of mutation.addedNodes) collect(node, bubbles);
				if (!removed && entries.size > 0 && mutation.removedNodes.length > 0) {
					removed = Array.from(mutation.removedNodes).some((node) => node.nodeType === 1);
				}
			}
			if (removed) {
				for (const bubble of entries.keys()) {
					if (!bubble.isConnected) bubbles.add(bubble);
				}
			}
			update(bubbles);
		});
		observer.observe(document.body, { subtree: true, childList: true });
		update(document.querySelectorAll(EASY_REWRITE_BUBBLE));
		return () => {
			observer.disconnect();
			// Restore text before another client instance scans the bubbles.
			for (const entry of entries.values()) restoreEasyRewriteBubble(entry);
			entries.clear();
		};
	}

	function pasteAtPluginReferences(event, byLowerName) {
		const clipboard = event.clipboardData;
		if (event.defaultPrevented || !clipboard || clipboard.files?.length ||
			Array.from(clipboard.items || []).some((item) => item.kind === "file")) return;
		const root = event.target?.closest?.('[data-composer-input][contenteditable="true"]');
		if (!root || root.hasAttribute("data-composer-composing")) return;
		const text = clipboard.getData("text/plain");
		if (!text.includes("(uph-plugin:")) return;

		// DSH bundles Lexical privately. Use the mounted editor and its registered
		// classes so the pasted nodes share the host's history and draft model.
		const editor = root.__lexicalEditor;
		if (editor?.getRootElement?.() !== root || !editor.isEditable?.() || editor.isComposing?.() ||
			typeof editor.update !== "function") return;
		const ReferenceChip = editor._nodes?.get?.("reference-chip")?.klass;
		const Text = editor._nodes?.get?.("text")?.klass;
		const LineBreak = editor._nodes?.get?.("linebreak")?.klass;
		if (!ReferenceChip || !Text || !LineBreak) return;

		const clean = text.replace(/[\uE100-\uE11D\uFFFC]/gu, "").replace(/\r\n?/g, "\n");
		const first = matchAtPluginMention(clean, 0, byLowerName, true);
		if (!first) return;

		let inserted = false;
		editor.update(() => {
			const selection = editor._pendingEditorState?._selection;
			if (!selection?.anchor || !selection?.focus || typeof selection.insertNodes !== "function") return;
			const nodes = [];
			const appendText = (segment) => {
				const lines = segment.split("\n");
				for (let i = 0; i < lines.length; i++) {
					if (i > 0) nodes.push(new LineBreak());
					if (lines[i]) nodes.push(new Text(lines[i]));
				}
			};
			let cursor = 0;
			for (let match = first; match; match = matchAtPluginMention(clean, cursor, byLowerName, true)) {
				appendText(clean.slice(cursor, match.start));
				const ref = atPluginReference(clean.slice(match.start, match.end), match.data.label);
				nodes.push(new ReferenceChip(ref));
				cursor = match.end;
			}
			appendText(clean.slice(cursor));
			selection.insertNodes(nodes);
			inserted = true;
		}, { tag: "paste", discrete: true });
		if (inserted) {
			event.preventDefault();
			event.stopPropagation();
		}
	}

	function readComposerPluginReference(chip, byLowerName) {
		const editor = chip.closest?.("[data-composer-input]")?.__lexicalEditor;
		const state = editor?.getEditorState?.();
		const node = state?._nodeMap?.get?.(chip[`__lexicalKey_${editor.getKey?.()}`]);
		if (typeof node?.getReference !== "function" || typeof state.read !== "function") return undefined;
		return state.read(() => matchAtPluginMention(node.getReference(), 0, byLowerName, true));
	}

	function filterAtPluginCandidates(plugins, query) {
		const q = String(query || "").trim().toLowerCase();
		if (!q) return plugins;
		const prefixed = [];
		const matched = [];
		for (const plugin of plugins) {
			const nameLower = String(plugin.name || "").toLowerCase();
			const titleLower = String(plugin.displayName || plugin.name || "").toLowerCase();
			if (titleLower.startsWith(q) || nameLower.startsWith(q)) prefixed.push(plugin);
			else if (titleLower.includes(q) || nameLower.includes(q)) matched.push(plugin);
		}
		return prefixed.length && matched.length ? [...prefixed, ...matched] : (prefixed.length ? prefixed : matched);
	}

	function createAtPluginsStore(ctx) {
		let plugins = [];
		let byLowerName = new Map();
		let byDisplayNameLower = new Map();
		let lexiconNames = [];
		let currentSignature = "";
		let hydrated = false;
		let disposed = false;
		let checkedAt = -Infinity;
		let fetchSeq = 0;
		let inFlight = null;
		let inFlightController = null;
		const listeners = new Set();
		const themeListeners = new Set();
		const iconComponents = new Map();
		const iconPluginRefs = new Map();
		const recentPicks = [];
		const refreshInterval = 10000;

		function readCurrentDark() {
			try {
				if (typeof document !== "undefined" && document.body?.hasAttribute?.("data-ds-dark-theme")) {
					return true;
				}
			} catch {}
			const root = typeof document !== "undefined" ? document.documentElement : null;
			return isDarkMode(ctx, root);
		}

		let lastDark = readCurrentDark();
		const onThemePotentiallyChanged = () => {
			if (disposed) return;
			const nextDark = readCurrentDark();
			if (nextDark === lastDark) return;
			lastDark = nextDark;
			for (const listener of Array.from(themeListeners)) {
				try { listener(nextDark); } catch {}
			}
		};

		let themeObserver = null;
		if (typeof document !== "undefined" && typeof MutationObserver === "function") {
			const watchAttrs = ["data-ds-dark-theme", "data-theme", "class"];
			themeObserver = new MutationObserver(onThemePotentiallyChanged);
			if (document.body) themeObserver.observe(document.body, { attributes: true, attributeFilter: watchAttrs });
			if (document.documentElement) themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: watchAttrs });
		}
		const darkMedia = typeof window !== "undefined" && typeof window.matchMedia === "function"
			? window.matchMedia("(prefers-color-scheme: dark)")
			: null;
		darkMedia?.addEventListener?.("change", onThemePotentiallyChanged);

		function applyList(list) {
			const normalized = Array.isArray(list) ? list.filter((p) => p && typeof p.name === "string" && p.name) : [];
			const signature = JSON.stringify(normalized);
			hydrated = true;
			if (signature === currentSignature) return false;
			currentSignature = signature;
			plugins = normalized;
			byLowerName = new Map(normalized.map((p) => [p.name.toLowerCase(), p]));
			byDisplayNameLower = new Map();
			for (const p of normalized) {
				const dKey = String(p.displayName || p.name || "").trim().toLowerCase();
				if (dKey && !byDisplayNameLower.has(dKey)) byDisplayNameLower.set(dKey, p);
			}
			lexiconNames = normalized.map((p) => p.name);
			for (const listener of Array.from(listeners)) {
				try { listener(); } catch {}
			}
			return true;
		}

		function pruneRecentPicks(nowMs = Date.now()) {
			while (recentPicks.length && nowMs - recentPicks[0].at > 5000) {
				recentPicks.shift();
			}
		}

		function recordPick(name, displayName) {
			if (!name) return;
			const nowMs = Date.now();
			pruneRecentPicks(nowMs);
			recentPicks.push({
				name: String(name),
				displayNameLower: String(displayName || name).trim().toLowerCase(),
				at: nowMs,
			});
			if (recentPicks.length > 24) recentPicks.shift();
		}

		function resolveChipPlugin({ name, label, consumePick = false } = {}) {
			if (name) {
				const direct = byLowerName.get(String(name).trim().toLowerCase());
				if (direct) return direct;
			}
			const labelLower = String(label || "").trim().toLowerCase();
			if (!labelLower) return null;
			if (consumePick && recentPicks.length > 0) {
				pruneRecentPicks();
				for (let i = recentPicks.length - 1; i >= 0; i--) {
					if (recentPicks[i].displayNameLower === labelLower) {
						const candidate = byLowerName.get(recentPicks[i].name.toLowerCase()) || null;
						if (candidate) {
							recentPicks.splice(i, 1);
							return candidate;
						}
					}
				}
			}
			return byDisplayNameLower.get(labelLower) || byLowerName.get(labelLower) || null;
		}

		function getDescription(plugin, resolved = true) {
			if (!resolved || !plugin) return "该插件当前未启用或未安装";
			return plugin.shortDescription || plugin.description || plugin.summary || (plugin.author ? `by ${plugin.author}` : "暂无插件描述");
		}
		function subscribe(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		}
		function subscribeTheme(listener) {
			themeListeners.add(listener);
			return () => { themeListeners.delete(listener); };
		}

		function getIconComponent(plugin) {
			const lower = String(plugin?.name || "").toLowerCase();
			if (iconPluginRefs.size >= 512 && !iconPluginRefs.has(lower)) iconPluginRefs.clear();
			iconPluginRefs.set(lower, plugin);
			let Comp = iconComponents.get(lower);
			if (!Comp) {
				const readPlugin = () => byLowerName.get(lower) || iconPluginRefs.get(lower) || plugin;
				Comp = function AtPluginMenuIcon() {
					const current = React.useSyncExternalStore(subscribe, readPlugin);
					const isDark = React.useSyncExternalStore(subscribeTheme, readCurrentDark);
					return h("span", { className: "cpm-at-plugin-icon", "aria-hidden": "true" },
						h(PluginIcon, { plugin: current, isDark, eager: true, preferPreview: true, composer: true })
					);
				};
				if (iconComponents.size >= 512) iconComponents.clear();
				iconComponents.set(lower, Comp);
			}
			return Comp;
		}

		async function fetchFresh(force = false) {
			if (disposed) return plugins;
			if (inFlight && !force) return inFlight;
			if (force && inFlightController) {
				inFlightController.abort();
				inFlightController = null;
				inFlight = null;
			}
			const seq = ++fetchSeq;
			const controller = typeof AbortController === "function" ? new AbortController() : null;
			inFlightController = controller;
			checkedAt = Date.now();
			const run = (async () => {
				try {
					const data = await api("/at-plugins", controller ? { cache: "no-store", signal: controller.signal } : { cache: "no-store" });
					if (!disposed && seq === fetchSeq && (!controller || !controller.signal.aborted) && Array.isArray(data?.plugins)) {
						applyList(data.plugins);
						checkedAt = Date.now();
					}
				} catch {
					// Keep the last known snapshot when a background refresh fails or aborts.
				} finally {
					if (inFlight === run) {
						inFlightController = null;
						inFlight = null;
					}
				}
				return plugins;
			})();
			inFlight = run;
			return run;
		}

		function raceWithSignal(promise, signal) {
			if (!signal) return promise;
			if (signal.aborted) return Promise.resolve([]);
			return new Promise((resolve) => {
				const onAbort = () => {
					signal.removeEventListener?.("abort", onAbort);
					resolve([]);
				};
				signal.addEventListener?.("abort", onAbort, { once: true });
				void promise.then((value) => {
					signal.removeEventListener?.("abort", onAbort);
					resolve(signal.aborted ? [] : value);
				});
			});
		}

		const boot = globalThis.__UPH_AT_PLUGINS__;
		if (Array.isArray(boot)) {
			delete globalThis.__UPH_AT_PLUGINS__;
			applyList(boot);
			checkedAt = Date.now();
		}

		const onInvalidate = () => {
			if (disposed) return;
			checkedAt = -Infinity;
			void fetchFresh(true);
		};
		const onVisibility = () => {
			if (typeof document !== "undefined" && document.hidden) return;
			if (!hydrated || Date.now() - checkedAt >= refreshInterval) {
				void fetchFresh(false);
			}
		};

		if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
			document.addEventListener("uph-at-plugins-changed", onInvalidate);
			document.addEventListener("uph-mcp-branding-changed", onInvalidate);
			document.addEventListener("visibilitychange", onVisibility);
		}
		const offReset = ctx.on?.("connection/reset", onInvalidate);
		const offChanged = ctx.on?.("plugin-manager/changed", onInvalidate);
		const offTheme = ctx.on?.("theme/change", onThemePotentiallyChanged);

		return {
			warm() {
				if (!hydrated || Date.now() - checkedAt >= refreshInterval) {
					void fetchFresh(false);
				}
			},
			async candidates({ query, quoted, signal } = {}) {
				if (quoted === true || signal?.aborted) return [];
				if (!hydrated) {
					await raceWithSignal(fetchFresh(false), signal);
					if (!hydrated && inFlight && !signal?.aborted) {
						await raceWithSignal(inFlight, signal);
					}
					if (signal?.aborted) return [];
				} else if (Date.now() - checkedAt >= refreshInterval) {
					void fetchFresh(false);
				}
				const matches = filterAtPluginCandidates(plugins, query);
				return matches.map((plugin) => {
					const title = plugin.displayName || plugin.name;
					const summary = plugin.summary || plugin.shortDescription || plugin.description || (plugin.author ? `by ${plugin.author}` : "");
					return {
						name: title,
						...(summary ? { description: summary } : {}),
						icon: getIconComponent(plugin),
						section: "插件",
						value: JSON.stringify({ name: plugin.name, displayName: title }),
					};
				});
			},
			lexicon() {
				return hydrated ? lexiconNames : undefined;
			},
			lexiconKey() {
				return lexiconNames.join("\0");
			},
			subscribe,
			subscribeTheme,
			invalidate: onInvalidate,
			getByLowerName() {
				return byLowerName;
			},
			isHydrated() {
				return hydrated;
			},
			recordPick,
			resolveChipPlugin,
			getDescription,
			isDark() {
				return readCurrentDark();
			},
			dispose() {
				disposed = true;
				fetchSeq += 1;
				inFlightController?.abort();
				inFlightController = null;
				inFlight = null;
				listeners.clear();
				themeListeners.clear();
				iconComponents.clear();
				iconPluginRefs.clear();
				recentPicks.length = 0;
				try { themeObserver?.disconnect?.(); } catch {}
				themeObserver = null;
				try { darkMedia?.removeEventListener?.("change", onThemePotentiallyChanged); } catch {}
				if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
					document.removeEventListener("uph-at-plugins-changed", onInvalidate);
					document.removeEventListener("uph-mcp-branding-changed", onInvalidate);
					document.removeEventListener("visibilitychange", onVisibility);
				}
				try { offReset?.(); } catch {}
				try { offChanged?.(); } catch {}
				try { offTheme?.(); } catch {}
			},
		};
	}

	const AT_PLUGINS_ACTIVE_DISPOSE_KEY = "__UPH_AT_PLUGINS_DISPOSE__";

	function cleanupStaleAtPluginDom(preserveOwnedSlots) {
		if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
		const oldHosts = document.querySelectorAll("[data-uph-at-plugins-overlay]");
		for (let i = 0; i < oldHosts.length; i++) oldHosts[i]?.remove?.();
		const oldSlots = document.querySelectorAll("[data-uph-chip-icon]");
		for (let i = 0; i < oldSlots.length; i++) {
			if (!preserveOwnedSlots || !preserveOwnedSlots.has(oldSlots[i])) oldSlots[i]?.remove?.();
		}
		if (!preserveOwnedSlots) {
			const oldStyles = document.querySelectorAll("style[data-uph-at-plugins]");
			for (let i = 0; i < oldStyles.length; i++) oldStyles[i]?.remove?.();
			const oldChips = document.querySelectorAll('[data-composer-chip="plugins"]');
			for (let i = 0; i < oldChips.length; i++) {
				const chip = oldChips[i];
				if (chip.dataset) {
					delete chip.dataset.uphPluginResolved;
					delete chip.dataset.uphPluginName;
					delete chip.dataset.uphPluginLabel;
				} else {
					chip.removeAttribute?.("data-uph-plugin-resolved");
					chip.removeAttribute?.("data-uph-plugin-name");
					chip.removeAttribute?.("data-uph-plugin-label");
				}
			}
			const oldDescribed = document.querySelectorAll('[aria-describedby="uph-at-plugin-hover-popover"]');
			for (let i = 0; i < oldDescribed.length; i++) oldDescribed[i]?.removeAttribute?.("aria-describedby");
		}
	}

	function installAtPlugins(ctx) {
		if (typeof globalThis !== "undefined" && typeof globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY] === "function") {
			try { globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY](); } catch {}
		}
		cleanupStaleAtPluginDom();
		let disposed = false;
		const disposers = [];
		const disposeAll = () => {
			if (disposed) return;
			disposed = true;
			if (typeof globalThis !== "undefined" && globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY] === disposeAll) {
				delete globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY];
			}
			for (let i = disposers.length - 1; i >= 0; i--) {
				try { disposers[i]?.(); } catch {}
			}
		};
		const collectDisposer = (handle) => {
			if (typeof handle === "function") disposers.push(handle);
			else if (typeof handle?.dispose === "function") disposers.push(() => handle.dispose());
		};
		if (typeof globalThis !== "undefined") globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY] = disposeAll;
		try {
		const store = createAtPluginsStore(ctx);
		disposers.push(() => store.dispose());
		// DSH delivers bundle changes over the remote event bus. Keep the
		// optional subscription scoped so it follows service reloads.
		collectDisposer(ctx.inject?.(["remote", "remote.pluginManager"], (scope) => {
			if (typeof scope?.remote?.$on !== "function") return;
			scope.effect?.(() => scope.remote.$on("plugin-manager/changed", store.invalidate),
				"universal-plugin-hub: @ plugins remote changes");
		}));
		if (typeof document !== "undefined" && document.head) {
			const style = document.createElement("style");
			style.dataset.plugin = "universal-plugin-hub";
			style.dataset.uphAtPlugins = "";
			style.textContent = AT_PLUGINS_CSS;
			document.head.append(style);
			disposers.push(() => style.remove());
		}

		const ReactDOM = (() => { try { return require("react-dom") || null; } catch { return null; } })();
		const ReactDOMClient = (() => { try { return require("react-dom/client") || null; } catch { return null; } })();

		function PluginMentionChip({ node, raw }) {
			const [revision, setRevision] = useState(0);
			useEffect(() => {
				const bump = () => setRevision((r) => r + 1);
				const offStore = store.subscribe(bump);
				const offTheme = store.subscribeTheme(bump);
				store.warm();
				return () => {
					offStore();
					offTheme();
				};
			}, []);
			void revision;
			const live = store.getByLowerName().get(String(node?.data?.name || "").toLowerCase()) || null;
			const label = live?.displayName || node?.data?.label || node?.data?.name || "";
			return h("span", {
				className: "cpm-at-plugin-chip" + (live ? "" : " is-unresolved"),
				"data-uph-plugin-chip": "true",
				"data-uph-plugin-name": live?.name || node?.data?.name || "",
				"data-uph-plugin-label": label,
				[AT_PLUGIN_CLIPBOARD]: raw,
			},
				live
					? h("span", { className: "cpm-at-plugin-chip-icon-wrap", "aria-hidden": "true" },
						h(PluginIcon, { plugin: live, isDark: store.isDark(), eager: true, preferPreview: true })
					)
					: h("span", { className: "cpm-at-plugin-chip-marker", "aria-hidden": "true" }, "@"),
				h("span", { className: "cpm-at-plugin-chip-label" }, label)
			);
		}

		function EasyRewritePluginText({ entry }) {
			const { bubble, original, text, first, mount } = entry;
			useSafeLayoutEffect(() => {
				// Stage the portal off-DOM, then swap only the same plain text once
				// the chips have rendered. EasyRewrite still owns the bubble and its events.
				if (!bubble.isConnected || bubble.firstChild !== original || original.nextSibling || original.data !== text) return;
				original.replaceWith(mount);
				return () => restoreEasyRewriteBubble(entry);
			}, [entry]);
			const children = [];
			let cursor = 0;
			for (let node = first; node; node = matchAtPluginMention(text, cursor, null, true)) {
				children.push(text.slice(cursor, node.start), h(PluginMentionChip, {
					key: node.start, node, raw: text.slice(node.start, node.end),
				}));
				cursor = node.end;
			}
			children.push(text.slice(cursor));
			return children;
		}

		function PluginChipHoverPopover({ hovered, isDark, session }) {
			const popRef = useRef(null);
			const [position, setPosition] = useState(null);
			const lastContentRef = useRef({ description: "", resolved: true });
			if (hovered) {
				lastContentRef.current = {
					description: hovered.description || "",
					resolved: hovered.resolved !== false,
				};
			}

			useSafeLayoutEffect(() => {
				const popup = popRef.current;
				if (!popup) return;
				if (!popup.hasAttribute("popover")) {
					try { popup.setAttribute("popover", "hint"); } catch {}
				}
				if (!hovered?.anchor?.isConnected) {
					popup.removeAttribute("data-open");
					if (typeof popup.hidePopover === "function") {
						try { if (popup.matches?.(":popover-open")) popup.hidePopover(); } catch {}
					}
					setPosition(null);
					return;
				}

				const anchor = hovered.anchor;
				const prevDescribedBy = anchor.getAttribute("aria-describedby");
				const ownsDescribedBy = prevDescribedBy === null;
				if (ownsDescribedBy) anchor.setAttribute("aria-describedby", "uph-at-plugin-hover-popover");

				setPosition(null);
				popup.setAttribute("data-open", "true");
				if (typeof popup.showPopover === "function") {
					try { if (!popup.matches?.(":popover-open")) popup.showPopover(); } catch {}
				}

				const measure = () => {
					if (!anchor.isConnected) return;
					const trigger = anchor.getBoundingClientRect();
					if (!trigger || (trigger.width <= 0 && trigger.height <= 0)) return;
					const measured = popup.getBoundingClientRect();
					const vw = typeof window !== "undefined" ? (window.innerWidth || 0) : 0;
					const vh = typeof window !== "undefined" ? (window.innerHeight || 0) : 0;
					setPosition(placePluginChipPopover(trigger, measured.width || 192, measured.height || 36, { width: vw, height: vh }));
				};
				measure();
				const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
				observer?.observe(popup);
				const detach = session.attach(popup, anchor);
				return () => {
					observer?.disconnect();
					detach();
					if (ownsDescribedBy && anchor.getAttribute("aria-describedby") === "uph-at-plugin-hover-popover") {
						anchor.removeAttribute("aria-describedby");
					}
				};
			}, [hovered, session]);

			const viewContent = hovered || lastContentRef.current;
			return h("div", {
				id: "uph-at-plugin-hover-popover",
				ref: popRef,
				role: "tooltip",
				className: "cpm-at-plugin-popover" + (isDark ? " cpm-dark" : ""),
				"data-placement": position?.placement || "top",
				"data-unresolved": viewContent.resolved === false ? "true" : undefined,
				style: {
					left: `${position?.left ?? 12}px`,
					top: `${position?.top ?? 12}px`,
					visibility: hovered && position ? "visible" : "hidden",
					pointerEvents: !hovered ? "none" : undefined,
					transformOrigin: position ? `${position.originX}px ${position.originY}` : "50% 100%",
				},
				onWheel: (e) => e.stopPropagation(),
				onScroll: (e) => e.stopPropagation(),
			},
				h("p", { className: "cpm-at-plugin-popover-desc" }, viewContent.description)
			);
		}

		// Syncs DSH Lexical composer chips (`[data-composer-chip="plugins"]`): strips browser `title`,
		// replaces the default `@` marker with the crisp plugin icon without stretching line-height,
		// and shares one top-layer frosted glass description popover across composer + message chips.
		if (typeof document !== "undefined") {
			const chipIds = new WeakMap();
			const ownedSlots = new WeakSet();
			const selfRemovedSlots = new WeakSet();
			let nextChipId = 1;
			let knownComposerEl = null;
			let syncQueued = false;
			let blockDisposed = false;
			let activeOverlayState = { chips: [], rewriteBubbles: [], hovered: null, isDark: store.isDark() };
			let setOverlayState = null;
			let hoverSession = null;

			const getChipId = (el) => {
				let id = chipIds.get(el);
				if (!id) {
					id = `chip-${nextChipId++}`;
					chipIds.set(el, id);
				}
				return id;
			};

			const stripNativeTitle = (el) => {
				if (el.hasAttribute?.("title")) el.removeAttribute("title");
				if (typeof el.querySelectorAll === "function") {
					const titled = el.querySelectorAll("[title]");
					for (let i = 0; i < titled.length; i++) titled[i].removeAttribute("title");
				}
			};

			const readComposerChipLabel = (el) => {
				const children = Array.from(el.children || []);
				const reactSpan = children.find((c) => !c.hasAttribute?.("data-uph-chip-icon"));
				if (!reactSpan) return String(el.textContent || "").replace(/^@/, "").trim();
				const reactChildren = Array.from(reactSpan.children || []);
				if (reactChildren.length >= 2) {
					return String(reactChildren[reactChildren.length - 1]?.textContent || "").trim();
				}
				return String(reactSpan.textContent || "").replace(/^@/, "").trim();
			};

			const syncComposerChips = () => {
				syncQueued = false;
				if (blockDisposed) return;
				const nodes = typeof document.querySelectorAll === "function"
					? Array.from(document.querySelectorAll('[data-composer-chip="plugins"]'))
					: [];
				if (nodes.length > 0 && !store.isHydrated()) store.warm();

				const nextChips = [];
				for (const el of nodes) {
					stripNativeTitle(el);
					const label = readComposerChipLabel(el);
					const reference = readComposerPluginReference(el, store.getByLowerName());
					const prevName = el.dataset?.uphPluginName || el.getAttribute?.("data-uph-plugin-name") || "";
					const prevLabel = el.dataset?.uphPluginLabel || el.getAttribute?.("data-uph-plugin-label") || "";
					const reusedForDifferentLabel = Boolean(prevLabel && label && prevLabel.toLowerCase() !== label.toLowerCase());
					let live = (prevName && !reusedForDifferentLabel)
						? (store.getByLowerName().get(prevName.toLowerCase()) || null)
						: null;
					if (reference) {
						live = store.getByLowerName().get(reference.data.name.toLowerCase()) || null;
					} else if (!live) {
						live = store.resolveChipPlugin({ label, consumePick: true });
					}

					const existingSlots = Array.from(el.children || []).filter((c) => c.hasAttribute?.("data-uph-chip-icon"));
					let ownedSlot = existingSlots.find((c) => ownedSlots.has(c)) || null;
					for (let i = 0; i < existingSlots.length; i++) {
						if (existingSlots[i] !== ownedSlot) {
							selfRemovedSlots.add(existingSlots[i]);
							existingSlots[i].remove?.();
						}
					}
					if (live) {
						if (el.dataset) {
							el.dataset.uphPluginResolved = "true";
							el.dataset.uphPluginName = live.name;
							el.dataset.uphPluginLabel = label || live.displayName || live.name;
						} else {
							el.setAttribute("data-uph-plugin-resolved", "true");
							el.setAttribute("data-uph-plugin-name", live.name);
							el.setAttribute("data-uph-plugin-label", label || live.displayName || live.name);
						}
						let iconSlot = ownedSlot;
						if (!iconSlot && typeof document.createElement === "function") {
							iconSlot = document.createElement("span");
							iconSlot.className = "cpm-at-plugin-chip-icon-wrap";
							iconSlot.setAttribute("data-uph-chip-icon", "");
							iconSlot.setAttribute("aria-hidden", "true");
							ownedSlots.add(iconSlot);
							el.prepend(iconSlot);
						} else if (iconSlot && el.children?.[0] !== iconSlot && typeof el.prepend === "function") {
							el.prepend(iconSlot);
						}
						if (iconSlot) {
							nextChips.push({ key: getChipId(el), chipEl: el, iconSlot, plugin: live });
						}
					} else {
						if (el.dataset) {
							delete el.dataset.uphPluginResolved;
							el.dataset.uphPluginName = "";
							el.dataset.uphPluginLabel = label;
						} else {
							el.removeAttribute?.("data-uph-plugin-resolved");
							el.setAttribute?.("data-uph-plugin-name", "");
							el.setAttribute?.("data-uph-plugin-label", label);
						}
						if (ownedSlot) {
							selfRemovedSlots.add(ownedSlot);
							ownedSlot.remove();
						}
					}
				}

				const dark = (nextChips.length > 0 || activeOverlayState.chips.length > 0 || Boolean(activeOverlayState.hovered))
					? store.isDark()
					: activeOverlayState.isDark;
				const sameChips = activeOverlayState.isDark === dark &&
					activeOverlayState.chips.length === nextChips.length &&
					activeOverlayState.chips.every((prev, i) => (
						prev.chipEl === nextChips[i].chipEl &&
						prev.iconSlot === nextChips[i].iconSlot &&
						prev.plugin === nextChips[i].plugin
					));
				if (!sameChips) {
					activeOverlayState = { ...activeOverlayState, chips: nextChips, isDark: dark };
					setOverlayState?.(activeOverlayState);
				}
				if (activeOverlayState.hovered?.anchor && !activeOverlayState.hovered.anchor.isConnected) {
					hoverSession?.dismiss();
				}
			};

			const scheduleChipSync = () => {
				if (blockDisposed || syncQueued) return;
				syncQueued = true;
				if (typeof queueMicrotask === "function") queueMicrotask(syncComposerChips);
				else Promise.resolve().then(syncComposerChips);
			};

			const buildChipHoverPayload = (anchor) => {
				const name = anchor.dataset?.uphPluginName || anchor.getAttribute?.("data-uph-plugin-name") || "";
				const label = anchor.dataset?.uphPluginLabel || anchor.getAttribute?.("data-uph-plugin-label") || "";
				const live = store.resolveChipPlugin({ name, label });
				return live
					? { name: live.name, description: store.getDescription(live, true), resolved: true }
					: { name, description: store.getDescription(null, false), resolved: false };
			};

			hoverSession = createHoverSession({
				initialDelay: 160,
				onChange(next) {
					if (blockDisposed) return;
					activeOverlayState = { ...activeOverlayState, hovered: next, isDark: store.isDark() };
					setOverlayState?.(activeOverlayState);
				},
			});

			const findPluginChipAnchor = (target) => (
				target?.closest?.('[data-composer-chip="plugins"], .cpm-at-plugin-chip') || null
			);

			const onPointerOver = (event) => {
				if (blockDisposed || event.pointerType === "touch") return;
				const anchor = findPluginChipAnchor(event.target);
				if (!anchor) return;
				hoverSession.enter(
					buildChipHoverPayload(anchor),
					anchor,
					{ x: event.clientX, y: event.clientY, buttons: event.buttons },
					false
				);
			};

			const onFocusIn = (event) => {
				if (blockDisposed) return;
				const anchor = findPluginChipAnchor(event.target);
				if (!anchor) return;
				if (anchor === document.activeElement || anchor.contains?.(document.activeElement)) {
					hoverSession.enter(buildChipHoverPayload(anchor), anchor, null, true);
				}
			};

			const onComposerKeyDown = (event) => {
				if (blockDisposed || !activeOverlayState.hovered) return;
				if (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return;
				if (event.target?.closest?.("[data-composer-input]")) {
					hoverSession.dismiss();
				}
			};

			const updateDarkOverlayState = () => {
				if (blockDisposed) return;
				const dark = store.isDark();
				if (dark !== activeOverlayState.isDark) {
					activeOverlayState = { ...activeOverlayState, isDark: dark };
					setOverlayState?.(activeOverlayState);
				}
			};

			const isSelfOwnedIconMutation = (m) => {
				if (m.type !== "childList") return false;
				if (m.target?.getAttribute?.("data-composer-chip") !== "plugins") return false;
				const addedLen = m.addedNodes?.length || 0;
				const removedLen = m.removedNodes?.length || 0;
				if (addedLen === 0 && removedLen === 0) return false;
				for (let i = 0; i < addedLen; i++) {
					if (!ownedSlots.has(m.addedNodes[i])) return false;
				}
				for (let i = 0; i < removedLen; i++) {
					const rem = m.removedNodes[i];
					if (!selfRemovedSlots.has(rem) && !(addedLen > 0 && ownedSlots.has(rem))) return false;
				}
				return true;
			};

			let domObserver = null;
			if (typeof MutationObserver === "function" && document.body) {
				knownComposerEl = document.querySelector?.("[data-composer-input]") || null;
				domObserver = new MutationObserver((mutations) => {
					if (blockDisposed) return;
					let needSync = false;
					let hasRemovals = false;
					let composerConnected = Boolean(knownComposerEl?.isConnected);
					let lookedUpComposer = false;
					const ensureComposer = () => {
						if (composerConnected) return knownComposerEl;
						if (!lookedUpComposer) {
							lookedUpComposer = true;
							knownComposerEl = document.querySelector?.("[data-composer-input]") || null;
							composerConnected = Boolean(knownComposerEl?.isConnected);
							if (composerConnected) needSync = true;
						}
						return composerConnected ? knownComposerEl : null;
					};
					for (const m of mutations) {
						if (m.target?.closest?.("[data-uph-chip-icon]")) continue;
						if (isSelfOwnedIconMutation(m)) continue;
						if (m.type === "attributes") {
							const tgt = m.target;
							if (tgt?.hasAttribute?.("title") && tgt.closest?.('[data-composer-chip="plugins"]')) {
								tgt.removeAttribute("title");
							}
							continue;
						}
						if (m.type === "childList") {
							if (m.removedNodes.length > 0) hasRemovals = true;
							if (composerConnected && knownComposerEl.contains(m.target)) {
								needSync = true;
								continue;
							}
							let hasAddedElement = false;
							for (let i = 0; i < m.addedNodes.length; i++) {
								const added = m.addedNodes[i];
								if (added?.nodeType !== 1) continue;
								hasAddedElement = true;
								if (
									added.getAttribute?.("data-composer-chip") === "plugins" ||
									added.getAttribute?.("data-composer-input") !== null ||
									added.querySelector?.('[data-composer-chip="plugins"]')
								) {
									needSync = true;
									break;
								}
							}
							if (!composerConnected && hasAddedElement && !needSync) {
								ensureComposer();
							}
						}
					}
					if (hasRemovals) {
						if (activeOverlayState.hovered?.anchor && !activeOverlayState.hovered.anchor.isConnected) {
							hoverSession?.dismiss();
						}
						if (!needSync && activeOverlayState.chips.some((c) => !c.chipEl.isConnected)) {
							needSync = true;
						}
					}
					if (needSync) scheduleChipSync();
				});
				domObserver.observe(document.body, {
					childList: true,
					subtree: true,
					attributes: true,
					attributeFilter: ["title"],
				});
				disposers.push(() => domObserver.disconnect());
			}

			disposers.push(store.subscribeTheme(updateDarkOverlayState));

			if (typeof document.addEventListener === "function") {
				const onPaste = (event) => pasteAtPluginReferences(event, store.getByLowerName());
				document.addEventListener("copy", copyAtPluginReferences);
				document.addEventListener("paste", onPaste, true);
				document.addEventListener("pointerover", onPointerOver, true);
				document.addEventListener("focusin", onFocusIn, true);
				document.addEventListener("keydown", onComposerKeyDown, true);
				disposers.push(() => {
					document.removeEventListener("copy", copyAtPluginReferences);
					document.removeEventListener("paste", onPaste, true);
					document.removeEventListener("pointerover", onPointerOver, true);
					document.removeEventListener("focusin", onFocusIn, true);
					document.removeEventListener("keydown", onComposerKeyDown, true);
				});
			}

			if (typeof window !== "undefined" && typeof window.addEventListener === "function" && typeof document.addEventListener === "function") {
				const unbindHover = hoverSession.bind(document, window);
				disposers.push(unbindHover);
			} else {
				disposers.push(() => hoverSession.dismiss(false));
			}

			const offStoreSync = store.subscribe(() => {
				if (blockDisposed) return;
				syncComposerChips();
				const curHovered = activeOverlayState.hovered;
				if (curHovered?.anchor?.isConnected) {
					const refreshed = buildChipHoverPayload(curHovered.anchor);
					const dark = store.isDark();
					if (
						dark !== activeOverlayState.isDark ||
						refreshed.name !== curHovered.name ||
						refreshed.description !== curHovered.description ||
						refreshed.resolved !== curHovered.resolved
					) {
						activeOverlayState = {
							...activeOverlayState,
							isDark: dark,
							hovered: { ...curHovered, ...refreshed },
						};
						setOverlayState?.(activeOverlayState);
					}
				}
			});
			disposers.push(offStoreSync);

			if (ReactDOM?.createPortal && ReactDOMClient?.createRoot && document.body && typeof document.createElement === "function") {
				const overlayHost = document.createElement("div");
				overlayHost.setAttribute("data-uph-at-plugins-overlay", "");
				overlayHost.style.display = "contents";
				document.body.append(overlayHost);

				function AtPluginsOverlay() {
					const [overlayState, setLocalState] = useState(activeOverlayState);
					useEffect(() => {
						setOverlayState = setLocalState;
						setLocalState(activeOverlayState);
						return () => { if (setOverlayState === setLocalState) setOverlayState = null; };
					}, []);
					const rewritePortals = useMemo(() => overlayState.rewriteBubbles.map((entry) => ReactDOM.createPortal(
						h(EasyRewritePluginText, { entry }), entry.mount, "easyrewrite-" + entry.id,
					)), [overlayState.rewriteBubbles]);
					return h(React.Fragment, null,
						overlayState.chips.map((entry) => (
							entry.iconSlot?.isConnected
								? ReactDOM.createPortal(
									h(PluginIcon, { plugin: entry.plugin, isDark: overlayState.isDark, eager: true, preferPreview: true, composer: true }),
									entry.iconSlot,
									entry.key
								)
								: null
						)),
						rewritePortals,
						h(PluginChipHoverPopover, {
							hovered: overlayState.hovered,
							isDark: overlayState.isDark,
							session: hoverSession,
						})
					);
				}

				const overlayRoot = ReactDOMClient.createRoot(overlayHost);
				overlayRoot.render(h(AtPluginsOverlay));
				disposers.push(() => {
					setOverlayState = null;
					activeOverlayState = { chips: [], rewriteBubbles: [], hovered: null, isDark: false };
					cleanupStaleAtPluginDom();
					try { overlayRoot.unmount(); } catch {}
					try { overlayHost.remove(); } catch {}
				});
				if (typeof MutationObserver === "function") {
					disposers.push(watchEasyRewriteBubbles((rewriteBubbles) => {
						activeOverlayState = { ...activeOverlayState, rewriteBubbles };
						setOverlayState?.(activeOverlayState);
					}));
				}
			} else {
				disposers.push(() => cleanupStaleAtPluginDom());
			}
			disposers.push(() => {
				blockDisposed = true;
				syncQueued = false;
			});

			syncComposerChips();
		}

		const triggerSource = {
			trigger: "@",
			name: "plugins",
			order: -1,
			showGroupTitle: false,
			warm() {
				store.warm();
			},
			lexicon() {
				return store.lexicon();
			},
			subscribeLexicon(_session, listener) {
				return store.subscribe(listener);
			},
			candidates(_session, req) {
				return store.candidates(req);
			},
			onPick({ candidate }) {
				const picked = parseAtPluginCandidateValue(candidate?.value);
				if (!picked) return undefined;
				store.recordPick(picked.name, picked.displayName);
				const mention = formatAtPluginMention(picked.name, picked.displayName);
				return { insert: atPluginReference(mention, picked.displayName) };
			},
			codec: {
				clipboardText: (ref) => ref,
				serialize: (ref) => Promise.resolve(ref),
			},
		};

		collectDisposer(ctx.inject?.(["inputTriggers"], (hostCtx) => {
			if (typeof hostCtx?.inputTriggers?.registerSource !== "function") return;
			hostCtx.effect?.(() => hostCtx.inputTriggers.registerSource(triggerSource), "universal-plugin-hub: @ plugins trigger");
		}));

		collectDisposer(ctx.inject?.(["uiConversation"], (hostCtx) => {
			const registerRule = () => hostCtx?.uiConversation?.userText?.register?.({
				id: "uph-plugin",
				order: 15,
				match(text, from) {
					return matchAtPluginMention(text, from, store.getByLowerName());
				},
			});
			if (typeof hostCtx?.uiConversation?.userText?.register !== "function") return;
			hostCtx.effect?.(() => {
				let effectDisposed = false;
				let offRule = registerRule();
				let prevLexKey = store.lexiconKey();
				const offSub = store.subscribe(() => {
					if (effectDisposed) return;
					const nextLexKey = store.lexiconKey();
					if (nextLexKey === prevLexKey) return;
					prevLexKey = nextLexKey;
					try { offRule?.(); } catch {}
					offRule = registerRule();
				});
				return () => {
					effectDisposed = true;
					offSub();
					try { offRule?.(); } catch {}
				};
			}, "universal-plugin-hub: @ plugins user-text");
		}));

		if (typeof ctx.slots?.inject === "function") {
			const offSlotInject = ctx.slots.inject("conversation.user.text.node", () => ctx.slots.register({
				name: "conversation.user.text.node",
				key: "uph-plugin",
				priority: 100,
			}, PluginMentionChip));
			collectDisposer(offSlotInject);
		} else if (typeof ctx.slots?.register === "function") {
			const offNodeSlot = ctx.slots.register({
				name: "conversation.user.text.node",
				key: "uph-plugin",
				priority: 100,
			}, PluginMentionChip);
			collectDisposer(offNodeSlot);
		}

		return disposeAll;
		} catch (err) {
			disposeAll();
			throw err;
		}
	}

	const name = "universal-plugin-hub";
	const inject = ["slots", "theme"];

	function apply(ctx) {
		if (ctx.inject && ctx.on) {
			ctx.effect?.(() => startDshConnectors(ctx), "universal-plugin-hub: MCP list");
			ctx.effect?.(warmHubMcps, "universal-plugin-hub: prepare MCP servers");
			ctx.slots.inject("connectors.actions", () => ctx.slots.register({
				name: "connectors.actions", id: "universal-plugin-hub.open-server",
			}, function HubServerNavigation({ setView }) {
				useEffect(() => { dshStores.get(ctx)?.router?.receive(setView); }, [setView]);
				return null;
			}));
		}
		ctx.effect?.(ensureCss, "universal-plugin-hub: styles");
		ctx.effect?.(() => installAtPlugins(ctx), "universal-plugin-hub: @ plugins");
		ctx.effect?.(() => installToolCallIcons(ctx), "universal-plugin-hub: tool call icons");
		const registerSidebar = () => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
			name: "sidebar.panellist",
			id: "universal-plugin-hub",
			order: 5,
			label: () => "Plugin Hub",
		}, SidebarIcon));
		if (typeof Image === "function" && typeof Image.prototype.decode === "function" && ctx.effect) {
			ctx.effect(() => {
				const controller = new AbortController();
				let unregister;
				let idle;
				let disposed = false;
				void withCatalogPreparation(signal => prepareInitialMarket(ctx, signal), controller).catch(() => {}).then(() => {
					if (disposed) return;
					unregister = registerSidebar();
					idle = globalThis.requestIdleCallback?.(() => warmRecentCatalogArtwork(isDarkMode(ctx)));
				});
				return () => {
					disposed = true;
					controller.abort();
					if (idle !== undefined) globalThis.cancelIdleCallback?.(idle);
					if (typeof unregister === "function") unregister();
				};
			}, "universal-plugin-hub: prepare opening market");
		} else registerSidebar();

		ctx.slots.inject("main", () => ctx.slots.register({
			name: "main",
			key: "universal-plugin-hub",
		}, () => h(Section, { ctx })));
	}

	exports.name = name;
	exports.inject = inject;
	exports.apply = apply;
	return module.exports;
}});
