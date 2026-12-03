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
	const CATALOG_FALLBACK_STYLE = Object.entries(CATALOG_FALLBACK_ART)
		.map(([name, image]) => `\n.cpm-market-artwork[data-cpm-graphic="${name}"] { --cpm-local-artwork: url("${image}"); }`).join("");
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
		return [...new Set([...inputIcons, directoryIcon, ...declared, brand, ...portrait, favicon, getGithubAvatarUrl(plugin)].filter((url) => typeof url === "string" && (url.startsWith("/universal-plugin-hub/api/") || url.startsWith("data:image/"))))];
	}

	function listingIconCandidates(plugin, isDark) {
		const icons = plugin?.icons;
		if (isDark && icons?.themed && icons.dark?.length) return icons.dark;
		return icons?.light?.length ? icons.light : icons?.dark || [];
	}

	function CatalogPluginIcon({ plugin, artwork, eager, isDark }) {
		const [shown, setShown] = useState(null);
		const local = listingIconCandidates(plugin, isDark)[0];
		const installed = plugin.icons?.previews?.[local] || (local?.startsWith("data:image/") ? local : null);
		const publisher = artwork?.publisher ? artwork.src : plugin.icons?.previews?.[getGithubAvatarUrl(plugin)];
		const bundledBrand = getBundledPluginBrand(plugin);
		const brand = bundledBrand || publisher;
		const verified = getVerifiedPluginArtwork(plugin, String(plugin.name || "").toLowerCase());
		const configured = isDark && artwork?.dark ? artwork.dark : artwork?.src;
		const selected = artwork?.publisher ? installed : artwork?.product ? installed || configured : configured || installed;
		const image = (verified?.directory ? verified.src : selected) || bundledBrand;
		const renderImage = (src, pending) => h("img", {
			key: src, src, alt: "", decoding: eager ? "sync" : "async", loading: eager ? "eager" : "lazy",
			width: 38, height: 38,
			ref: (img) => { markArtworkReady(img); },
			onLoad: (event) => { if (markArtworkReady(event.currentTarget) && pending) setShown(src); },
			onError: (event) => event.currentTarget.setAttribute("data-failed", ""),
		});
		return h("span", { className: "cpm-card-icon cpm-market-artwork" + (brand ? " cpm-market-brand" : ""), "aria-hidden": true,
			"data-cpm-graphic": brand ? undefined : getPluginBadge(plugin).icon,
			style: brand ? { "--cpm-local-artwork": `url("${brand}")` } : undefined,
		},
			image && (shown && shown !== image ? [renderImage(shown, false), renderImage(image, true)] : renderImage(image, true)),
		);
	}

	const fittedArtwork = new Map();
	let artworkCanvas;
	function fitArtwork(image) {
		const { naturalWidth, naturalHeight, src } = image;
		if (!src.startsWith("data:image/") || !naturalHeight || typeof document === "undefined") return null;
		if (fittedArtwork.has(src)) return fittedArtwork.get(src);
		const size = 48;
		let fit = null;
		try {
			if (!artworkCanvas) {
				artworkCanvas = document.createElement("canvas");
				artworkCanvas.width = artworkCanvas.height = size;
			}
			const context = artworkCanvas.getContext("2d", { willReadFrequently: true });
			const ratio = size / Math.max(naturalWidth, naturalHeight);
			const width = naturalWidth * ratio, height = naturalHeight * ratio;
			context.clearRect(0, 0, size, size);
			context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
			const pixels = context.getImageData(0, 0, size, size).data;
			let left = size, right = -1, top = size, bottom = -1;
			let ink = 0, opaque = 0, light = 0, dark = 0, neutral = 0;
			for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
				const offset = (y * size + x) * 4;
				const alpha = pixels[offset + 3];
				if (alpha < 40) continue;
				left = Math.min(left, x); right = Math.max(right, x);
				top = Math.min(top, y); bottom = Math.max(bottom, y);
				ink++;
				if (alpha >= 225) opaque++;
				const red = pixels[offset], green = pixels[offset + 1], blue = pixels[offset + 2];
				const min = Math.min(red, green, blue), max = Math.max(red, green, blue);
				if (min > 195) light++;
				if (max < 110) dark++;
				if (max - min < 16) neutral++;
			}
			if (!ink) {
				fit = { empty: true };
			} else if (opaque >= size * size * .9) {
				// Nearly opaque tiles already have a backdrop and can fill the rounded box.
				fit = { fill: true };
			} else {
				const visibleWidth = right - left + 1, visibleHeight = bottom - top + 1;
				const longest = Math.max(visibleWidth, visibleHeight);
				const shortest = Math.min(visibleWidth, visibleHeight);
				// Give wordmarks a little more room while keeping transparent logo bounds centered.
				const target = shortest < longest / 2 ? .9 : .82;
				const scale = Math.min(2.35, size * target / longest);
				const shift = (a, b) => (size - a - b - 1) * scale * 50 / size;
				fit = { transform: `translate(${shift(left, right)}%, ${shift(top, bottom)}%) scale(${scale})` };
				if (light > ink * .82) fit.ink = "light";
				if (ink < size * size * .75 && dark > ink * .72) {
					fit.ink = neutral > ink * .98 ? "dark-monochrome" : "dark";
				}
			}
		} catch {}
		if (fittedArtwork.size >= 1024) fittedArtwork.delete(fittedArtwork.keys().next().value);
		fittedArtwork.set(src, fit);
		return fit;
	}

	function markArtworkReady(image) {
		if (!image?.complete || !image.naturalWidth || image.hasAttribute("data-failed")) return false;
		if (image.hasAttribute("data-ready")) return true;
		const fit = fitArtwork(image);
		if (fit?.empty) {
			image.setAttribute("data-failed", "");
			return false;
		}
		if (fit?.transform) image.style.transform = fit.transform;
		if (fit?.fill) image.setAttribute("data-artwork-fill", "");
		if (fit?.ink) image.setAttribute("data-artwork-ink", fit.ink);
		image.setAttribute("data-ready", "");
		return true;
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

			function PluginIcon({ plugin, isDark, eager = false, preferPreview = false, composer = false, artwork, catalog = false }) {
				const candidates = useMemo(() => catalog ? [] : getPluginIconCandidates(plugin, isDark, composer), [plugin, isDark, composer, catalog]);
				if (catalog) return h(CatalogPluginIcon, { plugin, artwork, eager, isDark });
			const first = candidates[0];
			const localPreview = preferPreview && first?.startsWith("/universal-plugin-hub/api/plugin-icon?") && plugin.icons?.previews?.[first];
			if (localPreview) return h(PluginIconImage, {
				key: `preview:${first}`, candidates: [localPreview, ...candidates], plugin, eager,
				fallback: h(PluginIconFallback, { plugin, isDark, eager, underlay: true }),
			});
			const embedded = plugin?.icons?.previews?.[first];
			const fallback = embedded ? h("img", { src: embedded, alt: "", width: 38, height: 38, decoding: "sync", style: { width: "100%", height: "100%", objectFit: "contain" } }) : h(PluginIconFallback, { plugin, isDark, eager, underlay: candidates.length > 0 });
			return candidates.length ? h(PluginIconImage, { key: candidates.join("|"), candidates, plugin, fallback, eager }) : fallback;
		}

		function PluginIconImage({ candidates, plugin, fallback, eager }) {
			const [index, setIndex] = useState(0);
			const [loaded, setLoaded] = useState("");
			const avatarUrl = candidates.slice(index).find((url) => !(FAILED_ICON_URLS.get(url) > Date.now()));
			// History controls scheduling, not visibility: a new <img> can still be
			// fetching or decoding even if this URL loaded on an earlier mount.
			const known = !!avatarUrl && isKnownAvatar(avatarUrl);
			const inline = avatarUrl?.startsWith("data:");
			const imgLoaded = inline || loaded === avatarUrl;
			const renderedFallback = (!inline && typeof React !== "undefined" && typeof PluginIconFallback === "function" && React.isValidElement?.(fallback) && fallback.type === PluginIconFallback)
				? React.cloneElement(fallback, { underlay: !!avatarUrl })
				: fallback;
			return h("span", { className: "cpm-card-icon", style: { position: "relative", overflow: "hidden" } },
				h("span", { className: "cpm-icon-underlay", "aria-hidden": true, style: { position: "absolute", inset: 0, opacity: imgLoaded ? 0 : 1 } }, inline ? null : renderedFallback),
				// A plugin-local icon is a same-origin disk read, so deferring it to
				// the viewport buys nothing and costs a visible placeholder on scroll.
				// Only remote avatars are worth deferring — and never above the fold.
				avatarUrl && h("img", { key: avatarUrl, src: avatarUrl, alt: plugin?.displayName || plugin?.name || "", width: 38, height: 38, decoding: (inline || known) ? "sync" : "async", loading: (inline || eager || known || avatarUrl.indexOf("/api/plugin-icon") >= 0) ? "eager" : "lazy",
					ref: (image) => {
						// A memory-cached image can be ready at commit, before onLoad.
						// Confirm this element before paint to avoid a fallback flash.
						if (image?.complete && image.naturalWidth > 0 && loaded !== avatarUrl) {
							trackLoadedAvatar(avatarUrl);
							setLoaded(avatarUrl);
						}
					},
					style: { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", opacity: imgLoaded ? 1 : 0 },
					onLoad: () => { trackLoadedAvatar(avatarUrl); setLoaded(avatarUrl); },
					onError: () => {
						forgetLoadedAvatar(avatarUrl);
						if (FAILED_ICON_URLS.size >= 512) FAILED_ICON_URLS.delete(FAILED_ICON_URLS.keys().next().value);
						FAILED_ICON_URLS.set(avatarUrl, Date.now() + 60_000);
						setLoaded("");
						setIndex(candidates.indexOf(avatarUrl) + 1);
					},
				}),
			);
		}

	function PluginIconFallback({ plugin, isDark, eager = false, underlay = false }) {
		const badge = getPluginBadge(plugin || {});
		return h("span", {
			className: "cpm-card-icon cpm-fallback-icon",
			"aria-hidden": true,
			style: {
				background: isDark ? "#2b2b31" : "#fff",
				borderColor: isDark ? "rgba(255,255,255,.1)" : "rgba(34,37,58,.09)",
				boxShadow: isDark ? "inset 0 1px 0 rgba(255,255,255,.04)" : "inset 0 1px 0 #fff, 0 1px 2px rgba(27,31,49,.06)",
			},
		},
				h("img", { src: badge.src, alt: "", width: 34, height: 34, loading: underlay ? "lazy" : (eager ? "eager" : "lazy"), decoding: underlay ? "async" : (eager ? "sync" : "async"), ...(underlay ? { fetchPriority: "low" } : {}), style: { objectFit: "contain" } }),
		);
	}
