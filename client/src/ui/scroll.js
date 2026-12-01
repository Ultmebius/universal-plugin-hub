	let currentTabAnim = null;
	let currentTabTarget = null;
	/** Compute the clamped scrollLeft needed to fully expose a tab outside edge fade masks. */
	function computeTabRevealScrollLeft(container, tabEl, baseScroll) {
		if (!container || !tabEl) return null;
		const containerWidth = container.clientWidth;
		const scrollWidth = container.scrollWidth;
		if (!Number.isFinite(containerWidth) || !Number.isFinite(scrollWidth) || containerWidth <= 0) return null;
		const maxScroll = Math.max(0, scrollWidth - containerWidth);
		if (maxScroll <= 0) return 0;

		const rawBase = typeof baseScroll === "number" ? baseScroll : container.scrollLeft;
		const currentScroll = Math.max(0, Math.min(maxScroll, Number.isFinite(rawBase) ? rawBase : 0));

		let tabLeft = tabEl.offsetLeft;
		let tabWidth = tabEl.offsetWidth;
		if (typeof container.getBoundingClientRect === "function" && typeof tabEl.getBoundingClientRect === "function") {
			const cRect = container.getBoundingClientRect();
			const tRect = tabEl.getBoundingClientRect();
			if (cRect && tRect && Number.isFinite(tRect.left) && Number.isFinite(cRect.left) && Number.isFinite(tRect.width) && tRect.width > 0) {
				tabLeft = tRect.left - cRect.left + (Number.isFinite(container.scrollLeft) ? container.scrollLeft : 0);
				tabWidth = tRect.width;
			}
		}
		if (!Number.isFinite(tabLeft) || !Number.isFinite(tabWidth) || tabWidth <= 0) return null;
		const tabRight = tabLeft + tabWidth;

		const LEFT_CLEARANCE = 28;
		const RIGHT_CLEARANCE = 32;
		if (tabWidth >= containerWidth - LEFT_CLEARANCE - RIGHT_CLEARANCE) {
			return Math.max(0, Math.min(maxScroll, tabLeft <= LEFT_CLEARANCE ? 0 : tabLeft - LEFT_CLEARANCE));
		}

		const hasLeftFade = currentScroll > 2;
		const hasRightFade = currentScroll < maxScroll - 2;
		const visibleLeft = currentScroll + (hasLeftFade ? LEFT_CLEARANCE : 0);
		const visibleRight = currentScroll + containerWidth - (hasRightFade ? RIGHT_CLEARANCE : 0);

		let targetScroll = currentScroll;
		if (tabLeft < visibleLeft) {
			targetScroll = tabLeft <= LEFT_CLEARANCE ? 0 : (tabLeft - LEFT_CLEARANCE);
		} else if (tabRight > visibleRight) {
			targetScroll = (scrollWidth - tabRight) <= RIGHT_CLEARANCE ? maxScroll : (tabRight - containerWidth + RIGHT_CLEARANCE);
		}
		return Math.max(0, Math.min(maxScroll, targetScroll));
	}

	function smoothScrollTabsTo(container, targetLeft, duration = 280, onUpdate) {
		if (!container) return;
		const startLeft = container.scrollLeft;
		const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
		const clampTarget = Math.max(0, Math.min(maxLeft, targetLeft));
		const reducedMotion = typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

		// Finish instantly when already at target or when reduced motion is enabled.
		if (Math.abs(startLeft - clampTarget) < 0.5 || reducedMotion || duration <= 0) {
			container.scrollLeft = clampTarget;
			if (currentTabAnim) {
				cancelAnimationFrame(currentTabAnim);
				currentTabAnim = null;
			}
			currentTabTarget = null;
			if (typeof SESSION_STORE === "object" && SESSION_STORE) SESSION_STORE.tabsScrollLeft = clampTarget;
			if (typeof onUpdate === "function") onUpdate();
			return;
		}

		if (currentTabAnim && currentTabTarget !== null && Math.abs(currentTabTarget - clampTarget) < 0.5) {
			return;
		}

		if (currentTabAnim) {
			cancelAnimationFrame(currentTabAnim);
			currentTabAnim = null;
		}

		currentTabTarget = clampTarget;
		const startTime = performance.now();
		const distance = clampTarget - startLeft;
		const easeOut = (t) => 1 - Math.pow(1 - t, 3);

		function step(currentTime) {
			if (!container || (!container.parentElement && typeof document !== "undefined" && !document.body.contains(container))) {
				currentTabAnim = null;
				currentTabTarget = null;
				return;
			}
			const elapsed = currentTime - startTime;
			const progress = Math.min(1, elapsed / duration);
			const ease = easeOut(progress);
			container.scrollLeft = startLeft + distance * ease;
			if (typeof onUpdate === "function") onUpdate();
			if (progress < 1) {
				currentTabAnim = requestAnimationFrame(step);
			} else {
				container.scrollLeft = clampTarget;
				currentTabAnim = null;
				currentTabTarget = null;
				if (typeof SESSION_STORE === "object" && SESSION_STORE) SESSION_STORE.tabsScrollLeft = clampTarget;
				if (typeof onUpdate === "function") onUpdate();
			}
		}
		currentTabAnim = requestAnimationFrame(step);
	}

	let currentScrollTopAnim = null;
	function stopScrollTopAnim() {
		if (currentScrollTopAnim) cancelAnimationFrame(currentScrollTopAnim);
		currentScrollTopAnim = null;
	}
	function smoothScrollToTop(container, duration = 280, onUpdate) {
		if (!container) return;
		if (currentScrollTopAnim) {
			cancelAnimationFrame(currentScrollTopAnim);
			currentScrollTopAnim = null;
		}
		const startTop = container.scrollTop;
		if (startTop <= 0) {
			if (typeof onUpdate === "function") onUpdate();
			return;
		}
		const startTime = performance.now();
		const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

		function step(currentTime) {
			if (!container || !container.parentElement && typeof document !== "undefined" && !document.body.contains(container)) {
				currentScrollTopAnim = null;
				return;
			}
			const elapsed = currentTime - startTime;
			const progress = Math.min(1, elapsed / duration);
			const ease = easeOutCubic(progress);
			container.scrollTop = startTop * (1 - ease);
			if (typeof onUpdate === "function") onUpdate();
			if (progress < 1) {
				currentScrollTopAnim = requestAnimationFrame(step);
			} else {
				container.scrollTop = 0;
				currentScrollTopAnim = null;
				if (typeof onUpdate === "function") onUpdate();
			}
		}
		currentScrollTopAnim = requestAnimationFrame(step);
	}
