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
					border-radius: var(--cpm-connector-icon-radius);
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
		const chatCss = `${ICON_SHAPE_CSS}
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
			if (now - checkedAt >= refreshInterval) void refresh(true);
		}

		function setGroups(groups, dark) {
			const signature = JSON.stringify([dark, groups]);
			if (signature === current) return [];
			generation++;
			current = signature;
			byName.clear();
			style.textContent = chatCss;
			// Only decode small, already available artwork on the startup path.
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
				if (warmCount < 12 && inline?.startsWith("data:image/") && warmBytes + inline.length <= 256 * 1024) {
					warmCount++;
					warmBytes += inline.length;
					warming.push(publishIcon(group, true).catch(() => {}));
				}
			}
			labels.update(groups);
			return warming;
		}

		async function refresh(force = false) {
			if (disposed || request || document.hidden) return;
			if (!force && !document.querySelector(mcpRowSelector)) return;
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
			void refresh(true);
		}

		const onVisibility = () => void refresh(!current || Date.now() - checkedAt >= refreshInterval);
		const timer = setInterval(refresh, refreshInterval);
		document.addEventListener("visibilitychange", onVisibility);
		document.addEventListener("uph-mcp-branding-changed", invalidate);
		const boot = globalThis.__UPH_TOOL_CALL_ICONS__;
		delete globalThis.__UPH_TOOL_CALL_ICONS__;
		const warming = Array.isArray(boot) ? setGroups(boot, isDarkMode(ctx, document.documentElement)) : [];
		const ready = warming.length ? new Promise(resolve => {
			const timer = setTimeout(resolve, 80);
			void Promise.allSettled(warming).then(() => { clearTimeout(timer); resolve(); });
		}) : undefined;
		if (ready) void ready.then(() => refresh(true));
		else void refresh(true);
		const dispose = () => {
			disposed = true;
			request?.abort();
			request = undefined;
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisibility);
			document.removeEventListener("uph-mcp-branding-changed", invalidate);
			labels.dispose();
			style.remove();
		};
		dispose.ready = ready;
		return dispose;
	}
