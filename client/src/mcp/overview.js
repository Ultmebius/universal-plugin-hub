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
