	const CPM_TOOLTIP_MARGIN = 12;
	const CPM_TOOLTIP_MARGIN_Y = 8;
	const CPM_TOOLTIP_GAP = 8;

	function getTooltipViewport(viewport) {
		return {
			width: viewport && viewport.width > 0 ? viewport.width : (typeof window !== "undefined" ? window.innerWidth : 1280),
			height: viewport && viewport.height > 0 ? viewport.height : (typeof window !== "undefined" ? window.innerHeight : 800),
		};
	}

	/**
	 * Compute viewport-safe coordinates and flip direction for a floating tooltip.
	 * Keeps the tooltip horizontally centered over its trigger (clamped to margin)
	 * and sets transform-origin to track the trigger's center across clamps/flips.
	 */
	function placeTooltip(anchorRect, tipWidth, tipHeight, viewport) {
		const { width: vw, height: vh } = getTooltipViewport(viewport);
		const anchorW = anchorRect.width != null ? anchorRect.width : (anchorRect.right - anchorRect.left);
		const anchorBottom = anchorRect.bottom != null ? anchorRect.bottom : anchorRect.top + (anchorRect.height || 0);
		const triggerCenterX = anchorRect.left + anchorW / 2;
		const maxLeft = Math.max(CPM_TOOLTIP_MARGIN, vw - tipWidth - CPM_TOOLTIP_MARGIN);
		const left = Math.round(Math.max(CPM_TOOLTIP_MARGIN, Math.min(maxLeft, triggerCenterX - tipWidth / 2)));
		const originPx = tipWidth > 0 ? Math.max(8, Math.min(tipWidth - 8, triggerCenterX - left)) : 0;
		const originX = tipWidth > 0 ? (Math.round((originPx / tipWidth) * 1000) / 10) + "%" : "50%";

		const aboveTop = anchorRect.top - tipHeight - CPM_TOOLTIP_GAP;
		const belowTop = anchorBottom + CPM_TOOLTIP_GAP;
		const spaceAbove = anchorRect.top - CPM_TOOLTIP_MARGIN_Y;
		const spaceBelow = vh - CPM_TOOLTIP_MARGIN_Y - anchorBottom;

		if (aboveTop >= CPM_TOOLTIP_MARGIN_Y) {
			return {
				left,
				top: Math.round(aboveTop),
				placement: "top",
				originX,
				originY: "100%",
			};
		}
		if (spaceBelow > spaceAbove) {
			const maxTop = Math.max(CPM_TOOLTIP_MARGIN_Y, vh - tipHeight - CPM_TOOLTIP_MARGIN_Y);
			return {
				left,
				top: Math.round(Math.min(maxTop, Math.max(CPM_TOOLTIP_MARGIN_Y, belowTop))),
				placement: "bottom",
				originX,
				originY: "0%",
			};
		}
		return {
			left,
			top: Math.round(CPM_TOOLTIP_MARGIN_Y),
			placement: "top",
			originX,
			originY: "100%",
		};
	}

	/**
	 * Verify CSS Anchor Positioning actually aligned the popover to its trigger.
	 * Catches ancestor containment / anchor-scope isolation where CSS anchor fails silently.
	 */
	function isAnchoredTipAligned(anchorRect, tipRect, viewport) {
		if (!anchorRect || !tipRect || !(tipRect.width > 0) || !(tipRect.height > 0)) return false;
		const expected = placeTooltip(anchorRect, tipRect.width, tipRect.height, viewport);
		const anchorBottom = anchorRect.bottom != null ? anchorRect.bottom : anchorRect.top + (anchorRect.height || 0);
		const tipBottom = tipRect.bottom != null ? tipRect.bottom : tipRect.top + tipRect.height;
		const aboveGap = anchorRect.top - tipBottom;
		const belowGap = tipRect.top - anchorBottom;
		const horizOk = Math.abs(tipRect.left - expected.left) <= 4;
		const vertOk = Math.abs(aboveGap - CPM_TOOLTIP_GAP) <= 4 || Math.abs(belowGap - CPM_TOOLTIP_GAP) <= 4;
		return horizOk && vertOk;
	}

	let _cachedTipReactDOM;
	function getTooltipReactDOM() {
		if (_cachedTipReactDOM !== undefined) return _cachedTipReactDOM;
		try {
			const mod = typeof require === "function" ? require("react-dom") : null;
			_cachedTipReactDOM = mod && typeof mod.createPortal === "function" ? mod : null;
		} catch {
			_cachedTipReactDOM = null;
		}
		return _cachedTipReactDOM;
	}

	function restoreAnchorTarget(entry) {
		if (!entry || !entry.target) return;
		const target = entry.target;
		if (target.style && typeof target.style.setProperty === "function") {
			if (entry.prevAnchorName) {
				target.style.setProperty("anchor-name", entry.prevAnchorName, entry.prevAnchorPriority || "");
			} else if (typeof target.style.removeProperty === "function") {
				target.style.removeProperty("anchor-name");
			}
		}
	}

	function restoreDescribedBy(entry) {
		if (!entry || !entry.addedDescribedBy || !entry.target || typeof entry.target.getAttribute !== "function") return;
		const target = entry.target;
		const tokens = (target.getAttribute("aria-describedby") || "").split(/\s+/).filter((t) => t && t !== "cpm-tooltip");
		if (tokens.length === 0) {
			if (typeof target.removeAttribute === "function") target.removeAttribute("aria-describedby");
		} else if (typeof target.setAttribute === "function") {
			target.setAttribute("aria-describedby", tokens.join(" "));
		}
	}

	function applyFallbackPlacement(el, target) {
		if (!el || !target || typeof target.getBoundingClientRect !== "function" || typeof el.getBoundingClientRect !== "function") return;
		const anchorRect = target.getBoundingClientRect();
		const tipRect = el.getBoundingClientRect();
		if (!(tipRect.width > 0) || !(tipRect.height > 0)) return;
		const pos = placeTooltip(anchorRect, tipRect.width, tipRect.height, getTooltipViewport());
		if (typeof el.setAttribute === "function") {
			el.setAttribute("data-anchored", "false");
			el.setAttribute("data-placement", pos.placement);
		}
		if (el.style) {
			el.style.left = pos.left + "px";
			el.style.top = pos.top + "px";
			if (typeof el.style.setProperty === "function") {
				el.style.setProperty("--cpm-tip-origin-x", pos.originX);
			}
		}
	}

	function CustomTooltip({ tooltip, isDark }) {
		const popRef = useRef(null);
		const anchorSessionRef = useRef(null);
		const closingAnchorRef = useRef(null);
		const exitGenRef = useRef(0);
		const exitTimerRef = useRef(null);
		const lastTextRef = useRef("");

		const target = tooltip && tooltip.target ? tooltip.target : null;
		const text = tooltip && tooltip.text ? tooltip.text : "";
		const isOpen = Boolean(target && text);
		// Retain last label text across close so the 0.16s exit fade never collapses to an empty box.
		if (isOpen) lastTextRef.current = text;
		const displayText = isOpen ? text : lastTextRef.current;

		// Ensure popover="hint" attribute is wired once on mount.
		useSafeLayoutEffect(() => {
			const el = popRef.current;
			if (!el || typeof el.setAttribute !== "function") return;
			try {
				el.setAttribute("popover", "hint");
			} catch {
				// Ignore in non-DOM test renderers or browsers rejecting hint.
			}
		}, []);

		useSafeLayoutEffect(() => {
			const el = popRef.current;
			const hasTargetDom = Boolean(target && typeof target.getAttribute === "function");

			if (!isOpen || !hasTargetDom) {
				const prev = anchorSessionRef.current;
				anchorSessionRef.current = null;
				if (prev) restoreDescribedBy(prev);
				const exitGen = ++exitGenRef.current;
				if (exitTimerRef.current) {
					clearTimeout(exitTimerRef.current);
					exitTimerRef.current = null;
				}
				if (el && typeof HTMLElement !== "undefined" && typeof el.hidePopover === "function") {
					try {
						if (typeof el.matches === "function" && el.matches(":popover-open")) el.hidePopover();
					} catch {
						// Ignore hide errors if already closed or detached.
					}
				}
				if (prev) {
					if (closingAnchorRef.current && closingAnchorRef.current !== prev) {
						restoreAnchorTarget(closingAnchorRef.current);
					}
					closingAnchorRef.current = prev;
					const finishClose = () => {
						if (exitGenRef.current !== exitGen) return;
						if (closingAnchorRef.current === prev) closingAnchorRef.current = null;
						restoreAnchorTarget(prev);
					};
					const anims = el && typeof el.getAnimations === "function" ? el.getAnimations({ subtree: true }) : [];
					if (anims.length > 0 && typeof Promise !== "undefined") {
						Promise.allSettled(anims.map((a) => a.finished)).then(finishClose);
						exitTimerRef.current = setTimeout(finishClose, 150);
					} else {
						finishClose();
					}
				}
				return;
			}

			exitGenRef.current += 1;
			if (exitTimerRef.current) {
				clearTimeout(exitTimerRef.current);
				exitTimerRef.current = null;
			}

			const existing = anchorSessionRef.current;
			if (existing && existing.target !== target) {
				restoreDescribedBy(existing);
				restoreAnchorTarget(existing);
				anchorSessionRef.current = null;
			}

			const attachTarget = (sessionEntry) => {
				const tokens = (target.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
				const addedDescribedBy = !tokens.includes("cpm-tooltip");
				if (addedDescribedBy) {
					tokens.push("cpm-tooltip");
					target.setAttribute("aria-describedby", tokens.join(" "));
				}
				if (target.style && typeof target.style.setProperty === "function") {
					target.style.setProperty("anchor-name", "--cpm-tip-anchor");
				}
				sessionEntry.addedDescribedBy = sessionEntry.addedDescribedBy || addedDescribedBy;
				anchorSessionRef.current = sessionEntry;
			};

			const pendingClose = closingAnchorRef.current;
			if (pendingClose) {
				if (pendingClose.target === target && !anchorSessionRef.current) {
					// Reclaim original saved anchor state before restoring if re-hovered mid-exit.
					closingAnchorRef.current = null;
					attachTarget(pendingClose);
				} else {
					closingAnchorRef.current = null;
					restoreAnchorTarget(pendingClose);
				}
			}

			if (!anchorSessionRef.current) {
				const prevAnchorName = target.style && typeof target.style.getPropertyValue === "function"
					? target.style.getPropertyValue("anchor-name")
					: "";
				const prevAnchorPriority = target.style && typeof target.style.getPropertyPriority === "function"
					? target.style.getPropertyPriority("anchor-name")
					: "";
				attachTarget({ target, prevAnchorName, prevAnchorPriority, addedDescribedBy: false });
			}

			if (!el) return;

			const supportsAnchorPos = typeof window !== "undefined" && Boolean(
				window.CSS &&
				typeof window.CSS.supports === "function" &&
				window.CSS.supports("position-area", "block-start") &&
				window.CSS.supports("anchor-name", "--cpm-tip-anchor")
			);

			if (supportsAnchorPos) {
				if (typeof el.removeAttribute === "function") {
					el.removeAttribute("data-anchored");
					el.removeAttribute("data-placement");
				}
				if (el.style) {
					el.style.left = "";
					el.style.top = "";
					if (typeof el.style.removeProperty === "function") {
						el.style.removeProperty("--cpm-tip-origin-x");
					}
				}
			} else if (typeof el.setAttribute === "function") {
				el.setAttribute("data-anchored", "false");
			}

			if (typeof el.showPopover === "function") {
				try {
					if (typeof el.matches !== "function" || !el.matches(":popover-open")) {
						el.showPopover();
					}
				} catch {
					// Ignore if browser rejects showPopover in current state.
				}
			}

			if (typeof target.getBoundingClientRect === "function" && typeof el.getBoundingClientRect === "function") {
				if (!supportsAnchorPos || !isAnchoredTipAligned(target.getBoundingClientRect(), el.getBoundingClientRect(), getTooltipViewport())) {
					applyFallbackPlacement(el, target);
				}
			}
		}, [isOpen, target, text]);

		// Keep fallback position synced on window resize or live size/text changes.
		useEffect(() => {
			const el = popRef.current;
			if (!isOpen || !el || !target) return;
			const syncIfFallback = () => {
				if (!el.getAttribute || el.getAttribute("data-anchored") !== "false") return;
				applyFallbackPlacement(el, target);
			};
			let ro = null;
			if (typeof window !== "undefined" && typeof window.ResizeObserver === "function") {
				ro = new window.ResizeObserver(syncIfFallback);
				ro.observe(el);
				if (typeof target.getBoundingClientRect === "function") ro.observe(target);
			}
			if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
				window.addEventListener("resize", syncIfFallback);
			}
			return () => {
				if (ro) ro.disconnect();
				if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
					window.removeEventListener("resize", syncIfFallback);
				}
			};
		}, [isOpen, target, text]);

		// Restore trigger attributes if CustomTooltip itself unmounts mid-display.
		useEffect(() => {
			return () => {
				if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
				const pendingClose = closingAnchorRef.current;
				closingAnchorRef.current = null;
				if (pendingClose) restoreAnchorTarget(pendingClose);
				const current = anchorSessionRef.current;
				anchorSessionRef.current = null;
				if (current) {
					restoreDescribedBy(current);
					restoreAnchorTarget(current);
				}
			};
		}, []);

		const node = h("div", {
			id: "cpm-tooltip",
			ref: popRef,
			role: "tooltip",
			className: "cpm-tooltip" + (isDark ? " cpm-dark" : ""),
			"data-open": isOpen ? "true" : "false",
			"aria-hidden": isOpen ? undefined : "true",
		}, h("div", { className: "cpm-tooltip-surface" }, displayText));

		const needsBodyPortal = typeof HTMLElement === "undefined" || typeof HTMLElement.prototype?.showPopover !== "function";
		const ReactDOM = needsBodyPortal ? getTooltipReactDOM() : null;
		if (needsBodyPortal && ReactDOM && typeof document !== "undefined" && document.body) {
			return ReactDOM.createPortal(node, document.body);
		}
		return node;
	}
