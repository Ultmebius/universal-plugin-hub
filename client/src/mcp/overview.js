	// ────────────────────────────── Browse & Detail Container ──────────────────────────────
	function McpOverview({ officialRows = [], serverRows, pluginRows, searching, containerRef, scrollState, maskClass, updateMask, suspendHover }) {
		const serverRef = useRef(null);
		const [reservedHeight, setReservedHeight] = useState(0);
		const reserveSpace = !officialRows.length && serverRows.length > 0 && pluginRows.length > 0;
		useRememberedDetailScroll("overview", containerRef, scrollState, updateMask);
		useSafeLayoutEffect(() => {
			const viewport = containerRef.current;
			const server = serverRef.current;
			if (!viewport || !reserveSpace || !server) { setReservedHeight(0); return; }
			// A window resize and the observer's own viewport callback describe the
			// same change, and each measure forces a synchronous layout. Coalesce
			// them into one measure per frame.
			let frame = 0;
			const schedule = () => {
				if (frame) return;
				frame = requestAnimationFrame(() => { frame = 0; measure(); });
			};
			const measure = () => {
				const style = window.getComputedStyle(viewport);
				const available = viewport.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
				// Anchor the plugin section's top edge to the midpoint. Only the
				// server section's actual, current height may push it down; never
				// reserve space for tools that are not expanded yet.
				const next = Math.max(0, Math.round(available / 2), server.offsetHeight);
				setReservedHeight((prev) => prev === next ? prev : next);
			};
			measure();
			const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
			observer?.observe(viewport);
			observer?.observe(server);
			window.addEventListener("resize", schedule);
			return () => {
				if (frame) cancelAnimationFrame(frame);
				observer?.disconnect();
				window.removeEventListener("resize", schedule);
			};
		}, [containerRef, reserveSpace]);
		return h("div", {
			ref: containerRef,
			className: "cpm-grid-container" + maskClass,
			onWheelCapture: suspendHover,
			onScroll: () => { suspendHover(); updateMask(); },
		},
			!officialRows.length && !serverRows.length && !pluginRows.length && h("div", { className: "cpm-empty", style: { textAlign: "center", padding: "40px 16px" } }, searching ? "没有找到匹配的服务" : "还没有添加 MCP，点右上角「添加」→「添加 MCP」"),
			h("div", { className: "cpm-mcp-overview", style: { position: "relative", maxWidth: "var(--cpm-grid-width)", margin: "0 auto", width: "100%" } },
				officialRows.length > 0 && h("section", { style: { display: "flow-root", marginBottom: 14 } },
					h("div", { style: { fontSize: 14, fontWeight: 700, color: "var(--cpm-text)", margin: "8px 4px 12px" } }, "官方连接器"),
					h("div", { style: { borderRadius: 16, border: "1px solid var(--cpm-border)", background: "var(--cpm-card-bg)", overflow: "hidden" } }, officialRows),
				),
				serverRows.length > 0 && h("section", { className: "cpm-mcp-user-section", style: { display: "flow-root", minHeight: reserveSpace ? reservedHeight : undefined } },
					// The wrapper stays at its intrinsic height as tools expand and collapse.
					h("div", { ref: serverRef, style: { display: "flow-root" } },
						h("div", { style: { fontSize: 14, fontWeight: 700, color: "var(--cpm-text)", margin: "8px 4px 12px" } }, "服务器"),
						h("div", { style: { borderRadius: 16, border: "1px solid var(--cpm-border)", background: "var(--cpm-card-bg)", overflow: "hidden" } }, serverRows),
					),
				),
				pluginRows.length > 0 && h("section", { className: "cpm-mcp-plugin-section", style: { display: "flow-root" } },
					h("div", { style: { fontSize: 14, fontWeight: 700, color: "var(--cpm-text)", margin: "22px 4px 12px" } }, "来自插件"),
					h("div", { style: { borderRadius: 16, border: "1px solid var(--cpm-border)", background: "var(--cpm-card-bg)", overflow: "hidden" } }, pluginRows),
				),
			),
		);
	}
