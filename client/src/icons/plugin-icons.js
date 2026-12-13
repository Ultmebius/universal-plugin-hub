	function getGithubAvatarUrl(plugin) {
		if (!plugin) return null;
		const author = (typeof plugin.author === "string" ? plugin.author : (plugin.author && plugin.author.name) || "").trim().toLowerCase();

		let rawUrl = null;

		// 2. From source.url (Git repos, excluding mirror mono-repos like anthropics/claude-plugins-...)
		if (plugin.source && typeof plugin.source === "object" && typeof plugin.source.url === "string") {
			const m = plugin.source.url.match(/github\.com\/([^/]+)/i);
			if (m && m[1] && !m[1].toLowerCase().includes("anthropics")) {
				rawUrl = `https://github.com/${encodeURIComponent(m[1])}.png?size=80`;
			}
		}

		// 3. From homepage (excluding mirror mono-repos)
		if (!rawUrl && typeof plugin.homepage === "string") {
			const m = plugin.homepage.match(/github\.com\/([^/]+)/i);
			if (m && m[1] && !m[1].toLowerCase().includes("anthropics")) {
				rawUrl = `https://github.com/${encodeURIComponent(m[1])}.png?size=80`;
			}
		}

		// 4. Default author handle
		if (!rawUrl && author && /^[a-z0-9_-]+$/i.test(author) && author !== "anthropic") {
				rawUrl = `https://github.com/${encodeURIComponent(author)}.png?size=80`;
		}

		if (rawUrl) {
			return `/universal-plugin-hub/api/icon?v=2&u=${encodeURIComponent(rawUrl)}`;
		}

		return null;
	}

		const BRAND_ICON_KEYS = Object.keys(BRAND_ICONS).sort((a, b) => b.length - a.length).map((key) => ({ key, token: ` ${key.replace(/[^a-z0-9]+/g, " ")} ` }));
	function createMarketplaceIconResolver(installedByName, sources) {
		const markets = new Map(sources.map(source => [source.id, source.url]));
		const resolved = new WeakMap();
		const identity = (plugin) => {
			const source = plugin.source;
			const relative = typeof source === "string" && /^\.(?:\/|$)/.test(source);
			if (!relative && !["url", "git-subdir", "github"].includes(source?.source)) return null;
			const dir = relative ? source : (source.path ?? "");
			if (typeof dir !== "string" || /^\/|[:\\]/.test(dir) || dir.split("/").includes("..")) return null;
			try {
				const repo = new URL(relative ? markets.get(plugin.sourceId) : source.url);
				if (!/^https?:$/.test(repo.protocol) || repo.username || repo.password || repo.search || repo.hash) return null;
				const pathname = repo.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
				if (!pathname) return null;
				const repoPath = repo.hostname === "github.com" ? pathname.toLowerCase() : pathname;
				return `${repo.origin}${repoPath}\n${dir.split("/").filter(part => part && part !== ".").join("/")}`;
			} catch { return null; }
		};
		return plugin => {
			const installed = installedByName.get(plugin.name);
			if (!installed?.icons) return plugin;
			if (resolved.has(plugin)) return resolved.get(plugin);
			const own = plugin.icons;
			const missing = theme => !own?.[theme]?.length && !own?.portrait?.[theme]?.length && installed.icons[theme]?.length;
			const light = missing("light"), dark = missing("dark");
			const key = (light || dark) && identity(plugin);
			const samePlugin = installed.sourceId === plugin.sourceId || (key && key === identity(installed));
			const result = samePlugin && (light || dark) ? {
				...plugin,
				icons: {
					...own,
					...(!own && installed.icons.themed ? { themed: true } : {}),
					light: light ? installed.icons.light : own?.light,
					dark: dark ? installed.icons.dark : own?.dark,
					previews: { ...installed.icons.previews, ...own?.previews },
				},
			} : plugin;
			resolved.set(plugin, result);
			return result;
		};
	}

	const pluginBrandArtwork = new WeakMap();
	const ANTHROPIC_MARK = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 38 38"><path fill="#f4f1ea" d="M0 0h38v38H0z"/><path fill="#18181b" transform="translate(2.2 2.2) scale(1.4)" d="M11.98 5.95H8.33L3.63 18.07h3.69l.97-2.58h3.72l.97 2.58h3.69L11.98 5.95zm-2.82 7.15 1-2.66 1 2.66h-2zM16.68 5.95h-3.69l4.7 12.12h3.69l-4.7-12.12z"/></svg>');
	const CONTEXT7_MARK = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 38 38"><path fill="#09090b" d="M0 0h38v38H0z"/><path fill="#fff" transform="translate(7 7)" d="M6 5h4v2H8v3l2.5 2L8 14v3h2v2H6V5zm12 0h-4v2h2v3l-2.5 2 2.5 2v3h-2v2h4V5zm-6.75 6h1.5v2h-1.5z"/></svg>');
	// 64px derivatives of the bundled Fluent Emoji artwork. See assets/licenses/fluent-emoji.txt.
	const CATALOG_FALLBACK_ART = /* @embed catalog-fallback-art */ {};
	const VERIFIED_BRAND_ART = /* @embed verified-brand-art */ {};
	function catalogFallbackStyle() {
		return Object.entries(CATALOG_FALLBACK_ART)
			.map(([name, image]) => `\n.cpm-market-artwork[data-cpm-graphic="${name}"] { --cpm-local-artwork: url("${image}"); }`).join("");
	}
	function getVerifiedPluginArtwork(plugin, name) {
		if (!Object.hasOwn(VERIFIED_BRAND_ART, name)) return null;
		const entry = VERIFIED_BRAND_ART[name];
		const repository = String(plugin.source?.url || "").toLowerCase().replace(/\/$/, "").replace(/\.git$/, "");
		const matches = entry.repositories.includes(repository)
			|| (entry.directory ? !repository && entry.sources?.includes(plugin.sourceId) : plugin.sourceId === "anthropic");
		return matches ? entry : null;
	}

	function getBundledPluginBrand(plugin) {
		if (!plugin || typeof plugin !== "object") return null;
		if (pluginBrandArtwork.has(plugin)) return pluginBrandArtwork.get(plugin);
		const name = String(plugin.name || "").toLowerCase();
		const author = String(typeof plugin.author === "string" ? plugin.author : plugin.author?.name || "").toLowerCase();
		const nameText = ` ${name.replace(/[^a-z0-9]+/g, " ")} `;
		const authorText = ` ${author.replace(/[^a-z0-9]+/g, " ")} `;
		const authorKey = author.replace(/[^a-z0-9]/g, "");
		const brand = BRAND_ICON_KEYS.find((k) => nameText.includes(k.token))
			|| BRAND_ICON_KEYS.find((k) => authorText.includes(k.token) || authorKey === k.key.replace(/[^a-z0-9]/g, ""));
		const anthropic = (plugin.sourceId === "anthropic" || !plugin.sourceId) && (author === "anthropic" || name.startsWith("anthropic"));
		const official = getVerifiedPluginArtwork(plugin, name);
		const image = official?.src || (brand ? BRAND_ICONS[brand.key] : name === "context7" ? CONTEXT7_MARK : anthropic ? ANTHROPIC_MARK : null);
		pluginBrandArtwork.set(plugin, image);
		return image;
	}

	function getPluginIconCandidates(plugin, isDark, composer = false) {
		const theme = isDark ? "dark" : "light";
		const declared = listingIconCandidates(plugin, isDark);
		const inputIcons = composer ? plugin?.icons?.composer?.[theme] || [] : [];
		const otherInputIcons = composer ? plugin?.icons?.composer?.[isDark ? "light" : "dark"] || [] : [];
		const otherDeclared = plugin?.icons?.themed ? listingIconCandidates(plugin, !isDark) : [];
		const verified = getVerifiedPluginArtwork(plugin || {}, String(plugin?.name || "").toLowerCase());
		const directoryIcon = verified?.directory ? verified.src : null;
		const brand = getBundledPluginBrand(plugin);
		if (plugin?.iconsDeferred && !plugin.icons) return brand ? [brand] : [];
		let favicon = null;
		try {
			const home = new URL(plugin?.homepage);
			if (/^https?:$/.test(home.protocol) && !/(^|\.)github\.com$/i.test(home.hostname)) favicon = `/universal-plugin-hub/api/icon?u=${encodeURIComponent(home.origin + "/favicon.ico")}`;
		} catch {}
		// Display standalone tile artwork before logotypes meant for wider layouts.
		const portrait = [...(plugin?.icons?.portrait?.light || []), ...(plugin?.icons?.portrait?.dark || [])];
		return [...new Set([...inputIcons, directoryIcon, ...declared, ...otherInputIcons, ...otherDeclared, brand, ...portrait, favicon, getGithubAvatarUrl(plugin)].filter((url) => typeof url === "string" && (url.startsWith("/universal-plugin-hub/api/") || url.startsWith("data:image/"))))];
	}

	function listingIconCandidates(plugin, isDark) {
		const icons = plugin?.icons;
		if (isDark && icons?.themed && icons.dark?.length) return icons.dark;
		return icons?.light?.length ? icons.light : icons?.dark || [];
	}

	function catalogIconIdentity(plugin) {
		return JSON.stringify([plugin?.sourceId, plugin?.name, plugin?.source, plugin?.version]);
	}

	function catalogImageCandidates(plugin, artwork, isDark) {
		const { icons } = plugin;
		const installed = listingIconCandidates(plugin, isDark).flatMap(src => [icons?.previews?.[src], src]);
		const publisher = artwork?.publisher ? artwork.src : icons?.previews?.[getGithubAvatarUrl(plugin)];
		const bundledBrand = getBundledPluginBrand(plugin);
		const verified = getVerifiedPluginArtwork(plugin, String(plugin.name || "").toLowerCase());
		const authored = artwork?.publisher ? [] : isDark ? [artwork?.dark, artwork?.src] : [artwork?.src, artwork?.dark];
		const alternate = icons?.themed ? listingIconCandidates(plugin, !isDark).flatMap(src => [icons.previews?.[src], src]) : [];
		return [...new Set([
			verified?.directory ? verified.src : null,
			...(artwork?.product ? [...installed, ...authored] : [...authored, ...installed]),
			...alternate, bundledBrand, publisher,
		].filter(isCatalogImageSource))];
	}

	// Keep the last painted source across navigation. Only the open preview,
	// detail or install dialog subscribes, never the grid or its other cards.
	const WAITING_FOR_LISTING_ICON = Symbol("waiting for listing artwork");
	function catalogIconDisplay(displays, key) {
		if (!displays) return;
		if (displays.has(key)) return displays.get(key);
		let current, listeners;
		const display = {
			read: () => current,
			subscribe(listener) {
				(listeners ??= new Set()).add(listener);
				return () => listeners.delete(listener);
			},
			publish(src) {
				if (current === src) return;
				current = src;
				listeners?.forEach(listener => listener());
			},
		};
		displays.set(key, display);
		return display;
	}

	function SharedCatalogIcon({ display, ...props }) {
		const src = React.useSyncExternalStore(display.subscribe, display.read);
		// On a theme change the card publishes in this same layout pass.
		// Avoid mounting a competing image before that commit finishes.
		const [checked, setChecked] = useState(null);
		useLayoutEffect(() => {
			if (src === undefined) setChecked(display);
		}, [display, src]);
		if (src === undefined && checked !== display) return null;
		if (src === WAITING_FOR_LISTING_ICON) return h(CatalogPluginIcon, { ...props, artworkPending: true, preparedIcon: null });
		// null is a deliberate badge. Only undefined needs normal discovery.
		return h(CatalogPluginIcon, { ...props, key: src, preparedIcon: src });
	}

	function CatalogPluginIcon({ plugin, artwork, artworkPending, presentation, preparedIcon, eager, isDark, publish }) {
		const [shown, setShown] = useState(null);
		const [failures, setFailures] = useState(null);
		// Preserve a painted listing until its identity, theme or explicit
		// refresh changes. An unresolved badge can pick up artwork on return.
		const committed = useRef(null);
		const fresh = useMemo(() => preparedIcon === undefined
			? catalogImageCandidates(plugin, artwork, isDark) : (preparedIcon ? [preparedIcon] : []), [plugin, artwork, isDark, preparedIcon]);
		const previous = committed.current;
		const sameCatalog = presentation?.catalogKey && previous?.visit.catalogKey === presentation.catalogKey;
		const reuse = previous && (presentation === null || previous.visit === presentation || (sameCatalog && shown));
		const candidates = reuse ? previous.candidates : fresh;
		const failureScope = presentation || previous?.visit;
		const failed = failures?.scope === failureScope ? failures?.urls : null;
		const image = candidates.find(src => !failed?.has(src));
		const request = useMemo(() => ({ active: true, scope: failureScope }), [image]);
		useLayoutEffect(() => {
			if (presentation) committed.current = { visit: presentation, candidates };
			// The same DOM image can still be decoding across a refresh.
			// Its eventual failure belongs to the visit that still uses it.
			request.scope = failureScope;
		}, [presentation, candidates, request, failureScope]);
		useLayoutEffect(() => {
			request.active = true;
			return () => { request.active = false; };
		}, [request]);
		const rejectImage = (img, src, pending) => {
			if (!request.active) return;
			img.setAttribute("data-failed", "");
			const { scope } = request;
			if (pending) setFailures(last => {
				const urls = last?.scope === scope ? last?.urls : null;
				return urls?.has(src) ? last : { scope, urls: new Set([...(urls || []), src]) };
			});
		};
		const renderImage = (src, pending) => h("img", {
			key: src, src, alt: "", decoding: "async", loading: eager || src === preparedIcon ? "eager" : "lazy",
			width: 38, height: 38,
			ref: (img) => {
				if (img?.complete && img.naturalWidth > 0) finishImage(img, src, pending);
			},
			onLoad: ({ currentTarget: img }) => {
				finishImage(img, src, pending);
			},
			onError: ({ currentTarget: img }) => rejectImage(img, src, pending),
		});
		function finishImage(img, src, pending) {
			decodeArtwork(img, () => {
				if (request.active && pending && shown !== src) setShown(src);
			}, () => rejectImage(img, src, pending));
		}
		const keepShown = shown && (artworkPending || candidates.length);
		// The prepared screen can paint the exact decoded asset before the
		// mounted image fires load. Both layers reference the same resource.
		const immediate = (preparedIcon && image === preparedIcon) || eager || image?.startsWith("data:image/");
		const underlay = keepShown ? shown : (immediate ? image : null);
		// Before the first paint, share the pending candidate too, so a
		// preview cannot restart from a URL the listing has already rejected.
		const displayed = underlay || image || (artworkPending ? undefined : null);
		useLayoutEffect(() => {
			if (!publish) return;
			if (displayed !== undefined) return publish(displayed);
			// A pending card and an unmounted card need different fallbacks.
			publish(WAITING_FOR_LISTING_ICON);
			return () => publish(undefined);
		}, [publish, displayed]);
		return h("span", { className: "cpm-card-icon cpm-market-artwork", "aria-hidden": true,
			"data-cpm-icon-theme": isDark ? "dark" : "light",
			"data-cpm-icon-pending": (!keepShown && !reuse && artworkPending) || (image && shown !== image) ? "" : undefined,
			"data-cpm-icon-waiting": !underlay && !reuse && artworkPending ? "" : undefined,
			"data-cpm-graphic": image || underlay ? undefined : getPluginBadge(plugin).icon,
			style: underlay ? { "--cpm-local-artwork": `url("${underlay}")` } : undefined,
		},
			image ? (shown && shown !== image ? [renderImage(shown, false), renderImage(image, true)] : renderImage(image, true))
				: keepShown ? renderImage(shown, false) : null,
		);
	}

	function isCatalogImageSource(src) {
		return typeof src === "string" && (src.startsWith("data:image/") || src.startsWith("/universal-plugin-hub/api/plugin-icon?")
			|| src.startsWith("/universal-plugin-hub/api/brand-icon?"));
	}

	const emptyArtwork = new Map();
	const readyArtworkSources = new Set();
	let artworkCanvas;
	function isEmptyRasterArtwork(image) {
		const { src } = image;
		// SVGs can draw differently in the browser and in an offscreen canvas.
		if (typeof document === "undefined") return false;
		const local = typeof window !== "undefined" && src.startsWith(window.location.origin + "/universal-plugin-hub/api/plugin-icon?")
			? new URL(src).searchParams.get("path") : null;
		if (!/^data:image\/(?:png|webp|avif);/i.test(src) && !/\.(?:png|webp|avif)$/i.test(local || "")) return false;
		if (emptyArtwork.has(src)) return emptyArtwork.get(src);
		try {
			const size = 48;
			if (!artworkCanvas) {
				artworkCanvas = document.createElement("canvas");
				artworkCanvas.width = artworkCanvas.height = size;
			}
			const context = artworkCanvas.getContext("2d", { willReadFrequently: true });
			context.clearRect(0, 0, size, size);
			context.drawImage(image, 0, 0, size, size);
			const pixels = context.getImageData(0, 0, size, size).data;
			const empty = !pixels.some((value, index) => index % 4 === 3 && value > 0);
			if (emptyArtwork.size >= 1024) emptyArtwork.delete(emptyArtwork.keys().next().value);
			emptyArtwork.set(src, empty);
			return empty;
		} catch { return false; }
	}

	function markArtworkReady(image) {
		if (!image?.complete || !image.naturalWidth || image.hasAttribute("data-failed")) return false;
		if (image.hasAttribute("data-ready")) return true;
		if (isEmptyRasterArtwork(image)) {
			image.setAttribute("data-failed", "");
			return false;
		}
		if (readyArtworkSources.size >= 256) readyArtworkSources.delete(readyArtworkSources.values().next().value);
		readyArtworkSources.add(image.src);
		image.setAttribute("data-ready", "");
		return true;
	}

	const decodingArtwork = new WeakSet();
	function decodeArtwork(image, onReady, onError) {
		if (image.hasAttribute("data-failed") || decodingArtwork.has(image)) return;
		const finish = () => {
			if (image.isConnected === false && !image.closest?.(".cpm-browse-rows")) return;
			if (markArtworkReady(image)) onReady();
			else onError();
		};
		if (image.hasAttribute("data-ready") || (image.complete && image.naturalWidth && readyArtworkSources.has(image.src))
			|| typeof image.decode !== "function") {
			finish();
			return;
		}
		decodingArtwork.add(image);
		void image.decode().finally(() => decodingArtwork.delete(image)).then(finish, () => {
			if (image.isConnected !== false || image.closest?.(".cpm-browse-rows")) onError();
		});
	}

	const FALLBACK_RULES = [
		[/\b(brainstorm|brainstorming|brain|mind)\b|头脑风暴|大脑/, "brain"],
		[/\b(first principles|mental models?|reasoning|logic)\b|第一性原理|心智模型|逻辑/, "compass-tool"],
		[/\b(bq|interview|grill|grilling|conversation|chat|discuss)\b|面试|沟通|讨论/, "chat-circle-dots"],
		[/\b(resume|cv|profile|identity)\b|简历|档案/, "identification-card"],
		[/\b(salary|negotiation|negotiate|negotiating)\b|谈薪|谈判/, "handshake"],
		[/\b(compare|comparison|decision)\b|对比|决策/, "scales"],
		[/\b(job|career|offer|recruit|hiring|business)\b|求职|招聘|职场/, "briefcase"],
		[/\b(learn eng|english|translate|translation|language|i18n)\b|英语|翻译|语言/, "translate"],
		[/\b(memo|memory|memorize|flashcard|flashcards|maimemo)\b|记忆|背单词|墨墨/, "stack"],
		[/\b(teach|learn|learning|homework|cs61b|education|course|study)\b|教学|学习|课程/, "graduation-cap"],
		[/\b(research|investigate|science|scientific)\b|研究|科研|调研/, "microscope"],
		[/\b(note|notes|notebook|obsidian|wiki|knowledge)\b|笔记|知识库/, "notebook"],
		[/\b(ppt|presentation|presentations|slides|slide|keynote)\b|演示|幻灯片/, "presentation-chart"],
		[/\b(image|photo|picture|draw|illustration|canvas)\b|图像|图片|插画|海报/, "image-square"],
		[/\b(humanizer|unslop|write|writing|writer|copywriting|article|text|markdown)\b|润色|写作|文章|文案/, "pen-nib"],
		[/\b(triage|kanban|project|projects)\b|分诊|看板|项目/, "kanban"],
		[/\b(ticket|tickets|issue|issues)\b|工单|票据/, "ticket"],
		[/\b(spec|specification|plan|planning|blueprint)\b|规格|规范|规划/, "blueprint"],
		[/\b(how|workflow|architecture|orchestration|pipeline|automation)\b|流程|架构|编排/, "tree-structure"],
		[/\b(why|question|questions|explain)\b|为什么|提问|解释/, "question"],
		[/\b(setup|config|configuration|settings|controls)\b|配置|设置/, "sliders-horizontal"],
		[/\b(find|search|discovery|lookup|retrieval|rag)\b|查找|搜索|检索/, "magnifying-glass"],
		[/\b(reverse engineer|cpu|firmware|binary|kernel|chip)\b|逆向|内核|芯片/, "cpu"],
		[/\b(karpathy|implement|code|coding|dev|developer|sdk|lsp|compiler|programming)\b|编程|代码|开发/, "code-block"],
		[/\b(design|ui|ux|frontend|layout|glass|theme|color)\b|设计|界面|布局/, "stack"],
		[/\b(terminal|cli|shell|bash|console|command)\b|终端|命令行/, "terminal-window"],
		[/\b(database|sql|postgres|mysql|redis|storage|data)\b|数据库|存储/, "database"],
		[/\b(security|guard|safety|audit|verify|permission)\b|安全|审计|权限/, "shield-check"],
		[/\b(lock|encryption|privacy|secret|credential|oauth)\b|加密|隐私|密钥/, "lock-key"],
		[/\b(video|film|movie|animation|editing)\b|视频|影片|动画/, "film-strip"],
		[/\b(audio|voice|speech|music|podcast|sound)\b|音乐|语音|音频/, "music-notes"],
		[/\b(calendar|schedule|cron|time|daily)\b|日历|日程|定时/, "calendar-blank"],
		[/\b(chart|analytics|statistics|metrics|growth)\b|图表|统计|增长/, "chart-line-up"],
		[/\b(finance|money|billing|payment|currency)\b|金融|财务|支付/, "currency-circle-dollar"],
		[/\b(shop|shopping|commerce|store|cart)\b|购物|电商|商店/, "shopping-bag-open"],
		[/\b(bug|debug|error|test|testing|diagnosis)\b|调试|测试|诊断/, "bug"],
		[/\b(git|github|branch|commit|repository)\b|分支|提交|仓库/, "git-branch"],
		[/\b(bridge|gateway|integration|connect|link)\b|网关|桥接|连接/, "link-simple"],
		[/\b(cloud|server|deploy|container|docker|backend)\b|云端|部署|服务器/, "cloud"],
		[/\b(web|browser|crawl|scrape|internet)\b|网页|浏览器|网络/, "globe"],
		[/\b(book|docs|documentation|read|reading)\b|文档|阅读|手册/, "book-open-text"],
		[/\b(agent|robot|assistant|bot)\b|智能体|助手|机器人/, "robot"],
		[/\b(ai|llm|prompt|generate|magic)\b|提示词|生成|大模型/, "sparkle"],
		[/\b(plugin|plugins|package|bundle|toolkit)\b|插件|工具箱/, "puzzle-piece"],
	];
	const BADGE_CACHE = new Map();
	function getPluginBadge(plugin) {
		const name = String(plugin?.name || "").toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, " ");
		const display = String(plugin?.displayName || "").toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, " ");
		const description = String(plugin?.description || "").toLowerCase();
		const key = JSON.stringify([name, display, description]);
		if (BADGE_CACHE.has(key)) return BADGE_CACHE.get(key);
		// Names are the strongest signal; incidental words in long descriptions
		// must not turn a writing skill into an audio or transport icon.
		const rule = FALLBACK_RULES.find(([match]) => match.test(name + " " + display))
			|| FALLBACK_RULES.find(([match]) => match.test(description));
		const icon = rule?.[1] || "puzzle-piece";
		const badge = { icon, src: CATALOG_FALLBACK_ART[icon] };
		if (BADGE_CACHE.size >= 1024) BADGE_CACHE.delete(BADGE_CACHE.keys().next().value);
		BADGE_CACHE.set(key, badge);
		return badge;
	}

	// Icons that have rendered at least once. Remembering this across restarts is
	// what stops the cold-start flash: a fresh page used to start with an empty
	// set, so every icon showed its fallback badge until its image arrived —
	// visible only on the rows that actually hit the network, which read as
	// "these few icons reload every time".
	const LOADED_AVATARS = new Set();
		const FAILED_ICON_URLS = new Map();
	const LOADED_AVATARS_KEY = "cpm_loaded_icons_v1";
	// Deferred: touching localStorage while this module is still being evaluated
	// throws outright in a storage-disabled or sandboxed context, and an escaping
	// exception there aborts the whole client module before anything mounts.
	let loadedAvatarsRestored = false;
	function restoreLoadedAvatars() {
		if (loadedAvatarsRestored) return;
		loadedAvatarsRestored = true;
		try {
			const saved = JSON.parse(localStorage.getItem(LOADED_AVATARS_KEY) || "[]");
			if (Array.isArray(saved)) for (const url of saved) if (typeof url === "string" && url) LOADED_AVATARS.add(url);
		} catch {}
	}
	function isKnownAvatar(url) {
		restoreLoadedAvatars();
		return LOADED_AVATARS.has(url);
	}
	let loadedAvatarsDirty = false;
	const defer = (fn) => { try { if (typeof queueMicrotask === "function") return queueMicrotask(fn); } catch {} fn(); };
	function persistLoadedAvatars() {
		if (!loadedAvatarsDirty) return;
		loadedAvatarsDirty = false;
		try { localStorage.setItem(LOADED_AVATARS_KEY, JSON.stringify([...LOADED_AVATARS].slice(-2048))); } catch {}
	}
	function trackLoadedAvatar(url) {
		if (!url || url.startsWith("data:")) return;
		restoreLoadedAvatars();
		// Only a real change is worth a write: a restart re-reports every icon it
		// already knows, and rewriting an identical 2048-entry set on each boot is
		// pure work.
		if (LOADED_AVATARS.has(url)) return;
		if (LOADED_AVATARS.size >= 2048) LOADED_AVATARS.delete(LOADED_AVATARS.values().next().value);
		LOADED_AVATARS.add(url);
		loadedAvatarsDirty = true;
		// Batched: a list of icons loads at once and one write per icon would
		// stringify the whole set dozens of times in the same frame.
		defer(persistLoadedAvatars);
	}
	function forgetLoadedAvatar(url) {
		restoreLoadedAvatars();
		if (!LOADED_AVATARS.delete(url)) return;
		loadedAvatarsDirty = true;
		defer(persistLoadedAvatars);
	}

	function PluginIcon({ plugin, isDark, eager = false, preferPreview = false, composer = false, artwork, artworkPending, presentation, preparedIcon, catalog = false, displayedIcons, listing = false }) {
		const candidates = useMemo(() => catalog ? [] : getPluginIconCandidates(plugin, isDark, composer), [plugin, isDark, composer, catalog]);
		if (catalog) {
			const key = catalogIconIdentity(plugin);
			const display = catalogIconDisplay(displayedIcons, key);
			if (display && !listing) return h(SharedCatalogIcon, { key, display, plugin, artwork, artworkPending, eager, isDark });
			return h(CatalogPluginIcon, {
				key, plugin: plugin || {}, artwork, artworkPending, presentation, preparedIcon, eager, isDark, publish: display?.publish,
			});
		}
		const first = candidates[0];
		if (!first) return h(PluginIconFallback, { plugin, isDark, eager });
		const preview = plugin?.icons?.previews?.[first];
		const usePreview = preview && preferPreview && first.startsWith("/universal-plugin-hub/api/plugin-icon?");
		const images = usePreview ? [preview, ...candidates] : candidates;
		return h(PluginIconImage, { key: JSON.stringify([images, preview]), candidates: images, plugin, preview: usePreview ? null : preview, eager, isDark });
		}

		function PluginIconImage({ candidates, plugin, preview, eager, isDark }) {
			const [index, setIndex] = useState(0);
			const [loaded, setLoaded] = useState("");
			const avatarUrl = candidates.slice(index).find((url) => !(FAILED_ICON_URLS.get(url) > Date.now()));
			if (!avatarUrl) return h(PluginIconFallback, { plugin, isDark, eager });
			// History controls scheduling, not visibility: a new <img> can still be
			// fetching or decoding even if this URL loaded on an earlier mount.
			const known = isKnownAvatar(avatarUrl);
			const inline = avatarUrl.startsWith("data:");
			const local = avatarUrl.startsWith("/universal-plugin-hub/api/plugin-icon?") || avatarUrl.startsWith("/universal-plugin-hub/api/skills/icon?");
			const directBrand = avatarUrl.startsWith("/universal-plugin-hub/api/brand-icon?");
			const imgLoaded = inline || directBrand || loaded === avatarUrl;
			const rejectImage = () => {
				forgetLoadedAvatar(avatarUrl);
				if (FAILED_ICON_URLS.size >= 512) FAILED_ICON_URLS.delete(FAILED_ICON_URLS.keys().next().value);
				FAILED_ICON_URLS.set(avatarUrl, Date.now() + 60_000);
				setLoaded("");
				setIndex(candidates.indexOf(avatarUrl) + 1);
			};
			const confirmImage = (image) => {
				decodeArtwork(image, () => {
					trackLoadedAvatar(avatarUrl);
					setLoaded(avatarUrl);
				}, rejectImage);
			};
			return h("span", {
				className: "cpm-card-icon",
				"aria-hidden": true,
				"data-cpm-icon-theme": isDark ? "dark" : "light",
				"data-cpm-icon-pending": loaded !== avatarUrl ? "" : undefined,
			},
				h("span", { className: "cpm-icon-underlay", style: { opacity: imgLoaded ? 0 : 1 } }, inline || directBrand ? null : preview
					? h("img", { src: preview, alt: "", width: 38, height: 38, decoding: "sync" })
					: h(PluginIconFallback, { plugin, eager, underlay: true })),
				// A local icon is a same-origin disk read, so deferring it to
				// the viewport buys nothing and costs a visible placeholder on scroll.
				// Only remote avatars are worth deferring — and never above the fold.
				h("img", { key: avatarUrl, src: avatarUrl, alt: "", width: 38, height: 38, decoding: (inline || known) ? "sync" : "async", loading: (inline || eager || known || local) ? "eager" : "lazy",
					ref: (image) => {
						// A memory-cached image can be ready at commit, before onLoad.
						// Confirm this element before paint to avoid a fallback flash.
						if (image?.complete && image.naturalWidth > 0 && loaded !== avatarUrl) confirmImage(image);
					},
					style: { opacity: imgLoaded ? 1 : 0 },
					onLoad: ({ currentTarget }) => confirmImage(currentTarget),
					onError: rejectImage,
				}),
			);
		}

	function PluginIconFallback({ plugin, isDark, eager = false, underlay = false }) {
		const badge = getPluginBadge(plugin || {});
		const image = h("img", { className: "cpm-icon-badge", src: badge.src, alt: "", width: 34, height: 34,
			loading: underlay || !eager ? "lazy" : "eager", decoding: underlay || !eager ? "async" : "sync",
			fetchPriority: underlay ? "low" : undefined,
		});
		if (underlay) return image;
		return h("span", {
			className: "cpm-card-icon cpm-fallback-icon",
			"aria-hidden": true,
			"data-cpm-icon-theme": isDark ? "dark" : "light",
		}, image);
	}
