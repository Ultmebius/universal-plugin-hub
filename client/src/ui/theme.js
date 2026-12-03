	function ensureCss() {
		const styles = CSS + CATALOG_FALLBACK_STYLE;
		let el = document.getElementById("cpm-style");
		if (!el) {
			el = document.createElement("style");
			el.id = "cpm-style";
			el.textContent = styles;
			document.head.appendChild(el);
		} else if (el.textContent !== styles) {
			el.textContent = styles;
		}
	}

	function isDarkMode(ctx, rootEl) {
		// 1. Check DSH ctx.theme service
		try {
			if (ctx && ctx.theme) {
				const t = typeof ctx.theme.getTheme === "function" ? ctx.theme.getTheme() : (typeof ctx.theme.current === "string" ? ctx.theme.current : (typeof ctx.theme === "string" ? ctx.theme : null));
				if (t === "dark") return true;
				if (t === "light") return false;
				if (typeof ctx.theme.isDark === "boolean") return ctx.theme.isDark;
			}
		} catch {}

		// 2. Check HTML / Body attributes and classes
		try {
			const html = document.documentElement;
			const body = document.body;
			const htmlTheme = (html.getAttribute("data-theme") || "").toLowerCase();
			const bodyTheme = (body.getAttribute("data-theme") || "").toLowerCase();
			if (htmlTheme === "light" || bodyTheme === "light") return false;
			if (htmlTheme === "dark" || bodyTheme === "dark") return true;

			if (html.classList.contains("light") || body.classList.contains("light")) return false;
			if (html.classList.contains("dark") || body.classList.contains("dark")) return true;
		} catch {}

		// 3. Inspect computed background of settings container or parent elements
		try {
			let node = rootEl || document.querySelector(".cpm-root") || document.querySelector('[role="dialog"]') || document.querySelector(".settings") || document.body;
			while (node && node !== document.documentElement) {
				const bg = window.getComputedStyle(node).backgroundColor;
				if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
					const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
					if (m && m[1] !== undefined) {
						const lum = (parseInt(m[1]) * 299 + parseInt(m[2]) * 587 + parseInt(m[3]) * 114) / 1000;
						return lum < 150; // true if dark, false if light
					}
				}
				node = node.parentElement;
			}
		} catch {}

		// 4. Default: check document element / body text color
		try {
			const fg = window.getComputedStyle(document.body).color;
			const m = fg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
			if (m && m[1] !== undefined) {
				const lum = (parseInt(m[1]) * 299 + parseInt(m[2]) * 587 + parseInt(m[3]) * 114) / 1000;
				// If text is dark (lum < 150), then background is light!
				return lum > 150;
			}
		} catch {}

		// 5. Check OS/browser media query
		try {
			if (typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
				return true;
			}
		} catch {}

		return false;
	}
