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
			// DSH swaps the contents of this slot on hover and expansion.
			const row = `${TOOL_CALL_ROW}[data-tool="${name}"]:not([data-state="stopped"]) > div > [data-disclosure-header] > [data-disclosure-row]`;
			selectors.push(`${row} > span:first-child`);
		}
		if (!selectors.length) return "";
		const corners = clip ? `
					border-radius: var(--cpm-icon-tile-radius);
					@supports (corner-shape: squircle) {
						border-radius: 50%;
						corner-shape: var(--cpm-icon-corner-shape);
					}` : "";
		return `@media (forced-colors: none) {
			${selectors.map(selector => `${selector}::before`).join(",\n")} {
					content: "";
					position: absolute;
					inset: 1px;
					pointer-events: none;
					background: url(${JSON.stringify(url)}) center / contain no-repeat;${corners}
			}
			${selectors.map(selector => `${selector} > *`).join(",\n")} { visibility: hidden; }
		}`;
	}

	function formatToolCallLabel(name, summary, pluginName, rawName, failed = false) {
		const prefix = name + " · ";
		const isSummary = summary === name || summary.startsWith(prefix);
		if (!isSummary && !failed) return null;
		return {
			title: `${pluginName} MCP ${rawName.replace(/_+/g, " ").trim()}`,
			// A failure without output keeps the normal tool summary.
			detail: isSummary ? summary.slice(prefix.length) : null,
		};
	}

	function createToolCallLabels(onRow) {
		const rowSelector = `${TOOL_CALL_ROW}[data-tool]`;
		const headerSelector = ':scope > div > [data-disclosure-header] > [data-disclosure-row]';
		const shimmerAttribute = "data-shimmer-text";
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

		function replace(node, attribute, label, pluginName) {
			const current = read(node, attribute);
			if (current === label) return;
			restoreChange(node);
			const original = read(node, attribute);
			write(node, attribute, label);
			let brandRange;
			if (pluginName && brandHighlight && !attribute) {
				brandRange = document.createRange();
				brandRange.setStart(node, 0);
				brandRange.setEnd(node, pluginName.length + " MCP".length);
				brandHighlight.add(brandRange);
			}
			changes.set(node, { attribute, original, label, brandRange });
		}

		function updateRow(row, sameTextWrites) {
			const name = row.getAttribute("data-tool");
			if (name?.startsWith("mcp__")) onRow?.(name);
			const identity = labelsByName.get(name);
			if (!identity && !observedTextRows.has(row)) return;
			if (identity && observer && !observedTextRows.has(row)) {
				observer.observe(row, { subtree: true, characterData: true, characterDataOldValue: true, attributeFilter: ["data-state"] });
				observedTextRows.add(row);
			}
			const header = row.querySelector(headerSelector);
			if (!header) return;
			const failed = row.getAttribute("data-state") === "error";
			for (const summary of header.querySelectorAll("[data-shimmer-decoration] + *")) {
				const separator = summary.previousElementSibling;
				const title = separator?.previousElementSibling;
				if (!title) continue;
				// Running rows also have a decorative copy backed by attributes.
				const titleNode = title.getAttribute(shimmerAttribute) !== null
					? title : document.createTreeWalker(title, 4).nextNode();
				const shimmer = summary.querySelector(`[${shimmerAttribute}]`);
				const detailNode = shimmer || document.createTreeWalker(summary, 4).nextNode();
				const attribute = shimmer ? shimmerAttribute : null;
				// React can write a real error equal to the trimmed arguments.
				// A state-only change, in contrast, leaves our edit in place.
				if (failed && sameTextWrites?.has(detailNode)) changes.delete(detailNode);
				const prior = changes.get(detailNode);
				const current = detailNode && read(detailNode, attribute);
				const original = prior && current === prior.label ? prior.original : current;
				const label = identity && titleNode && detailNode &&
					formatToolCallLabel(name, original, identity.pluginName, identity.rawName, failed);
				if (!label) {
					restoreChange(titleNode);
					restoreChange(separator);
					restoreChange(detailNode);
					continue;
				}
				// If stripping the tool name would empty the red summary, reuse DSH's localized status.
				if (failed && label.detail !== null && !label.detail.trim()) {
					label.detail = row.querySelector(":scope > span:first-child")?.textContent?.trim() || "调用失败";
				}
				// Keep DSH's separator and the error message in their native slots.
				replace(titleNode, titleNode === title ? shimmerAttribute : null, label.title, identity.pluginName);
				replace(separator, "data-uph-tool-separator", label.detail === "" ? "empty" : "");
				if (label.detail === null) changes.delete(detailNode);
				else replace(detailNode, attribute, label.detail);
			}
		}

		const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(records => {
			const rows = new Set();
			const sameTextWrites = new Set();
			for (const { target, addedNodes, type, oldValue } of records) {
				if (type === "characterData" && oldValue === target.data) sameTextWrites.add(target);
				const element = target.nodeType === 1 ? target : target.parentElement;
				const row = observedTextRows.has(element) ? element : element?.closest(rowSelector);
				if (row) rows.add(row);
				for (const node of addedNodes) {
					if (node.nodeType !== 1) continue;
					if (node.matches(rowSelector)) rows.add(node);
					for (const child of node.querySelectorAll(rowSelector)) rows.add(child);
				}
			}
			for (const row of rows) if (row.isConnected) updateRow(row, sameTextWrites);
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
[data-disclosure-row] > span:has([data-uph-tool-separator]) {
	width: 100%;
}
[data-disclosure-row] span:has(+ [data-uph-tool-separator]) {
	max-inline-size: 65%;
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
}
[data-disclosure-row] [data-uph-tool-separator="empty"] {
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
