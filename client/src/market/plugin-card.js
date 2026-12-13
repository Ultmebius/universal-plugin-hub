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
