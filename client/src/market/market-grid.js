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
