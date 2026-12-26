	let currentTabAnim = null;
	let currentTabTarget = null;

	function stopTabAnimation() {
		if (currentTabAnim !== null) cancelAnimationFrame(currentTabAnim);
		currentTabAnim = null;
		currentTabTarget = null;
	}

	// Like Chromium middle-click panning: displacement controls speed, not position.
	function bindTabAutoScroll(bar) {
		let stop = null;
		function start(event) {
			if (stop || event.pointerType !== "mouse" || event.button !== 1 || !bar.clientWidth || bar.scrollWidth <= bar.clientWidth) return;
			const { pointerId, clientX } = event;
			bar.setPointerCapture(pointerId);
			event.preventDefault();
			stopTabAnimation();

			const controller = new AbortController();
			const { signal } = controller;
			const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
			// Pointer capture routes movement to the bar, but the cursor still follows
			// the element under the mouse, including outside the bar.
			const root = document.documentElement;
			root.dataset.cpmPan = "horizontal";

			let frame = null, lastTime = 0, speed = 0, target = 0;
			// Keep fractions between frames even when the browser rounds scrollLeft.
			let position = bar.scrollLeft;
			function pause() {
				if (frame !== null) cancelAnimationFrame(frame);
				frame = null;
				speed = 0;
			}
			function tick(now) {
				frame = null;
				const dt = Math.max(0, Math.min(now - lastTime, 50));
				lastTime = now;
				const { scrollWidth, clientWidth } = bar;
				const max = scrollWidth - clientWidth;
				if (max <= 0 || !clientWidth) return stop();
				speed += (target - speed) * (reducedMotion ? 1 : 1 - Math.exp(-dt / 32));
				// A resize can clamp the browser's position before the next frame.
				position = Math.min(max, position);
				position = Math.max(0, Math.min(max, position + speed * dt));
				bar.scrollLeft = position;
				if (position === (target > 0 ? max : 0)) pause();
				else frame = requestAnimationFrame(tick);
			}
			function move(e) {
				if (e.pointerId !== pointerId) return;
				// A second button changes buttons via pointermove, not pointerdown.
				// Keep capture until the final release so it cannot select a source.
				if (e.buttons !== 4) return stop(e.buttons !== 0);
				const dx = e.clientX - clientX;
				const cursor = dx > 15 ? "east" : dx < -15 ? "west" : "horizontal";
				if (root.dataset.cpmPan !== cursor) root.dataset.cpmPan = cursor;
				if (Math.abs(dx) <= 15) return pause();
				// CSS px/ms, capped for short strips. Never coast the wrong way.
				target = Math.sign(dx) * Math.min(2.4, 0.00004 * Math.abs(dx) ** 2.2);
				if (speed * target < 0) speed = 0;
				if (frame === null) {
					position = bar.scrollLeft;
					lastTime = performance.now();
					frame = requestAnimationFrame(tick);
				}
			}
			stop = (keepCapture = false) => {
				controller.abort();
				pause();
				delete root.dataset.cpmPan;
				if (!keepCapture && bar.hasPointerCapture(pointerId)) bar.releasePointerCapture(pointerId);
				stop = null;
			};
			const cancel = () => stop();
			const end = (e) => { if (e.pointerId === pointerId) stop(); };
			bar.addEventListener("pointermove", move, { signal });
			bar.addEventListener("pointerup", end, { signal });
			bar.addEventListener("pointercancel", end, { signal });
			bar.addEventListener("lostpointercapture", end, { signal });
			// Wheel events follow the hit-tested element even during pointer capture.
			window.addEventListener("wheel", cancel, { signal, capture: true, passive: true });
			window.addEventListener("keydown", (e) => {
				if (e.key !== "Escape") return;
				e.preventDefault();
				e.stopPropagation();
				stop();
			}, { signal, capture: true });
			window.addEventListener("blur", cancel, { signal });
			document.addEventListener("visibilitychange", cancel, { signal });
		}
		bar.addEventListener("pointerdown", start, true);
		return {
			stop: () => stop?.(),
			dispose() {
				bar.removeEventListener("pointerdown", start, true);
				stop?.();
			},
		};
	}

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
			stopTabAnimation();
			if (typeof SESSION_STORE === "object" && SESSION_STORE) SESSION_STORE.tabsScrollLeft = clampTarget;
			if (typeof onUpdate === "function") onUpdate();
			return;
		}

		if (currentTabAnim && currentTabTarget !== null && Math.abs(currentTabTarget - clampTarget) < 0.5) {
			return;
		}

		stopTabAnimation();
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
