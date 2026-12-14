	const CATALOG_ARTWORK_HEAD_VERSION = 5;
	const CATALOG_ARTWORK_FORMAT = 8;
	const CATALOG_ARTWORK_HEAD = `cpm_catalog_artwork_head_v${CATALOG_ARTWORK_HEAD_VERSION}`;
	const CATALOG_OPENING_TIMEOUT = 2200;
	const CATALOG_ICON_RETRY = 5000;
	const catalogArtwork = new Map();
	const artworkRequests = new Map();
	// The row array lives as long as the catalog in SESSION_STORE. Dropping
	// or refreshing that catalog also releases its previously validated art.
	const artworkByRows = new WeakMap();
	const artworkSourceTokens = new Map();
	const warmedCatalogImages = new Map();
	const preparedCatalogScreens = new Map();
	const preparingCatalogScreens = new Map();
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
			// Two opening requests can cover disjoint tiles of one revision.
			// A full snapshot still replaces the set, including removals.
			if (snapshot.partial && difference === 0 && (!current.revision || !snapshot.revision || current.revision === snapshot.revision)) {
				snapshot = { ...snapshot, icons: { ...current.icons, ...snapshot.icons } };
			}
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
		artworkSourceTokens.delete(sourceId);
		catalogArtwork.delete(sourceId);
		artworkRequests.delete(sourceId);
		forgetPreparedCatalogScreen(sourceId);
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
		const entry = { image, decoded: false };
		entry.ready = image.decode().then(() => markArtworkReady(image), () => false).then(valid => {
			entry.decoded = valid;
			if (!valid && warmedCatalogImages.get(src) === entry) warmedCatalogImages.delete(src);
			return valid;
		});
		if (warmedCatalogImages.size >= 192) warmedCatalogImages.delete(warmedCatalogImages.keys().next().value);
		warmedCatalogImages.set(src, entry);
		return entry.ready;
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
			const assets = Object.entries(icons).slice(0, MARKET_OPENING_CARDS).map(([name, artwork]) =>
				catalogImageCandidates({ name, sourceId }, artwork, isDark)[0]);
			void warmCatalogImages(assets);
		}
	}

	async function loadCatalogOpeningArtwork(sourceId, isDark, signal, names) {
		if (!sourceId) return null;
		try {
			// Keep unusually long names out of the request line. Older hosts
			// simply return the full snapshot as before.
			const selection = names?.map(name => "&name=" + encodeURIComponent(name)).join("");
			const path = "/market/artwork?opening=1&sourceId=" + encodeURIComponent(sourceId);
			const snapshot = await api(path + (selection?.length <= 6000 ? selection : ""), { signal });
			if (snapshot?.format !== CATALOG_ARTWORK_FORMAT || !snapshot.icons || typeof snapshot.revision !== "string") return null;
			if (!signal && typeof Image === "function") {
				const assets = (snapshot.openingNames || []).slice(0, MARKET_OPENING_CARDS).map(name => {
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

	function forgetPreparedCatalogScreen(sourceId) {
		preparingCatalogScreens.delete(sourceId);
		preparedCatalogScreens.delete(sourceId);
	}

	function mergeCatalogArtwork(seed, snapshot) {
		if (!snapshot) return seed?.icons;
		if ((!snapshot.pending && !snapshot.partial) || !seed?.icons) return snapshot.icons;
		return { ...seed.icons, ...snapshot.icons };
	}

	function verifiedArtworkForRows(rows, sourceId) {
		const entry = artworkByRows.get(rows);
		return entry && entry.snapshot.sourceId === sourceId && entry.token === artworkSourceTokens.get(sourceId) ? entry : undefined;
	}

	async function withCatalogPreparation(task, controller = new AbortController()) {
		const timer = setTimeout(() => controller.abort(new globalThis.DOMException("Catalog preparation timed out", "TimeoutError")), CATALOG_OPENING_TIMEOUT);
		try {
			return await task(controller.signal);
		} finally {
			clearTimeout(timer);
		}
	}

	async function prepareCatalogScreen(sourceId, rows, isDark, signal) {
		if (!rows.length || typeof Image !== "function" || typeof Image.prototype.decode !== "function") return;
		const previous = readPreparedCatalogScreen(sourceId, isDark);
		const wanted = rows.map(plugin => ({ plugin, key: catalogIconIdentity(plugin) }));
		const savedFor = ({ plugin, key }) => {
			const entry = previous?.get(plugin.name);
			return entry?.key === key ? entry : undefined;
		};
		if (wanted.every(row => savedFor(row)?.src)) return;
		const seed = readCatalogArtworkSeed(sourceId);
		let snapshot = catalogArtwork.get(sourceId);
		const attempt = {};
		preparingCatalogScreens.set(sourceId, attempt);
		try {
			const missing = wanted.some(row => {
				const { name } = row.plugin;
				const cached = savedFor(row);
				return !cached?.src && (!cached || Date.now() >= cached.retryAt) && !snapshot?.icons?.[name]
					&& !seed?.icons?.[name] && !seed?.fallbackNames?.includes(name);
			});
			if (missing && (!snapshot || snapshot.partial || snapshot.pending)) {
				const opening = await loadCatalogOpeningArtwork(sourceId, isDark, signal, wanted.map(row => row.plugin.name));
				if (preparingCatalogScreens.get(sourceId) !== attempt) return;
				snapshot = opening && !signal.aborted
					? rememberCatalogArtwork(sourceId, { ...opening, partial: true })
					: catalogArtwork.get(sourceId);
			}
			const icons = mergeCatalogArtwork(seed, snapshot);
			const result = new Map(previous);
			let stop;
			const deadline = new Promise(resolve => {
				stop = resolve;
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", resolve, { once: true });
			});
			try {
				await Promise.race([deadline, Promise.all(wanted.map(async row => {
					const { plugin, key } = row;
					const cached = savedFor(row);
					if (cached?.src) return;
					const candidates = catalogImageCandidates(plugin, icons?.[plugin.name], isDark);
					const first = candidates[0];
					if (cached && cached.first === first && Date.now() < cached.retryAt
						&& !candidates.some(src => warmedCatalogImages.get(src)?.decoded)) return;
					result.set(plugin.name, { key, src: null, first, retryAt: Date.now() + CATALOG_ICON_RETRY });
					for (const src of candidates) {
						if (signal.aborted) break;
						if (await warmCatalogImage(src)) {
							result.set(plugin.name, { key, src });
							return;
						}
					}
				}))]);
			} finally {
				signal.removeEventListener("abort", stop);
			}
			if (preparingCatalogScreens.get(sourceId) !== attempt || (signal.aborted && signal.reason?.name !== "TimeoutError")) return;
			// Take a snapshot so a decoder still running after the deadline cannot repaint a visible screen.
			preparedCatalogScreens.delete(sourceId);
			if (preparedCatalogScreens.size >= 16) preparedCatalogScreens.delete(preparedCatalogScreens.keys().next().value);
			preparedCatalogScreens.set(sourceId, { isDark, icons: new Map(result) });
		} finally {
			if (preparingCatalogScreens.get(sourceId) === attempt) preparingCatalogScreens.delete(sourceId);
		}
	}

	function useCatalogArtwork(sourceId, rows, lastScroll, detailKey) {
		const seed = useMemo(() => readCatalogArtworkSeed(sourceId), [sourceId]);
		const [current, setCurrent] = useState(null);
		const [failedSource, setFailedSource] = useState(null);
		useEffect(() => {
			if (!sourceId || sourceId === "skills-local" || (!Array.isArray(rows) && rows !== true)) return;
			const verified = verifiedArtworkForRows(rows, sourceId);
			const recent = catalogArtwork.get(sourceId);
			if (verified && verified.detailKey === detailKey
				&& verified.expires > Date.now() && (!recent || recent === verified.snapshot)) return;
			const token = artworkSourceTokens.get(sourceId) || {};
			artworkSourceTokens.set(sourceId, token);
			let active = true;
			const isCurrent = () => active && artworkSourceTokens.get(sourceId) === token;
			let publishTimer;
			let pollTimer;
			let failures = 0;
			const requestPath = "/market/artwork?sourceId=" + encodeURIComponent(sourceId);
			const cached = recent || verified?.snapshot;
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
				if (isCurrent()) pollTimer = setTimeout(() => { if (isCurrent()) void api(path).then(accept, retry); }, delay);
			};
			const retry = () => {
				if (!isCurrent()) return;
				failures++;
				if (failures >= 2) setFailedSource(sourceId);
				poll(requestPath, 2200);
			};
			const accept = (snapshot) => {
				if (!isCurrent()) return;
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
					if (!isCurrent()) return;
					const remaining = 180 - (Date.now() - (lastScroll?.current || 0));
					if (remaining > 0) {
						publishTimer = setTimeout(publish, remaining);
						return;
					}
					const latest = rememberCatalogArtwork(sourceId, value);
					if (Array.isArray(rows) && !snapshot.pending && latest === value) {
						artworkByRows.set(rows, { snapshot: latest, token, detailKey, expires: Date.now() + 5 * 60_000 });
					}
					const show = () => setCurrent(previous => previous?.snapshot === latest && previous.rows === rows ? previous : { snapshot: latest, rows, token });
					if (previous && typeof React.startTransition === "function") React.startTransition(show);
					else show();
				};
				publish();
			};
			pending.promise.then(accept, retry);
			return () => { active = false; clearTimeout(publishTimer); clearTimeout(pollTimer); };
		}, [sourceId, rows, lastScroll, detailKey, seed]);
		const shared = catalogArtwork.get(sourceId) || verifiedArtworkForRows(rows, sourceId)?.snapshot;
		const local = current && current.snapshot.sourceId === sourceId && current.rows === rows && current.token === artworkSourceTokens.get(sourceId)
			? current.snapshot : undefined;
		const snapshot = local && (!shared || (local.updatedAt || 0) > (shared.updatedAt || 0)) ? local : shared;
		const pendingNames = useMemo(() => snapshot?.pendingNames && new Set(snapshot.pendingNames), [snapshot?.pendingNames]);
		const pending = failedSource !== sourceId && (snapshot && !snapshot.partial ? (!!snapshot.pending && (pendingNames || true)) : true);
		const icons = useMemo(() => mergeCatalogArtwork(seed, snapshot), [seed, snapshot]);
		const seedIsCurrent = !snapshot || snapshot.updatedAt === seed?.updatedAt;
		const fallbackNames = useMemo(() => new Set(seedIsCurrent ? seed?.fallbackNames : []), [seed, seedIsCurrent]);
		return { icons, localReady: !!snapshot && !snapshot.partial && !snapshot.scanning, ready: !!snapshot && !snapshot.partial && !snapshot.pending, pending, fallbackNames, updatedAt: snapshot?.updatedAt };
	}

	function CatalogArtworkSubscription({ sourceId, rows, lastScroll, onChange }) {
		const { icons } = useCatalogArtwork(sourceId, rows || true, lastScroll);
		useEffect(() => { if (icons) onChange(sourceId, icons); }, [sourceId, icons, onChange]);
		return null;
	}
