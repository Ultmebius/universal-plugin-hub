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
			if (!relative && !["url", "git-subdir"].includes(source?.source)) return null;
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
			if (!installed?.icons || installed.sourceId === plugin.sourceId) return plugin;
			if (resolved.has(plugin)) return resolved.get(plugin);
			const own = plugin.icons;
			const missing = theme => !own?.[theme]?.length && !own?.portrait?.[theme]?.length && installed.icons[theme]?.length;
			const light = missing("light"), dark = missing("dark");
			const key = (light || dark) && identity(plugin);
			const result = key && key === identity(installed) ? {
				...plugin,
				icons: {
					...own,
					light: light ? installed.icons.light : own?.light,
					dark: dark ? installed.icons.dark : own?.dark,
					previews: { ...installed.icons.previews, ...own?.previews },
				},
			} : plugin;
			resolved.set(plugin, result);
			return result;
		};
	}

		function getPluginIconCandidates(plugin, isDark) {
			const declared = plugin?.icons?.[isDark ? "dark" : "light"] || [];
			const name = String(plugin?.name || "").toLowerCase();
			const author = String(typeof plugin?.author === "string" ? plugin.author : plugin?.author?.name || "").toLowerCase();
			const nameText = ` ${name.replace(/[^a-z0-9]+/g, " ")} `;
			const authorText = ` ${author.replace(/[^a-z0-9]+/g, " ")} `;
			// Prefer the plugin's identity over its publisher (e.g. Playwright/Microsoft).
			const brand = BRAND_ICON_KEYS.find((k) => nameText.includes(k.token)) || BRAND_ICON_KEYS.find((k) => authorText.includes(k.token) || author.replace(/[^a-z0-9]/g, "") === k.key.replace(/[^a-z0-9]/g, ""));
			let favicon = null;
			try {
				const home = new URL(plugin?.homepage);
				if (/^https?:$/.test(home.protocol) && !/(^|\.)github\.com$/i.test(home.hostname)) favicon = `/universal-plugin-hub/api/icon?u=${encodeURIComponent(home.origin + "/favicon.ico")}`;
			} catch {}
			// Portrait artwork (a logotype authored for the publisher's own
			// background) is reported apart from the tile candidates. It goes after
			// the brand mark the plugin can supply, so Exa gets its solid blue tile
			// instead of blue line art that reads as a blank well — but it is still
			// ahead of a guessed favicon.
			const portrait = plugin?.icons?.portrait?.[isDark ? "dark" : "light"] || [];
			return [...new Set([...declared, brand ? BRAND_ICONS[brand.key] : null, getGithubAvatarUrl(plugin), ...portrait, favicon].filter((url) => typeof url === "string" && (url.startsWith("/universal-plugin-hub/api/") || url.startsWith("data:image/"))))];
		}

	function AnthropicIcon({ isDark }) {
		return h("span", {
			className: "cpm-card-icon",
			style: {
				background: isDark ? "#18181b" : "#f4f1ea",
				border: isDark ? "1px solid rgba(255, 255, 255, 0.12)" : "1px solid rgba(0, 0, 0, 0.08)",
			},
		},
			h("svg", {
				width: 22,
				height: 22,
				viewBox: "0 0 24 24",
				fill: isDark ? "#ffffff" : "#18181b",
			},
				h("path", { d: "M11.98 5.95H8.33L3.63 18.07h3.69l.97-2.58h3.72l.97 2.58h3.69L11.98 5.95zm-2.82 7.15 1-2.66 1 2.66h-2z" }),
				h("path", { d: "M16.68 5.95h-3.69l4.7 12.12h3.69L16.68 5.95z" }),
			)
		);
	}

	function Context7Icon({ isDark }) {
		return h("span", {
			className: "cpm-card-icon",
			style: {
				background: isDark ? "#09090b" : "#000000",
				border: isDark ? "1px solid rgba(255, 255, 255, 0.15)" : "1px solid rgba(0, 0, 0, 0.1)",
			},
		},
			h("svg", { width: 22, height: 22, viewBox: "0 0 24 24", fill: "#ffffff" },
				h("path", { d: "M6 5h4v2H8v3l2.5 2L8 14v3h2v2H6V5z" }),
				h("path", { d: "M18 5h-4v2h2v3l-2.5 2 2.5 2v3h-2v2h4V5z" }),
				h("path", { d: "M11.25 11h1.5v2h-1.5z" }),
			)
		);
	}

	// Original Microsoft Fluent Emoji 3D PNGs. MIT; see assets/licenses/fluent-emoji.txt.
	const FLUENT_3D_ICONS = {
		"brain": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FBrain%2F3D%2Fbrain_3d.png",
		"compass-tool": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FCompass%2F3D%2Fcompass_3d.png",
		"chat-circle-dots": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FSpeech%2520balloon%2F3D%2Fspeech_balloon_3d.png",
		"microscope": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FMicroscope%2F3D%2Fmicroscope_3d.png",
		"graduation-cap": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FGraduation%2520cap%2F3D%2Fgraduation_cap_3d.png",
		"notebook": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FNotebook%2F3D%2Fnotebook_3d.png",
		"translate": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FInput%2520latin%2520letters%2F3D%2Finput_latin_letters_3d.png",
		"briefcase": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FBriefcase%2F3D%2Fbriefcase_3d.png",
		"identification-card": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FIdentification%2520card%2F3D%2Fidentification_card_3d.png",
		"scales": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FBalance%2520scale%2F3D%2Fbalance_scale_3d.png",
		"handshake": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FHandshake%2F3D%2Fhandshake_3d.png",
		"magnifying-glass": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FMagnifying%2520glass%2520tilted%2520left%2F3D%2Fmagnifying_glass_tilted_left_3d.png",
		"puzzle-piece": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FPuzzle%2520piece%2F3D%2Fpuzzle_piece_3d.png",
		"presentation-chart": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FBar%2520chart%2F3D%2Fbar_chart_3d.png",
		"image-square": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FFramed%2520picture%2F3D%2Fframed_picture_3d.png",
		"pen-nib": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FMemo%2F3D%2Fmemo_3d.png",
		"code-block": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FLaptop%2F3D%2Flaptop_3d.png",
		"tree-structure": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FWorld%2520map%2F3D%2Fworld_map_3d.png",
		"question": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FRed%2520question%2520mark%2F3D%2Fred_question_mark_3d.png",
		"ticket": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FTicket%2F3D%2Fticket_3d.png",
		"blueprint": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FTriangular%2520ruler%2F3D%2Ftriangular_ruler_3d.png",
		"kanban": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FClipboard%2F3D%2Fclipboard_3d.png",
		"sliders-horizontal": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FControl%2520knobs%2F3D%2Fcontrol_knobs_3d.png",
		"terminal-window": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FDesktop%2520computer%2F3D%2Fdesktop_computer_3d.png",
		"database": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FCard%2520file%2520box%2F3D%2Fcard_file_box_3d.png",
		"cloud": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FCloud%2F3D%2Fcloud_3d.png",
		"shield-check": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FShield%2F3D%2Fshield_3d.png",
		"music-notes": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FMusical%2520notes%2F3D%2Fmusical_notes_3d.png",
		"film-strip": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FClapper%2520board%2F3D%2Fclapper_board_3d.png",
		"globe": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FGlobe%2520with%2520meridians%2F3D%2Fglobe_with_meridians_3d.png",
		"robot": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FRobot%2F3D%2Frobot_3d.png",
		"calendar-blank": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FSpiral%2520calendar%2F3D%2Fspiral_calendar_3d.png",
		"chart-line-up": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FChart%2520increasing%2F3D%2Fchart_increasing_3d.png",
		"stack": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FBooks%2F3D%2Fbooks_3d.png",
		"book-open-text": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FOpen%2520book%2F3D%2Fopen_book_3d.png",
		"cpu": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FDesktop%2520computer%2F3D%2Fdesktop_computer_3d.png",
		"bug": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FLady%2520beetle%2F3D%2Flady_beetle_3d.png",
		"git-branch": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FGear%2F3D%2Fgear_3d.png",
		"link-simple": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FLink%2F3D%2Flink_3d.png",
		"lock-key": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FLocked%2F3D%2Flocked_3d.png",
		"sparkle": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FSparkles%2F3D%2Fsparkles_3d.png",
		"currency-circle-dollar": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FMoney%2520bag%2F3D%2Fmoney_bag_3d.png",
		"shopping-bag-open": "/universal-plugin-hub/api/icon?u=https%3A%2F%2Fraw.githubusercontent.com%2Fmicrosoft%2Ffluentui-emoji%2F1ffb34c752ecf5d402f04cfb4b392c77f57c54bc%2Fassets%2FShopping%2520bags%2F3D%2Fshopping_bags_3d.png",
	};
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
		const badge = { icon, src: FLUENT_3D_ICONS[icon] };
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

		function PluginIcon({ plugin, isDark, eager = false, preferPreview = false }) {
			const candidates = useMemo(() => getPluginIconCandidates(plugin, isDark), [plugin, isDark]);
			const first = candidates[0];
			const localPreview = preferPreview && first?.startsWith("/universal-plugin-hub/api/plugin-icon?") && plugin.icons?.previews?.[first];
			if (localPreview) return h(PluginIconImage, {
				key: `preview:${first}`, candidates: [localPreview, ...candidates], plugin, eager,
				fallback: h(PluginIconFallback, { plugin, isDark, eager, underlay: true }),
			});
			const embedded = plugin?.icons?.previews?.[candidates[0]] || candidates.find((url) => url.startsWith("data:image/"));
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
					style: { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", borderRadius: "inherit", opacity: imgLoaded ? 1 : 0 },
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
		const name = (plugin?.name || "").toLowerCase();
		const author = (typeof plugin?.author === "string" ? plugin.author : (plugin?.author && plugin.author.name) || "").trim().toLowerCase();
		const badge = getPluginBadge(plugin || {});

		// 1. Context7 official icon
		if (name.includes("context7")) {
			return h(Context7Icon, { isDark });
		}

		// 3. Anthropic official plugins (when no specific third-party brand was matched)
		const isAnthropic = (plugin && (!plugin.sourceId || plugin.sourceId === "anthropic")) && (
			author === "anthropic" ||
			author.includes("anthropic") ||
			(typeof plugin?.source === "string" && plugin.source.startsWith("./plugins/")) ||
			name.startsWith("claude-") ||
			name.startsWith("agent-sdk") ||
			name.startsWith("anthropic") ||
			name.startsWith("code-") ||
			name.startsWith("commit-") ||
			name.startsWith("feature-") ||
			name.startsWith("hookify") ||
			name.startsWith("pr-review") ||
			name.startsWith("skill-creator") ||
			name.startsWith("security-guidance") ||
			name.startsWith("session-report") ||
			name.startsWith("evals") ||
			name.startsWith("prompt-improver") ||
			name.includes("claude-code")
		);

		if (isAnthropic) {
			return h(AnthropicIcon, { isDark });
		}

		// Use the upstream 3D PNG unchanged; declared logos retain priority.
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
