	const CATALOG_ARTWORK_HEAD_VERSION = 5;
	const CATALOG_ARTWORK_FORMAT = 8;
	const CATALOG_ARTWORK_HEAD = `cpm_catalog_artwork_head_v${CATALOG_ARTWORK_HEAD_VERSION}`;
	const catalogArtwork = new Map();
	const artworkRequests = new Map();
	// The row array lives as long as the catalog in SESSION_STORE. Dropping
	// or refreshing that catalog also releases its previously validated art.
	let artworkByRows = new WeakMap();
	const warmedCatalogImages = new Map();
	const preparedCatalogScreens = new Map();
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
		if (current) {
			const difference = (current.updatedAt || 0) - (snapshot.updatedAt || 0);
			if (difference > 0 || (difference === 0 && snapshot.partial && !current.partial)) return current;
		}
		catalogArtwork.delete(sourceId);
		if (catalogArtwork.size >= 4) catalogArtwork.delete(catalogArtwork.keys().next().value);
		catalogArtwork.set(sourceId, snapshot);
		return snapshot;
	}

	function rememberCatalogArtworkPreview(sourceId, preview) {
		if (preview?.format === CATALOG_ARTWORK_FORMAT && preview.sourceId === sourceId && preview.icons) {
			rememberCatalogArtwork(sourceId, { ...preview, partial: true });
		}
	}

	function readCatalogBootArtwork(sourceId) {
		const boot = globalThis.__UPH_CATALOG_ARTWORK__;
		return boot?.format === CATALOG_ARTWORK_FORMAT && boot.sourceId === sourceId ? boot : null;
	}

	function removeCatalogArtworkHead(sourceId, expectedUpdatedAt) {
		const key = CATALOG_ARTWORK_HEAD + ":" + sourceId;
		try {
			if (expectedUpdatedAt === undefined || readCatalogStorage(key, null)?.updatedAt === expectedUpdatedAt) {
				localStorage.removeItem(key);
			}
		} catch {}
	}

	function forgetCatalogArtwork(sourceId) {
		artworkByRows = new WeakMap();
		catalogArtwork.delete(sourceId);
		artworkRequests.delete(sourceId);
		preparedCatalogScreens.delete(sourceId);
		removeCatalogArtworkHead(sourceId);
		if (readCatalogBootArtwork(sourceId)) globalThis.__UPH_CATALOG_ARTWORK__ = null;
	}

	function readCatalogArtworkSeed(sourceId) {
		const fromServer = readCatalogBootArtwork(sourceId);
		try {
			cleanCatalogArtworkStorage();
			const saved = readCatalogStorage(CATALOG_ARTWORK_HEAD + ":" + sourceId, null);
			if (saved?.icons && Number.isFinite(saved.updatedAt)) {
				if (!fromServer || saved.updatedAt > fromServer.updatedAt) return saved;
				if (saved.updatedAt === fromServer.updatedAt) {
					// The server's standard ordering and the last rendered grid
					// can cover different cards from the same artwork revision.
					return { ...saved, ...fromServer, icons: { ...saved.icons, ...fromServer.icons } };
				}
			}
		} catch {}
		return fromServer;
	}

	function saveCatalogArtworkHead(sourceId, icons, visible, updatedAt = 0, pending = false) {
		// Keep just the initial screen's artwork in synchronous storage.
		// The complete snapshot is saved on the plugin server.
		const head = Object.create(null);
		const fallbackNames = [];
		let remaining = 256 * 1024;
		for (const { name } of visible) {
			const entry = icons[name];
			if (!entry?.src) {
				if (!pending || (pending !== true && !pending.has(name))) fallbackNames.push(name);
				continue;
			}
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
			const payload = JSON.stringify({ updatedAt, icons: head, fallbackNames });
			if (payload !== JSON.stringify(previous)) localStorage.setItem(key, payload);
			if (oldSources[0] !== sourceId) localStorage.setItem(CATALOG_ARTWORK_HEAD, JSON.stringify(recent.slice(0, 4)));
		} catch {}
	}

	function warmCatalogImage(src) {
		const existing = warmedCatalogImages.get(src);
		if (existing) return existing.ready;
		const image = new Image();
		image.src = src;
		const ready = image.decode().then(() => markArtworkReady(image), () => false).then(valid => {
			if (!valid && warmedCatalogImages.get(src)?.ready === ready) warmedCatalogImages.delete(src);
			return valid;
		});
		if (warmedCatalogImages.size >= 192) warmedCatalogImages.delete(warmedCatalogImages.keys().next().value);
		warmedCatalogImages.set(src, { image, ready });
		return ready;
	}

	function warmCatalogImages(assets) {
		if (typeof Image !== "function" || typeof Image.prototype.decode !== "function") return Promise.resolve();
		return Promise.all([...new Set(assets)].filter(isCatalogImageSource).map(warmCatalogImage));
	}

	function warmRecentCatalogArtwork(isDark) {
		const recent = readCatalogStorage(CATALOG_ARTWORK_HEAD, []);
		if (!Array.isArray(recent)) return;
		const known = new Set(SESSION_STORE.state.sources.map(source => source.id));
		for (const sourceId of recent.filter(id => id !== SESSION_STORE.activeSourceId && known.has(id)).slice(0, 2)) {
			const icons = readCatalogArtworkSeed(sourceId)?.icons;
			if (!icons) continue;
			const assets = Object.entries(icons).slice(0, 56).map(([name, artwork]) =>
				catalogImageCandidates({ name, sourceId }, artwork, isDark)[0]);
			void warmCatalogImages(assets);
		}
	}

	async function loadCatalogOpeningArtwork(sourceId, isDark, signal) {
		if (!sourceId) return null;
		try {
			const snapshot = await api("/market/artwork?opening=1&sourceId=" + encodeURIComponent(sourceId), { signal });
			if (snapshot?.format !== CATALOG_ARTWORK_FORMAT || !snapshot.icons || typeof snapshot.revision !== "string") return null;
			if (!signal && typeof Image === "function") {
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

	function readPreparedCatalogScreen(sourceId, isDark) {
		const screen = preparedCatalogScreens.get(sourceId);
		return screen?.isDark === isDark ? screen.icons : undefined;
	}

	async function prepareCatalogScreen(sourceId, rows, isDark, signal) {
		if (!rows.length || typeof Image !== "function" || typeof Image.prototype.decode !== "function") return;
		const previous = readPreparedCatalogScreen(sourceId, isDark);
		if (rows.every(plugin => previous?.has(plugin.name))) return;
		const seed = readCatalogArtworkSeed(sourceId);
		let snapshot = catalogArtwork.get(sourceId);
		const missing = rows.some(({ name }) => !previous?.has(name) && !snapshot?.icons?.[name]
			&& !seed?.icons?.[name] && !seed?.fallbackNames?.includes(name));
		if (missing && (!snapshot || snapshot.partial || snapshot.scanning)) {
			const opening = await loadCatalogOpeningArtwork(sourceId, isDark, signal);
			if (opening) snapshot = rememberCatalogArtwork(sourceId, { ...opening, partial: true });
		}
		const icons = { ...seed?.icons, ...snapshot?.icons };
		const selected = new Map(previous);
		let stop;
		const limit = new Promise(resolve => {
			stop = resolve;
			if (signal.aborted) resolve();
			else signal.addEventListener("abort", resolve, { once: true });
		});
		try {
			await Promise.race([limit, Promise.all(rows.map(async plugin => {
				if (selected.has(plugin.name)) return;
				for (const src of catalogImageCandidates(plugin, icons[plugin.name], isDark)) {
					if (signal.aborted) break;
					if (await warmCatalogImage(src)) {
						selected.set(plugin.name, src);
						return;
					}
				}
			}))]);
		} finally {
			signal.removeEventListener("abort", stop);
		}
		if (signal.aborted && signal.reason?.name !== "TimeoutError") return;
		// Every tile on the incoming screen gets either a decoded image or its
		// final badge. Slow images may be tried again on an explicit refresh.
		const result = new Map(previous);
		for (const { name } of rows) result.set(name, selected.get(name) ?? null);
		preparedCatalogScreens.delete(sourceId);
		if (preparedCatalogScreens.size >= 16) preparedCatalogScreens.delete(preparedCatalogScreens.keys().next().value);
		preparedCatalogScreens.set(sourceId, { isDark, icons: result });
	}

	function useCatalogArtwork(sourceId, rows, lastScroll, detailKey) {
		const seed = useMemo(() => readCatalogArtworkSeed(sourceId), [sourceId]);
		const [current, setCurrent] = useState(null);
		const [failedSource, setFailedSource] = useState(null);
		useEffect(() => {
			if (!sourceId || sourceId === "skills-local" || (!Array.isArray(rows) && rows !== true)) return;
			const verified = artworkByRows.get(rows);
			const recent = catalogArtwork.get(sourceId);
			if (verified?.snapshot.sourceId === sourceId && verified.detailKey === detailKey
				&& verified.expires > Date.now() && (!recent || recent === verified.snapshot)) return;
			let active = true;
			let publishTimer;
			let pollTimer;
			let failures = 0;
			const requestPath = "/market/artwork?sourceId=" + encodeURIComponent(sourceId);
			const cached = recent || (verified?.snapshot.sourceId === sourceId ? verified.snapshot : null);
			const request = cached?.revision && cached.status !== undefined && !cached.partial
				? requestPath + "&revision=" + encodeURIComponent(cached.revision) : requestPath;
			// Catalog revision changes get their own request. Scope the pending lookup
			// to the actual array so an old catalog cannot publish over a new one.
			let pending = artworkRequests.get(sourceId);
			if (!pending || pending.rows !== rows || pending.detailKey !== detailKey) {
				pending = { rows, detailKey, promise: api(request) };
				artworkRequests.set(sourceId, pending);
				const clear = () => { if (artworkRequests.get(sourceId) === pending) artworkRequests.delete(sourceId); };
				pending.promise.then(clear, clear);
			}
			const poll = (path, delay) => {
				if (active) pollTimer = setTimeout(() => api(path).then(accept, retry), delay);
			};
			const retry = () => {
				if (!active) return;
				failures++;
				if (failures >= 2) setFailedSource(sourceId);
				poll(requestPath, 2200);
			};
			const accept = (snapshot) => {
				if (!active) return;
				if (snapshot?.format !== CATALOG_ARTWORK_FORMAT) return retry();
				if (snapshot?.pending) {
					const path = requestPath + "&revision=" + encodeURIComponent(snapshot.revision || "");
					poll(path, 350);
				}
				const previous = catalogArtwork.get(sourceId);
				const sameRevision = previous && previous.revision === snapshot.revision && !previous.partial;
				const icons = snapshot.icons || (sameRevision ? previous.icons : cached?.revision === snapshot.revision ? cached?.icons : null);
				if (!icons || typeof snapshot.revision !== "string") {
					if (!snapshot.pending) retry();
					return;
				}
				failures = 0;
				setFailedSource(previous => previous === sourceId ? null : previous);
				const updatedAt = snapshot.updatedAt || 0;
				if (Math.max(previous?.updatedAt || 0, readCatalogBootArtwork(sourceId)?.updatedAt || 0) > updatedAt) return;
				// A browser preview can outlive its server cache. Once the host
				// answers, only host snapshots may reject an older response.
				if (!snapshot.pending && seed?.updatedAt > updatedAt) removeCatalogArtworkHead(sourceId, seed.updatedAt);
				if (publishTimer !== undefined) clearTimeout(publishTimer);
				const status = snapshot.pending ? snapshot.pendingNames?.join("\0") ?? true : false;
				const value = sameRevision && previous.status === status && previous.scanning === snapshot.scanning ? previous : { ...snapshot, icons, sourceId, status };
				const publish = () => {
					const remaining = 180 - (Date.now() - (lastScroll?.current || 0));
					if (remaining > 0) {
						publishTimer = setTimeout(publish, remaining);
						return;
					}
					const latest = rememberCatalogArtwork(sourceId, value);
					if (Array.isArray(rows) && !snapshot.pending && latest === value) {
						artworkByRows.set(rows, { snapshot: latest, detailKey, expires: Date.now() + 5 * 60_000 });
					}
					const show = () => setCurrent(latest);
					if (previous && typeof React.startTransition === "function") React.startTransition(show);
					else show();
				};
				publish();
			};
			pending.promise.then(accept, retry);
			return () => { active = false; clearTimeout(publishTimer); clearTimeout(pollTimer); };
		}, [sourceId, rows, lastScroll, detailKey, seed]);
		const verified = artworkByRows.get(rows)?.snapshot;
		const shared = catalogArtwork.get(sourceId) || (verified?.sourceId === sourceId ? verified : null);
		const snapshot = current?.sourceId === sourceId && (!shared || (current.updatedAt || 0) > (shared.updatedAt || 0)) ? current : shared;
		const pendingNames = useMemo(() => snapshot?.pendingNames && new Set(snapshot.pendingNames), [snapshot?.pendingNames]);
		const pending = failedSource !== sourceId && (snapshot && !snapshot.partial ? (!!snapshot.pending && (pendingNames || true)) : true);
		const icons = useMemo(() => {
			if (!snapshot) return seed?.icons;
			if ((!snapshot.pending && !snapshot.partial) || !seed?.icons) return snapshot.icons;
			return { ...seed.icons, ...snapshot.icons };
		}, [seed, snapshot]);
		const seedIsCurrent = !snapshot || snapshot.updatedAt === seed?.updatedAt;
		const fallbackNames = useMemo(() => new Set(seedIsCurrent ? seed?.fallbackNames : []), [seed, seedIsCurrent]);
		return { icons, localReady: !!snapshot && !snapshot.partial && !snapshot.scanning, ready: !!snapshot && !snapshot.partial && !snapshot.pending, pending, fallbackNames, updatedAt: snapshot?.updatedAt };
	}

	function CatalogArtworkSubscription({ sourceId, rows, lastScroll, onChange }) {
		const { icons } = useCatalogArtwork(sourceId, rows || true, lastScroll);
		useEffect(() => { if (icons) onChange(sourceId, icons); }, [sourceId, icons, onChange]);
		return null;
	}
