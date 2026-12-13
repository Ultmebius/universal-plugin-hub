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
