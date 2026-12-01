	// ────────────────────────────── API ──────────────────────────────
	async function api(path, options, onProgress) {
		const wantsStream = typeof onProgress === "function";
		const res = await fetch("/universal-plugin-hub/api" + path, {
			...options,
			headers: {
				"Content-Type": "application/json",
				...(wantsStream ? { Accept: "application/x-ndjson" } : {}),
				...(options?.headers || {}),
			},
		});
		let body = null;
		const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
		if (res.ok && wantsStream && contentType.includes("application/x-ndjson") && res.body?.getReader) {
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			let hasResult = false;
			const processLine = (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				const msg = JSON.parse(trimmed);
				if (msg?.type === "progress") {
					onProgress(msg);
				} else if (msg?.type === "result") {
					hasResult = true;
					body = msg.data;
				} else if (msg?.type === "error") {
					const err = new Error(msg.error || "操作失败");
					err.status = msg.status || 500;
					throw err;
				}
			};
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const line of lines) processLine(line);
			}
			buf += decoder.decode();
			if (buf.trim()) processLine(buf);
			if (!hasResult) {
				const err = new Error("连接意外中断，未收到完整结果");
				err.status = 502;
				throw err;
			}
		} else {
			try { body = await res.json(); } catch { /* no body */ }
		}
		if (!res.ok) {
			const err = new Error((body && body.error) || `HTTP ${res.status}`);
			err.status = res.status;
			throw err;
		}
		if (typeof document !== "undefined" && body?.ok !== false && !body?.error && /^(POST|PUT|PATCH|DELETE)$/i.test(options?.method || "") &&
			!/\/(verify|oauth-status|inspect|tools\/toggle)$/.test(path) && path !== "/sources/ensure") {
			if (/^\/(plugins|mcps)(\/|$)/.test(path)) {
				document.dispatchEvent(new Event("uph-mcp-branding-changed"));
			} else if (/^\/(sources|marketplaces|market)(\/|$)/.test(path)) {
				document.dispatchEvent(new Event("uph-at-plugins-changed"));
			}
		}
		return body;
	}
