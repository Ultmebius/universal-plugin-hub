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
