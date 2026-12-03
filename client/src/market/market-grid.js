	const MARKET_PAGE_SIZE = 32;
	const MARKET_PAGE_THRESHOLD = MARKET_PAGE_SIZE * 3;
	const MARKET_ROW_PITCH = 62;
	const MARKET_GRID_INSET = 20;
	const MARKET_ONE_COLUMN = "(max-width: 480px)";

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

	function useArtworkPaint(containerRef, visitKey, open, count) {
		const visit = useRef(null);
		useSafeLayoutEffect(() => {
			const grid = containerRef.current;
			if (!open || !grid) {
				visit.current = null;
				return;
			}
			if (visit.current?.key !== visitKey) visit.current = { key: visitKey, ready: false };
			const frame = visit.current;
			if (frame.ready || !count || typeof MutationObserver !== "function" || !grid.querySelectorAll) return;
			const check = () => {
				const viewport = grid.getBoundingClientRect();
				const visible = node => {
					const rect = node.getBoundingClientRect();
					return rect.bottom > viewport.top && rect.top < viewport.bottom;
				};
				// Measure only visible page groups so offscreen content stays lazy.
				const pages = [...grid.querySelectorAll(".cpm-market-page")];
				const scopes = pages.length ? pages.filter(visible) : [grid];
				const pending = scopes.flatMap(scope => [...scope.querySelectorAll("[data-cpm-icon-pending]")].filter(visible));
				if (pending.length) {
					grid.setAttribute?.("aria-busy", "true");
					for (const tile of pending) {
						const image = tile.querySelector("img:last-child");
						if (image?.loading === "lazy") image.loading = "eager";
					}
					return true;
				}
				frame.ready = true;
				cleanup();
				return false;
			};
			const observer = new MutationObserver(check);
			const cleanup = () => {
				observer.disconnect();
				grid.removeEventListener?.("scroll", check);
				window.removeEventListener?.("resize", check);
				grid.removeAttribute?.("aria-busy");
			};
			if (!check()) return;
			observer.observe(grid, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-cpm-icon-pending"] });
			grid.addEventListener("scroll", check, { passive: true });
			window.addEventListener("resize", check);
			return cleanup;
		}, [containerRef, visitKey, open, count]);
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
