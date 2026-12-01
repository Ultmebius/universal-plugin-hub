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
	}) {
		return h("div", {
			className: "cpm-card",
			onMouseEnter,
			onMouseLeave,
			onClick,
		},
			h(PluginIcon, { plugin: iconPlugin, isDark, eager: eagerIcon, preferPreview: true }),
			h(action ? "button" : "div", { className: "cpm-card-body" + (action ? " cpm-card-open" : ""), type: action ? "button" : undefined,
				onClick: action ? (e) => { e.stopPropagation(); onClick?.(e); } : undefined },
				h("div", { className: "cpm-card-name" },
					h("span", { className: "cpm-card-name-text" }, plugin.displayName || plugin.name),
				),
				h("div", { className: "cpm-card-desc" }, plugin.shortDescription || plugin.description || (plugin.author ? `by ${plugin.author}` : "")),
			),
			action || (installed
				? h("button", {
					className: "cpm-card-pill cpm-card-pill-installed",
					onClick: onManage,
				}, "管理")
				: h("button", {
					className: "cpm-card-pill",
					disabled: installing,
					onClick: installing ? (e) => e.stopPropagation() : onInstall,
				}, installing ? "安装中…" : "安装")),
		);
	}
