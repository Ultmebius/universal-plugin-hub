	const MARKET_PAGE_SIZE = 32;
	const MARKET_PAGE_THRESHOLD = MARKET_PAGE_SIZE * 3;
	const MARKET_ROW_PITCH = 62;
	const MARKET_GRID_INSET = 20;
	const MARKET_ONE_COLUMN = "(max-width: 480px)";
	const MARKET_ARTWORK_PAINT_BUDGET = 180;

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

	function useMarketArtworkPaint(gridRef, sourceId, open, count, artwork, snapshotReady) {
		const visit = useRef(null);
		useSafeLayoutEffect(() => {
			const grid = gridRef.current;
			if (!open || !grid) {
				visit.current = null;
				return;
			}
			if (visit.current?.sourceId !== sourceId) {
				visit.current = { sourceId, deadline: 0, painted: false };
			}
			const frame = visit.current;
			if (frame.painted || !count || typeof Image !== "function" || typeof Image.prototype.decode !== "function") return;
			frame.deadline ||= Date.now() + MARKET_ARTWORK_PAINT_BUDGET;
			let timeout;
			const reveal = () => {
				clearTimeout(timeout);
				frame.painted = true;
				delete grid.dataset.artworkLoading;
			};
			const remaining = frame.deadline - Date.now();
			if (remaining <= 0) {
				reveal();
				return;
			}

			// The scroll restoration layout effect has already positioned the grid.
			const columns = window.matchMedia?.(MARKET_ONE_COLUMN)?.matches ? 1 : 2;
			const start = Math.max(0, Math.floor((grid.scrollTop - MARKET_GRID_INSET) / MARKET_ROW_PITCH)) * columns;
			const end = start + Math.min(32, (Math.ceil(grid.clientHeight / MARKET_ROW_PITCH) + 1) * columns);
			const cards = grid.querySelectorAll("[data-market-index]");
			const images = [];
			for (let index = start; index < Math.min(cards.length, end); index++) {
				const image = cards[index].querySelector(".cpm-market-artwork > img:last-child");
				if (image && !markArtworkReady(image) && !image.hasAttribute("data-failed")) images.push(image);
			}
			if (snapshotReady && !images.length) {
				reveal();
				return;
			}

			grid.dataset.artworkLoading = "";
			let active = true;
			timeout = setTimeout(reveal, remaining);
			const decoding = images.map(image => {
				image.loading = "eager";
				return image.decode().then(() => { if (active) markArtworkReady(image); });
			});
			// The saved first-screen artwork may only cover part of this viewport.
			Promise.allSettled(decoding).then(() => {
				if (active && snapshotReady) reveal();
			});
			return () => {
				active = false;
				clearTimeout(timeout);
				delete grid.dataset.artworkLoading;
			};
		}, [gridRef, sourceId, open, count, artwork, snapshotReady]);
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
