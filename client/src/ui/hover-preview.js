	// Geometry is shared by plugin previews and MCP tool descriptions.
	function hoverRectContains(rect, point, padding = 0) {
		return point.x >= rect.left - padding && point.x <= rect.right + padding && point.y >= rect.top - padding && point.y <= rect.bottom + padding;
	}
	function hoverInCorridor(origin, point, rect) {
		let a, b;
		if (origin.x < rect.left) { a = { x: rect.left, y: rect.top - 6 }; b = { x: rect.left, y: rect.bottom + 6 }; }
		else if (origin.x > rect.right) { a = { x: rect.right, y: rect.top - 6 }; b = { x: rect.right, y: rect.bottom + 6 }; }
		else if (origin.y < rect.top) { a = { x: rect.left - 6, y: rect.top }; b = { x: rect.right + 6, y: rect.top }; }
		else { a = { x: rect.left - 6, y: rect.bottom }; b = { x: rect.right + 6, y: rect.bottom }; }
		const cross = (p, q, r) => (p.x - r.x) * (q.y - r.y) - (q.x - r.x) * (p.y - r.y);
		const values = [cross(point, origin, a), cross(point, a, b), cross(point, b, origin)];
		return !(values.some((v) => v < -1) && values.some((v) => v > 1));
	}
	function placeHoverCard(rect, width, height, viewport, nextToolRect) {
		const gap = 10, margin = 12;
		width = Math.min(width, viewport.width - margin * 2);
		height = Math.min(height, viewport.height - margin * 2);
		const clamp = (value, max) => Math.max(margin, Math.min(value, max));
		const neighbor = nextToolRect && nextToolRect.left >= rect.right &&
			nextToolRect.top < rect.bottom && nextToolRect.bottom > rect.top ? nextToolRect : null;
		return {
			left: clamp(neighbor?.left ?? rect.right + gap, viewport.width - width - margin),
			top: clamp(neighbor?.top ?? rect.top, viewport.height - height - margin),
		};
	}
	// Plugin cards sit in a two-column grid, so their preview hangs off the side
	// of the card, level with it. Right of the card first, the left edge when
	// that overflows, and — when the panel is too narrow for either side — a
	// right-aligned flyout. It must never drop under the card: that hides the
	// next row and detaches the preview from the row the pointer is on.
	function placePluginPreview(rect, width, height, viewport) {
		const margin = 12, gap = 10;
		width = Math.min(width, viewport.width - margin * 2);
		height = Math.min(height, viewport.height - margin * 2);
		const top = Math.max(margin, Math.min(rect.top, viewport.height - height - margin));
		if (rect.right + gap + width + margin <= viewport.width) return { left: rect.right + gap, top };
		const sideLeft = rect.left - gap - width;
		if (sideLeft >= margin) return { left: sideLeft, top };
		return { left: Math.max(margin, viewport.width - width - margin), top };
	}
	// One session owns both pending requests and the currently readable preview.
	function createHoverSession({ onChange, initialDelay = 200, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
		let current = null, pending = null, popup = null, phase = 'idle', point = null, origin = null;
			const triggers = new WeakMap();
		let openTimer, travelTimer, readTimer, dwellPoint, warmUntil = 0, scrollUntil = 0, pointerDownAt = -Infinity;
		const inside = (element, p) => !!element?.isConnected && !!p && hoverRectContains(element.getBoundingClientRect(), p);
		const cancelPending = () => { clearTimer(openTimer); openTimer = null; pending = null; };
		const cancelReading = () => { clearTimer(readTimer); readTimer = null; dwellPoint = null; };
		const setPhase = (value) => {
			phase = value;
			if (popup) {
				popup.style.pointerEvents = value === 'reading' ? 'auto' : 'none';
				popup.dataset.reading = String(value === 'reading');
				popup.dataset.pointerInside = String(value === 'preview' || value === 'reading');
			}
		};
		const dismiss = (notify = true) => {
			const hadCurrent = !!current;
			if (hadCurrent) warmUntil = now() + 500;
			cancelPending(); cancelReading(); clearTimer(travelTimer); setPhase('idle'); current = null; popup = null;
			if (notify && hadCurrent) onChange(null);
		};
		const openPending = () => {
			clearTimer(openTimer); openTimer = null;
			if (!pending) return;
			if (!pending.anchor?.isConnected || (!pending.keyboard && !inside(pending.anchor, point))) { cancelPending(); return; }
			if (now() < scrollUntil) { openTimer = setTimer(openPending, scrollUntil - now()); return; }
			// Passing over a control underneath a preview is part of entering that preview.
			// Keep the request pending until the pointer moves elsewhere or enters reading mode.
			if (!pending.keyboard && inside(popup, point)) return;
			const next = pending; cancelPending(); cancelReading(); clearTimer(travelTimer);
			setPhase('trigger'); popup = null; current = next; origin = point; warmUntil = now() + 500;
			onChange({ ...next.payload, anchor: next.anchor, rect: next.anchor.getBoundingClientRect() });
		};
		const enter = (payload, anchor, pointer, keyboard = false) => {
			if (keyboard && now() - pointerDownAt < 50) return;
			if (!anchor?.isConnected) return;
				triggers.set(anchor, payload);
				if (!keyboard && phase === 'reading' && (pointer?.buttons & 1)) return;
			if (pointer) point = pointer;
			if (current?.anchor === anchor) { cancelPending(); return; }
				if (pending?.anchor === anchor && pending.keyboard === keyboard) return;
			cancelPending(); pending = { payload, anchor, keyboard };
			let delay = current || now() < warmUntil ? 0 : initialDelay;
				// The corridor only protects travel INTO a preview. After reading it,
				// entering an exposed trigger is an immediate handoff to that trigger.
				if (current && popup && phase !== 'reading' && !keyboard && point && !inside(popup, point)) {
				const r = current.anchor.getBoundingClientRect(), next = anchor.getBoundingClientRect();
				const sameRow = next.top < r.bottom && next.bottom > r.top;
				if (sameRow && origin && hoverInCorridor(origin, point, popup.getBoundingClientRect())) delay = 60;
			}
			if (delay) openTimer = setTimer(openPending, delay); else openPending();
		};
		const leave = (anchor) => { if (!anchor || pending?.anchor === anchor) cancelPending(); };
		const move = (event) => {
			if (event.pointerType === 'touch') return;
			point = { x: event.clientX, y: event.clientY };
				// Changing popup hit-testing can leave a trigger already hovered without
				// another mouseenter. Reconcile the real event target on pointer movement.
				if (event.type === 'pointermove' && !popup?.contains(event.target)) {
					for (let target = event.target; target; target = target.parentElement) {
						if (triggers.has(target)) {
							enter(triggers.get(target), target, { ...point, buttons: event.buttons });
							break;
						}
					}
				}
			if (pending && !pending.keyboard && !inside(pending.anchor, point)) cancelPending();
			if (pending && !openTimer && !inside(popup, point)) openPending();
			if (!current) return;
			if (!current.anchor.isConnected) { dismiss(); return; }
			if (phase === 'reading' && (event.buttons === 1 || event.type === 'pointerup')) return;
			if (inside(current.anchor, point) && (phase !== 'reading' || !inside(popup, point))) {
				origin = point; cancelReading(); clearTimer(travelTimer); setPhase('trigger'); return;
			}
			if (inside(popup, point)) {
				clearTimer(travelTimer);
				if (phase !== 'reading' && (!dwellPoint || Math.hypot(point.x - dwellPoint.x, point.y - dwellPoint.y) > 8)) {
					cancelReading(); dwellPoint = point; setPhase('preview');
					readTimer = setTimer(() => { if (inside(popup, point)) { cancelPending(); setPhase('reading'); } }, 140);
				}
				return;
			}
			cancelReading();
			if (phase !== 'reading' && popup && origin && hoverInCorridor(origin, point, popup.getBoundingClientRect())) {
				setPhase('travel'); clearTimer(travelTimer); travelTimer = setTimer(() => dismiss(), 900);
			} else dismiss();
		};
		const suspend = () => { scrollUntil = now() + 220; dismiss(); };
		const attach = (element, anchor) => {
			if (current?.anchor !== anchor) return () => {};
			popup = element; setPhase('trigger');
			return () => { if (popup === element) popup = null; };
		};
		const bind = (doc, win) => {
			const outside = (event) => !popup?.contains(event.target);
			const scroll = (event) => { if (outside(event)) suspend(); };
			const down = (event) => { pointerDownAt = now(); if (outside(event)) dismiss(); };
			const focus = (event) => {
				if (popup?.contains(event.target)) { cancelPending(); cancelReading(); clearTimer(travelTimer); setPhase('reading'); }
				else if (!current?.anchor.contains(event.target) && !pending?.anchor.contains(event.target)) dismiss();
			};
			const key = (event) => { if (event.key === 'Escape') dismiss(); };
			const out = (event) => { if (!event.relatedTarget) dismiss(); };
			const close = () => dismiss();
			const listeners = [['pointermove', move], ['pointerup', move], ['pointerdown', down], ['pointerout', out], ['focusin', focus], ['keydown', key], ['wheel', scroll], ['scroll', scroll]];
			listeners.forEach(([type, listener]) => doc.addEventListener(type, listener, { capture: true, passive: type === 'wheel' }));
			win.addEventListener('resize', close); win.addEventListener('blur', close);
			return () => { listeners.forEach(([type, listener]) => doc.removeEventListener(type, listener, true)); win.removeEventListener('resize', close); win.removeEventListener('blur', close); dismiss(false); };
		};
		return { enter, leave, move, dismiss, suspend, attach, bind, cancelPending };
	}
	function useHoverPreview(initialDelay = 200) {
		const [preview, setPreview] = useState(null);
		const ref = useRef(null);
		if (!ref.current) ref.current = createHoverSession({ onChange: setPreview, initialDelay });
		const session = ref.current;
		const close = useCallback(() => session.dismiss(), [session]);
		useEffect(() => session.bind(document, window), [session]);
		return [preview, close, session];
	}
	function SmartHoverPopover({ anchor, rect, width, className, session, placement = 'tool', children }) {
		const popRef = useRef(null);
		const [position, setPosition] = useState(null);
		useSafeLayoutEffect(() => {
			const popup = popRef.current;
			if (!popup) return;
			const measure = () => {
				const connected = anchor?.isConnected;
				const trigger = connected ? anchor.getBoundingClientRect() : rect;
				const measured = popup.getBoundingClientRect(), viewport = { width: window.innerWidth, height: window.innerHeight };
				if (placement === 'plugin') {
					setPosition(placePluginPreview(trigger, measured.width, measured.height, viewport));
				} else {
					const nextToolRect = connected ? anchor.nextElementSibling?.getBoundingClientRect() : null;
					setPosition(placeHoverCard(trigger, measured.width, measured.height, viewport, nextToolRect));
				}
			};
			measure();
			const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
			observer?.observe(popup);
			const detach = session.attach(popup, anchor);
			return () => { observer?.disconnect(); detach(); };
		}, [anchor, rect, placement, session]);
		return h('div', { ref: popRef, className: className + ' cpm-smart-hover', role: 'region', 'aria-label': '详情预览', tabIndex: 0, style: { width, maxHeight: 'calc(100vh - 24px)', left: position?.left || 12, top: position?.top || 12, visibility: position ? 'visible' : 'hidden', pointerEvents: 'none' }, onWheel: (e) => e.stopPropagation(), onScroll: (e) => e.stopPropagation(), onClick: (e) => e.stopPropagation() }, children);
	}

	// ────────────────────────────── Floating Plugin Preview Popover ──────────────────────────────
	function PluginPreviewPopover({ preview, iconPlugin, artwork, displayedIcons, catalog, isDark, session }) {
		if (!preview || !preview.plugin || !preview.rect) return null;
		const p = preview.plugin;

		const author = p.author ? (typeof p.author === "string" ? p.author : p.author.name) : null;
		const desc = p.description || "暂无详细功能描述";

		return h(SmartHoverPopover, {
			key: p.id || p.name,
			anchor: preview.anchor, rect: preview.rect, width: 380, session, placement: 'plugin',
			className: "cpm-preview-popover",
		},
			h("div", { className: "cpm-preview-header" },
				h(PluginIcon, { plugin: iconPlugin || p, artwork, displayedIcons, catalog, isDark, preferPreview: true }),
				h("div", { className: "cpm-preview-header-info" },
					h("div", { className: "cpm-preview-title" }, p.displayName || p.name),
					h("div", { className: "cpm-preview-sub" },
						author && h("span", null, `by ${author}`),
						p.version && h("span", { className: "cpm-preview-tag" }, `v${p.version}`),
						p.category && h("span", { className: "cpm-preview-tag" }, p.category),
					),
				),
			),
			h("div", { className: "cpm-preview-desc" }, h(SmartMarkdown, { text: desc })),
		);
	}
