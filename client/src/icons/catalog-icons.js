	const CATALOG_ARTWORK_HEAD_VERSION = 4;
	const CATALOG_ARTWORK_FORMAT = 7;
	const CATALOG_ARTWORK_HEAD = `cpm_catalog_artwork_head_v${CATALOG_ARTWORK_HEAD_VERSION}`;
	const catalogArtwork = new Map();
	const artworkRequests = new Map();
	const warmedCatalogImages = new Map();
	let artworkStorageChecked = false;

	function cleanCatalogArtworkStorage() {
		if (artworkStorageChecked) return;
		artworkStorageChecked = true;
		for (let index = localStorage.length - 1; index >= 0; index--) {
			const key = localStorage.key(index);
			const version = key?.match(/^cpm_catalog_artwork_head_v(\d+)(?::|$)/)?.[1];
			if (version && Number(version) < CATALOG_ARTWORK_HEAD_VERSION) localStorage.removeItem(key);
		}
	}

	function readCatalogStorage(key, fallback) {
		try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
		catch { return fallback; }
	}

	function rememberCatalogArtwork(sourceId, snapshot) {
		const current = catalogArtwork.get(sourceId);
		if (current && (current.updatedAt || 0) > (snapshot.updatedAt || 0)) return current;
		catalogArtwork.delete(sourceId);
		if (catalogArtwork.size >= 4) catalogArtwork.delete(catalogArtwork.keys().next().value);
		catalogArtwork.set(sourceId, snapshot);
		return snapshot;
	}

	function readCatalogArtworkSeed(sourceId) {
		const boot = globalThis.__UPH_CATALOG_ARTWORK__;
		const fromServer = boot?.format === CATALOG_ARTWORK_FORMAT && boot.sourceId === sourceId ? boot : null;
		try {
			cleanCatalogArtworkStorage();
			const saved = readCatalogStorage(CATALOG_ARTWORK_HEAD + ":" + sourceId, null);
			if (saved?.icons && Number.isFinite(saved.updatedAt)) {
				if (!fromServer || saved.updatedAt > fromServer.updatedAt) return saved;
				if (saved.updatedAt === fromServer.updatedAt) {
					// The server's standard ordering and the last rendered grid
					// can cover different cards from the same artwork revision.
					return { ...fromServer, icons: { ...saved.icons, ...fromServer.icons } };
				}
			}
		} catch {}
		return fromServer;
	}

	function saveCatalogArtworkHead(sourceId, icons, visible, updatedAt = 0) {
		// Keep just the initial screen's artwork in synchronous storage.
		// The complete snapshot is saved on the plugin server.
		const head = Object.create(null);
		let remaining = 256 * 1024;
		for (const { name } of visible.slice(0, 32)) {
			const entry = icons[name];
			if (!entry?.src) continue;
			const bytes = entry.src.length + (entry.dark?.length || 0);
			if (bytes > remaining) continue;
			remaining -= bytes;
			head[name] = entry;
		}
		try {
			cleanCatalogArtworkStorage();
			const key = CATALOG_ARTWORK_HEAD + ":" + sourceId;
			const previous = readCatalogStorage(key, null);
			if (previous?.updatedAt > updatedAt) return;
			const storedSources = readCatalogStorage(CATALOG_ARTWORK_HEAD, []);
			const oldSources = Array.isArray(storedSources) ? storedSources : [];
			const recent = [sourceId, ...oldSources.filter(id => id !== sourceId)];
			for (const expired of recent.slice(4)) localStorage.removeItem(CATALOG_ARTWORK_HEAD + ":" + expired);
			const payload = JSON.stringify({ updatedAt, icons: head });
			if (payload !== JSON.stringify(previous)) localStorage.setItem(key, payload);
			if (oldSources[0] !== sourceId) localStorage.setItem(CATALOG_ARTWORK_HEAD, JSON.stringify(recent.slice(0, 4)));
		} catch {}
	}

	function warmCatalogImages(assets) {
		if (typeof Image !== "function" || typeof Image.prototype.decode !== "function") return Promise.resolve();
		return Promise.allSettled([...new Set(assets)].filter(src => typeof src === "string" && src.startsWith("data:image/")).map(src => {
			const existing = warmedCatalogImages.get(src);
			if (existing) return existing.ready;
			const image = new Image();
			image.src = src;
			const ready = image.decode().then(() => { markArtworkReady(image); }, (error) => {
				if (warmedCatalogImages.get(src)?.ready === ready) warmedCatalogImages.delete(src);
				throw error;
			});
			if (warmedCatalogImages.size >= 64) warmedCatalogImages.delete(warmedCatalogImages.keys().next().value);
			warmedCatalogImages.set(src, { image, ready });
			return ready;
		}));
	}

	async function loadCatalogOpeningArtwork(sourceId, isDark) {
		if (!sourceId) return null;
		try {
			const snapshot = await api("/market/artwork?opening=1&sourceId=" + encodeURIComponent(sourceId));
			if (snapshot?.format !== CATALOG_ARTWORK_FORMAT || !snapshot.icons || typeof snapshot.revision !== "string") return null;
			if (typeof Image === "function") {
				const assets = (snapshot.openingNames || []).slice(0, 24).map(name => {
					const icon = snapshot.icons[name];
					return (isDark && icon?.dark) || icon?.src;
				});
				let deadline;
				const limit = new Promise(resolve => { deadline = setTimeout(resolve, 180); });
				try {
					await Promise.race([warmCatalogImages(assets), limit]);
				} finally { clearTimeout(deadline); }
			}
			return { ...snapshot, sourceId };
		} catch { return null; }
	}

	function useCatalogArtwork(sourceId, rows, lastScroll, detailKey) {
		const seed = useMemo(() => readCatalogArtworkSeed(sourceId), [sourceId]);
		const [current, setCurrent] = useState(null);
		useEffect(() => {
			if (!sourceId || sourceId === "skills-local" || (!Array.isArray(rows) && rows !== true)) return;
			let active = true;
			let publishTimer;
			let pollTimer;
			// Catalog revision changes get their own request. Scope the pending lookup
			// to the actual array so an old catalog cannot publish over a new one.
			let pending = artworkRequests.get(sourceId);
			if (!pending || pending.rows !== rows || pending.detailKey !== detailKey) {
				pending = { rows, detailKey, promise: api("/market/artwork?sourceId=" + encodeURIComponent(sourceId)) };
				artworkRequests.set(sourceId, pending);
				const clear = () => { if (artworkRequests.get(sourceId) === pending) artworkRequests.delete(sourceId); };
				pending.promise.then(clear, clear);
			}
			const poll = (path) => {
				if (active) pollTimer = setTimeout(() => api(path).then(accept, () => poll(path)), 2200);
			};
			const accept = (snapshot) => {
				if (!active || snapshot?.format !== CATALOG_ARTWORK_FORMAT) return;
				if (snapshot?.pending) {
					const path = "/market/artwork?sourceId=" + encodeURIComponent(sourceId) + "&revision=" + encodeURIComponent(snapshot.revision || "");
					poll(path);
				}
				if (!snapshot?.icons || typeof snapshot.revision !== "string") return;
				const previous = catalogArtwork.get(sourceId);
				if (Math.max(previous?.updatedAt || 0, seed?.updatedAt || 0) > (snapshot.updatedAt || 0)) return;
				if (publishTimer !== undefined) clearTimeout(publishTimer);
				const value = previous?.revision === snapshot.revision ? previous : { ...snapshot, sourceId };
				const publish = () => {
					const remaining = 180 - (Date.now() - (lastScroll?.current || 0));
					if (remaining > 0) {
						publishTimer = setTimeout(publish, remaining);
						return;
					}
					const latest = rememberCatalogArtwork(sourceId, value);
					const show = () => setCurrent(latest);
					if (previous && typeof React.startTransition === "function") React.startTransition(show);
					else show();
				};
				publish();
			};
			pending.promise.then(accept, () => {});
			return () => { active = false; clearTimeout(publishTimer); clearTimeout(pollTimer); };
		}, [sourceId, rows, lastScroll, detailKey, seed]);
		const shared = catalogArtwork.get(sourceId);
		const snapshot = current?.sourceId === sourceId && (current.updatedAt || 0) >= (shared?.updatedAt || 0) ? current : shared;
		return { icons: snapshot?.icons || seed?.icons, ready: !!snapshot, updatedAt: snapshot?.updatedAt };
	}

	function CatalogArtworkSubscription({ sourceId, rows, lastScroll, onChange }) {
		const { icons } = useCatalogArtwork(sourceId, rows || true, lastScroll);
		useEffect(() => { if (icons) onChange(sourceId, icons); }, [sourceId, icons, onChange]);
		return null;
	}
