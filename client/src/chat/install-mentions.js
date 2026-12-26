	const AT_PLUGINS_ACTIVE_DISPOSE_KEY = "__UPH_AT_PLUGINS_DISPOSE__";

	function cleanupStaleAtPluginDom(preserveOwnedSlots) {
		if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
		const oldHosts = document.querySelectorAll("[data-uph-at-plugins-overlay]");
		for (let i = 0; i < oldHosts.length; i++) oldHosts[i]?.remove?.();
		const oldSlots = document.querySelectorAll("[data-uph-chip-icon]");
		for (let i = 0; i < oldSlots.length; i++) {
			if (!preserveOwnedSlots || !preserveOwnedSlots.has(oldSlots[i])) oldSlots[i]?.remove?.();
		}
		if (!preserveOwnedSlots) {
			const oldStyles = document.querySelectorAll("style[data-uph-at-plugins]");
			for (let i = 0; i < oldStyles.length; i++) oldStyles[i]?.remove?.();
			const oldChips = document.querySelectorAll('[data-composer-chip="plugins"]');
			for (let i = 0; i < oldChips.length; i++) {
				const chip = oldChips[i];
				if (chip.dataset) {
					delete chip.dataset.uphPluginResolved;
					delete chip.dataset.uphPluginName;
					delete chip.dataset.uphPluginLabel;
				} else {
					chip.removeAttribute?.("data-uph-plugin-resolved");
					chip.removeAttribute?.("data-uph-plugin-name");
					chip.removeAttribute?.("data-uph-plugin-label");
				}
			}
			const oldDescribed = document.querySelectorAll('[aria-describedby="uph-at-plugin-hover-popover"]');
			for (let i = 0; i < oldDescribed.length; i++) oldDescribed[i]?.removeAttribute?.("aria-describedby");
		}
	}

	function installAtPlugins(ctx) {
		if (typeof globalThis !== "undefined" && typeof globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY] === "function") {
			try { globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY](); } catch {}
		}
		cleanupStaleAtPluginDom();
		let disposed = false;
		const disposers = [];
		const disposeAll = () => {
			if (disposed) return;
			disposed = true;
			if (typeof globalThis !== "undefined" && globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY] === disposeAll) {
				delete globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY];
			}
			for (let i = disposers.length - 1; i >= 0; i--) {
				try { disposers[i]?.(); } catch {}
			}
		};
		const collectDisposer = (handle) => {
			if (typeof handle === "function") disposers.push(handle);
			else if (typeof handle?.dispose === "function") disposers.push(() => handle.dispose());
		};
		if (typeof globalThis !== "undefined") globalThis[AT_PLUGINS_ACTIVE_DISPOSE_KEY] = disposeAll;
		try {
		const store = createAtPluginsStore(ctx);
		disposers.push(() => store.dispose());
		// DSH delivers bundle changes over the remote event bus. Keep the
		// optional subscription scoped so it follows service reloads.
		collectDisposer(ctx.inject?.(["remote", remoteServiceKey(ctx, "pluginManager")], (scope) => {
			if (typeof scope?.remote?.$on !== "function") return;
			scope.effect?.(() => scope.remote.$on("plugin-manager/changed", store.invalidate),
				"universal-plugin-hub: @ plugins remote changes");
		}));
		if (typeof document !== "undefined" && document.head) {
			const style = document.createElement("style");
			style.dataset.plugin = "universal-plugin-hub";
			style.dataset.uphAtPlugins = "";
			style.textContent = AT_PLUGINS_CSS;
			document.head.append(style);
			disposers.push(() => style.remove());
		}

		const ReactDOM = (() => { try { return require("react-dom") || null; } catch { return null; } })();
		const ReactDOMClient = (() => { try { return require("react-dom/client") || null; } catch { return null; } })();

		function PluginMentionChip({ node, raw }) {
			const [revision, setRevision] = useState(0);
			useEffect(() => {
				const bump = () => setRevision((r) => r + 1);
				const offStore = store.subscribe(bump);
				const offTheme = store.subscribeTheme(bump);
				store.warm();
				return () => {
					offStore();
					offTheme();
				};
			}, []);
			void revision;
			const live = store.getByLowerName().get(String(node?.data?.name || "").toLowerCase()) || null;
			const label = live?.displayName || node?.data?.label || node?.data?.name || "";
			return h("span", {
				className: "cpm-at-plugin-chip" + (live ? "" : " is-unresolved"),
				"data-uph-plugin-chip": "true",
				"data-uph-plugin-name": live?.name || node?.data?.name || "",
				"data-uph-plugin-label": label,
				[AT_PLUGIN_CLIPBOARD]: raw,
			},
				live
					? h("span", { className: "cpm-at-plugin-chip-icon-wrap", "aria-hidden": "true" },
						h(PluginIcon, { plugin: live, isDark: store.isDark(), eager: true, preferPreview: true })
					)
					: h("span", { className: "cpm-at-plugin-chip-marker", "aria-hidden": "true" }, "@"),
				h("span", { className: "cpm-at-plugin-chip-label" }, label)
			);
		}

		function EasyRewritePluginText({ entry }) {
			const { bubble, original, text, first, mount } = entry;
			useSafeLayoutEffect(() => {
				// Stage the portal off-DOM, then swap only the same plain text once
				// the chips have rendered. EasyRewrite still owns the bubble and its events.
				if (!bubble.isConnected || bubble.firstChild !== original || original.nextSibling || original.data !== text) return;
				original.replaceWith(mount);
				return () => restoreEasyRewriteBubble(entry);
			}, [entry]);
			const children = [];
			let cursor = 0;
			for (let node = first; node; node = matchAtPluginMention(text, cursor, null, true)) {
				children.push(text.slice(cursor, node.start), h(PluginMentionChip, {
					key: node.start, node, raw: text.slice(node.start, node.end),
				}));
				cursor = node.end;
			}
			children.push(text.slice(cursor));
			return children;
		}

		function PluginChipHoverPopover({ hovered, isDark, session }) {
			const popRef = useRef(null);
			const [position, setPosition] = useState(null);
			const lastContentRef = useRef({ description: "", resolved: true });
			if (hovered) {
				lastContentRef.current = {
					description: hovered.description || "",
					resolved: hovered.resolved !== false,
				};
			}

			useSafeLayoutEffect(() => {
				const popup = popRef.current;
				if (!popup) return;
				if (!popup.hasAttribute("popover")) {
					try { popup.setAttribute("popover", "hint"); } catch {}
				}
				if (!hovered?.anchor?.isConnected) {
					popup.removeAttribute("data-open");
					if (typeof popup.hidePopover === "function") {
						try { if (popup.matches?.(":popover-open")) popup.hidePopover(); } catch {}
					}
					setPosition(null);
					return;
				}

				const anchor = hovered.anchor;
				const prevDescribedBy = anchor.getAttribute("aria-describedby");
				const ownsDescribedBy = prevDescribedBy === null;
				if (ownsDescribedBy) anchor.setAttribute("aria-describedby", "uph-at-plugin-hover-popover");

				setPosition(null);
				popup.setAttribute("data-open", "true");
				if (typeof popup.showPopover === "function") {
					try { if (!popup.matches?.(":popover-open")) popup.showPopover(); } catch {}
				}

				const measure = () => {
					if (!anchor.isConnected) return;
					const trigger = anchor.getBoundingClientRect();
					if (!trigger || (trigger.width <= 0 && trigger.height <= 0)) return;
					const measured = popup.getBoundingClientRect();
					const vw = typeof window !== "undefined" ? (window.innerWidth || 0) : 0;
					const vh = typeof window !== "undefined" ? (window.innerHeight || 0) : 0;
					setPosition(placePluginChipPopover(trigger, measured.width || 192, measured.height || 36, { width: vw, height: vh }));
				};
				measure();
				const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
				observer?.observe(popup);
				const detach = session.attach(popup, anchor);
				return () => {
					observer?.disconnect();
					detach();
					if (ownsDescribedBy && anchor.getAttribute("aria-describedby") === "uph-at-plugin-hover-popover") {
						anchor.removeAttribute("aria-describedby");
					}
				};
			}, [hovered, session]);

			const viewContent = hovered || lastContentRef.current;
			return h("div", {
				id: "uph-at-plugin-hover-popover",
				ref: popRef,
				role: "tooltip",
				className: "cpm-at-plugin-popover" + (isDark ? " cpm-dark" : ""),
				"data-placement": position?.placement || "top",
				"data-unresolved": viewContent.resolved === false ? "true" : undefined,
				style: {
					left: `${position?.left ?? 12}px`,
					top: `${position?.top ?? 12}px`,
					visibility: hovered && position ? "visible" : "hidden",
					pointerEvents: !hovered ? "none" : undefined,
					transformOrigin: position ? `${position.originX}px ${position.originY}` : "50% 100%",
				},
				onWheel: (e) => e.stopPropagation(),
				onScroll: (e) => e.stopPropagation(),
			},
				h("p", { className: "cpm-at-plugin-popover-desc" }, viewContent.description)
			);
		}

		// Syncs DSH Lexical composer chips (`[data-composer-chip="plugins"]`): strips browser `title`,
		// replaces the default `@` marker with the crisp plugin icon without stretching line-height,
		// and shares one top-layer frosted glass description popover across composer + message chips.
		if (typeof document !== "undefined") {
			const chipIds = new WeakMap();
			const ownedSlots = new WeakSet();
			const selfRemovedSlots = new WeakSet();
			let nextChipId = 1;
			let knownComposerEl = null;
			let syncQueued = false;
			let blockDisposed = false;
			let activeOverlayState = { chips: [], rewriteBubbles: [], hovered: null, isDark: store.isDark() };
			let setOverlayState = null;
			let hoverSession = null;

			const getChipId = (el) => {
				let id = chipIds.get(el);
				if (!id) {
					id = `chip-${nextChipId++}`;
					chipIds.set(el, id);
				}
				return id;
			};

			const stripNativeTitle = (el) => {
				if (el.hasAttribute?.("title")) el.removeAttribute("title");
				if (typeof el.querySelectorAll === "function") {
					const titled = el.querySelectorAll("[title]");
					for (let i = 0; i < titled.length; i++) titled[i].removeAttribute("title");
				}
			};

			const readComposerChipLabel = (el) => {
				const children = Array.from(el.children || []);
				const reactSpan = children.find((c) => !c.hasAttribute?.("data-uph-chip-icon"));
				if (!reactSpan) return String(el.textContent || "").replace(/^@/, "").trim();
				const reactChildren = Array.from(reactSpan.children || []);
				if (reactChildren.length >= 2) {
					return String(reactChildren[reactChildren.length - 1]?.textContent || "").trim();
				}
				return String(reactSpan.textContent || "").replace(/^@/, "").trim();
			};

			const syncComposerChips = () => {
				syncQueued = false;
				if (blockDisposed) return;
				const nodes = typeof document.querySelectorAll === "function"
					? Array.from(document.querySelectorAll('[data-composer-chip="plugins"]'))
					: [];
				if (nodes.length > 0 && !store.isHydrated()) store.warm();

				const nextChips = [];
				for (const el of nodes) {
					stripNativeTitle(el);
					const label = readComposerChipLabel(el);
					const reference = readComposerPluginReference(el, store.getByLowerName());
					const prevName = el.dataset?.uphPluginName || el.getAttribute?.("data-uph-plugin-name") || "";
					const prevLabel = el.dataset?.uphPluginLabel || el.getAttribute?.("data-uph-plugin-label") || "";
					const reusedForDifferentLabel = Boolean(prevLabel && label && prevLabel.toLowerCase() !== label.toLowerCase());
					let live = (prevName && !reusedForDifferentLabel)
						? (store.getByLowerName().get(prevName.toLowerCase()) || null)
						: null;
					if (reference) {
						live = store.getByLowerName().get(reference.data.name.toLowerCase()) || null;
					} else if (!live) {
						live = store.resolveChipPlugin({ label, consumePick: true });
					}

					const existingSlots = Array.from(el.children || []).filter((c) => c.hasAttribute?.("data-uph-chip-icon"));
					let ownedSlot = existingSlots.find((c) => ownedSlots.has(c)) || null;
					for (let i = 0; i < existingSlots.length; i++) {
						if (existingSlots[i] !== ownedSlot) {
							selfRemovedSlots.add(existingSlots[i]);
							existingSlots[i].remove?.();
						}
					}
					if (live) {
						if (el.dataset) {
							el.dataset.uphPluginResolved = "true";
							el.dataset.uphPluginName = live.name;
							el.dataset.uphPluginLabel = label || live.displayName || live.name;
						} else {
							el.setAttribute("data-uph-plugin-resolved", "true");
							el.setAttribute("data-uph-plugin-name", live.name);
							el.setAttribute("data-uph-plugin-label", label || live.displayName || live.name);
						}
						let iconSlot = ownedSlot;
						if (!iconSlot && typeof document.createElement === "function") {
							iconSlot = document.createElement("span");
							iconSlot.className = "cpm-at-plugin-chip-icon-wrap";
							iconSlot.setAttribute("data-uph-chip-icon", "");
							iconSlot.setAttribute("aria-hidden", "true");
							ownedSlots.add(iconSlot);
							el.prepend(iconSlot);
						} else if (iconSlot && el.children?.[0] !== iconSlot && typeof el.prepend === "function") {
							el.prepend(iconSlot);
						}
						if (iconSlot) {
							nextChips.push({ key: getChipId(el), chipEl: el, iconSlot, plugin: live });
						}
					} else {
						if (el.dataset) {
							delete el.dataset.uphPluginResolved;
							el.dataset.uphPluginName = "";
							el.dataset.uphPluginLabel = label;
						} else {
							el.removeAttribute?.("data-uph-plugin-resolved");
							el.setAttribute?.("data-uph-plugin-name", "");
							el.setAttribute?.("data-uph-plugin-label", label);
						}
						if (ownedSlot) {
							selfRemovedSlots.add(ownedSlot);
							ownedSlot.remove();
						}
					}
				}

				const dark = (nextChips.length > 0 || activeOverlayState.chips.length > 0 || Boolean(activeOverlayState.hovered))
					? store.isDark()
					: activeOverlayState.isDark;
				const sameChips = activeOverlayState.isDark === dark &&
					activeOverlayState.chips.length === nextChips.length &&
					activeOverlayState.chips.every((prev, i) => (
						prev.chipEl === nextChips[i].chipEl &&
						prev.iconSlot === nextChips[i].iconSlot &&
						prev.plugin === nextChips[i].plugin
					));
				if (!sameChips) {
					activeOverlayState = { ...activeOverlayState, chips: nextChips, isDark: dark };
					setOverlayState?.(activeOverlayState);
				}
				if (activeOverlayState.hovered?.anchor && !activeOverlayState.hovered.anchor.isConnected) {
					hoverSession?.dismiss();
				}
			};

			const scheduleChipSync = () => {
				if (blockDisposed || syncQueued) return;
				syncQueued = true;
				if (typeof queueMicrotask === "function") queueMicrotask(syncComposerChips);
				else Promise.resolve().then(syncComposerChips);
			};

			const buildChipHoverPayload = (anchor) => {
				const name = anchor.dataset?.uphPluginName || anchor.getAttribute?.("data-uph-plugin-name") || "";
				const label = anchor.dataset?.uphPluginLabel || anchor.getAttribute?.("data-uph-plugin-label") || "";
				const live = store.resolveChipPlugin({ name, label });
				return live
					? { name: live.name, description: store.getDescription(live, true), resolved: true }
					: { name, description: store.getDescription(null, false), resolved: false };
			};

			hoverSession = createHoverSession({
				initialDelay: 160,
				onChange(next) {
					if (blockDisposed) return;
					activeOverlayState = { ...activeOverlayState, hovered: next, isDark: store.isDark() };
					setOverlayState?.(activeOverlayState);
				},
			});

			const findPluginChipAnchor = (target) => (
				target?.closest?.('[data-composer-chip="plugins"], .cpm-at-plugin-chip') || null
			);

			const onPointerOver = (event) => {
				if (blockDisposed || event.pointerType === "touch") return;
				const anchor = findPluginChipAnchor(event.target);
				if (!anchor) return;
				hoverSession.enter(
					buildChipHoverPayload(anchor),
					anchor,
					{ x: event.clientX, y: event.clientY, buttons: event.buttons },
					false
				);
			};

			const onFocusIn = (event) => {
				if (blockDisposed) return;
				const anchor = findPluginChipAnchor(event.target);
				if (!anchor) return;
				if (anchor === document.activeElement || anchor.contains?.(document.activeElement)) {
					hoverSession.enter(buildChipHoverPayload(anchor), anchor, null, true);
				}
			};

			const onComposerKeyDown = (event) => {
				if (blockDisposed || !activeOverlayState.hovered) return;
				if (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return;
				if (event.target?.closest?.("[data-composer-input]")) {
					hoverSession.dismiss();
				}
			};

			const updateDarkOverlayState = () => {
				if (blockDisposed) return;
				const dark = store.isDark();
				if (dark !== activeOverlayState.isDark) {
					activeOverlayState = { ...activeOverlayState, isDark: dark };
					setOverlayState?.(activeOverlayState);
				}
			};

			const isSelfOwnedIconMutation = (m) => {
				if (m.type !== "childList") return false;
				if (m.target?.getAttribute?.("data-composer-chip") !== "plugins") return false;
				const addedLen = m.addedNodes?.length || 0;
				const removedLen = m.removedNodes?.length || 0;
				if (addedLen === 0 && removedLen === 0) return false;
				for (let i = 0; i < addedLen; i++) {
					if (!ownedSlots.has(m.addedNodes[i])) return false;
				}
				for (let i = 0; i < removedLen; i++) {
					const rem = m.removedNodes[i];
					if (!selfRemovedSlots.has(rem) && !(addedLen > 0 && ownedSlots.has(rem))) return false;
				}
				return true;
			};

			let domObserver = null;
			if (typeof MutationObserver === "function" && document.body) {
				knownComposerEl = document.querySelector?.("[data-composer-input]") || null;
				domObserver = new MutationObserver((mutations) => {
					if (blockDisposed) return;
					let needSync = false;
					let hasRemovals = false;
					let composerConnected = Boolean(knownComposerEl?.isConnected);
					let lookedUpComposer = false;
					const ensureComposer = () => {
						if (composerConnected) return knownComposerEl;
						if (!lookedUpComposer) {
							lookedUpComposer = true;
							knownComposerEl = document.querySelector?.("[data-composer-input]") || null;
							composerConnected = Boolean(knownComposerEl?.isConnected);
							if (composerConnected) needSync = true;
						}
						return composerConnected ? knownComposerEl : null;
					};
					for (const m of mutations) {
						if (m.target?.closest?.("[data-uph-chip-icon]")) continue;
						if (isSelfOwnedIconMutation(m)) continue;
						if (m.type === "attributes") {
							const tgt = m.target;
							if (tgt?.hasAttribute?.("title") && tgt.closest?.('[data-composer-chip="plugins"]')) {
								tgt.removeAttribute("title");
							}
							continue;
						}
						if (m.type === "childList") {
							if (m.removedNodes.length > 0) hasRemovals = true;
							if (composerConnected && knownComposerEl.contains(m.target)) {
								needSync = true;
								continue;
							}
							let hasAddedElement = false;
							for (let i = 0; i < m.addedNodes.length; i++) {
								const added = m.addedNodes[i];
								if (added?.nodeType !== 1) continue;
								hasAddedElement = true;
								if (
									added.getAttribute?.("data-composer-chip") === "plugins" ||
									added.getAttribute?.("data-composer-input") !== null ||
									added.querySelector?.('[data-composer-chip="plugins"]')
								) {
									needSync = true;
									break;
								}
							}
							if (!composerConnected && hasAddedElement && !needSync) {
								ensureComposer();
							}
						}
					}
					if (hasRemovals) {
						if (activeOverlayState.hovered?.anchor && !activeOverlayState.hovered.anchor.isConnected) {
							hoverSession?.dismiss();
						}
						if (!needSync && activeOverlayState.chips.some((c) => !c.chipEl.isConnected)) {
							needSync = true;
						}
					}
					if (needSync) scheduleChipSync();
				});
				domObserver.observe(document.body, {
					childList: true,
					subtree: true,
					attributes: true,
					attributeFilter: ["title"],
				});
				disposers.push(() => domObserver.disconnect());
			}

			disposers.push(store.subscribeTheme(updateDarkOverlayState));

			if (typeof document.addEventListener === "function") {
				const onPaste = (event) => pasteAtPluginReferences(event, store.getByLowerName());
				document.addEventListener("copy", copyAtPluginReferences);
				document.addEventListener("paste", onPaste, true);
				document.addEventListener("pointerover", onPointerOver, true);
				document.addEventListener("focusin", onFocusIn, true);
				document.addEventListener("keydown", onComposerKeyDown, true);
				disposers.push(() => {
					document.removeEventListener("copy", copyAtPluginReferences);
					document.removeEventListener("paste", onPaste, true);
					document.removeEventListener("pointerover", onPointerOver, true);
					document.removeEventListener("focusin", onFocusIn, true);
					document.removeEventListener("keydown", onComposerKeyDown, true);
				});
			}

			if (typeof window !== "undefined" && typeof window.addEventListener === "function" && typeof document.addEventListener === "function") {
				const unbindHover = hoverSession.bind(document, window);
				disposers.push(unbindHover);
			} else {
				disposers.push(() => hoverSession.dismiss(false));
			}

			const offStoreSync = store.subscribe(() => {
				if (blockDisposed) return;
				syncComposerChips();
				const curHovered = activeOverlayState.hovered;
				if (curHovered?.anchor?.isConnected) {
					const refreshed = buildChipHoverPayload(curHovered.anchor);
					const dark = store.isDark();
					if (
						dark !== activeOverlayState.isDark ||
						refreshed.name !== curHovered.name ||
						refreshed.description !== curHovered.description ||
						refreshed.resolved !== curHovered.resolved
					) {
						activeOverlayState = {
							...activeOverlayState,
							isDark: dark,
							hovered: { ...curHovered, ...refreshed },
						};
						setOverlayState?.(activeOverlayState);
					}
				}
			});
			disposers.push(offStoreSync);

			if (ReactDOM?.createPortal && ReactDOMClient?.createRoot && document.body && typeof document.createElement === "function") {
				const overlayHost = document.createElement("div");
				overlayHost.setAttribute("data-uph-at-plugins-overlay", "");
				overlayHost.style.display = "contents";
				document.body.append(overlayHost);

				function AtPluginsOverlay() {
					const [overlayState, setLocalState] = useState(activeOverlayState);
					useEffect(() => {
						setOverlayState = setLocalState;
						setLocalState(activeOverlayState);
						return () => { if (setOverlayState === setLocalState) setOverlayState = null; };
					}, []);
					const rewritePortals = useMemo(() => overlayState.rewriteBubbles.map((entry) => ReactDOM.createPortal(
						h(EasyRewritePluginText, { entry }), entry.mount, "easyrewrite-" + entry.id,
					)), [overlayState.rewriteBubbles]);
					return h(React.Fragment, null,
						overlayState.chips.map((entry) => (
							entry.iconSlot?.isConnected
								? ReactDOM.createPortal(
									h(PluginIcon, { plugin: entry.plugin, isDark: overlayState.isDark, eager: true, preferPreview: true, composer: true }),
									entry.iconSlot,
									entry.key
								)
								: null
						)),
						rewritePortals,
						h(PluginChipHoverPopover, {
							hovered: overlayState.hovered,
							isDark: overlayState.isDark,
							session: hoverSession,
						})
					);
				}

				const overlayRoot = ReactDOMClient.createRoot(overlayHost);
				overlayRoot.render(h(AtPluginsOverlay));
				disposers.push(() => {
					setOverlayState = null;
					activeOverlayState = { chips: [], rewriteBubbles: [], hovered: null, isDark: false };
					cleanupStaleAtPluginDom();
					try { overlayRoot.unmount(); } catch {}
					try { overlayHost.remove(); } catch {}
				});
				if (typeof MutationObserver === "function") {
					disposers.push(watchEasyRewriteBubbles((rewriteBubbles) => {
						activeOverlayState = { ...activeOverlayState, rewriteBubbles };
						setOverlayState?.(activeOverlayState);
					}));
				}
			} else {
				disposers.push(() => cleanupStaleAtPluginDom());
			}
			disposers.push(() => {
				blockDisposed = true;
				syncQueued = false;
			});

			syncComposerChips();
		}

		const triggerSource = {
			trigger: "@",
			name: "plugins",
			order: -1,
			showGroupTitle: false,
			warm() {
				store.warm();
			},
			lexicon() {
				return store.lexicon();
			},
			subscribeLexicon(_session, listener) {
				return store.subscribe(listener);
			},
			candidates(_session, req) {
				return store.candidates(req);
			},
			onPick({ candidate }) {
				const picked = parseAtPluginCandidateValue(candidate?.value);
				if (!picked) return undefined;
				store.recordPick(picked.name, picked.displayName);
				const mention = formatAtPluginMention(picked.name, picked.displayName);
				return { insert: atPluginReference(mention, picked.displayName) };
			},
			codec: {
				clipboardText: (ref) => ref,
				serialize: (ref) => Promise.resolve(ref),
			},
		};

		collectDisposer(ctx.inject?.(["inputTriggers"], (hostCtx) => {
			if (typeof hostCtx?.inputTriggers?.registerSource !== "function") return;
			hostCtx.effect?.(() => hostCtx.inputTriggers.registerSource(triggerSource), "universal-plugin-hub: @ plugins trigger");
		}));

		collectDisposer(ctx.inject?.(["uiConversation"], (hostCtx) => {
			const registerRule = () => hostCtx?.uiConversation?.userText?.register?.({
				id: "uph-plugin",
				order: 15,
				match(text, from) {
					return matchAtPluginMention(text, from, store.getByLowerName());
				},
			});
			if (typeof hostCtx?.uiConversation?.userText?.register !== "function") return;
			hostCtx.effect?.(() => {
				let effectDisposed = false;
				let offRule = registerRule();
				let prevLexKey = store.lexiconKey();
				const offSub = store.subscribe(() => {
					if (effectDisposed) return;
					const nextLexKey = store.lexiconKey();
					if (nextLexKey === prevLexKey) return;
					prevLexKey = nextLexKey;
					try { offRule?.(); } catch {}
					offRule = registerRule();
				});
				return () => {
					effectDisposed = true;
					offSub();
					try { offRule?.(); } catch {}
				};
			}, "universal-plugin-hub: @ plugins user-text");
		}));

		if (typeof ctx.slots?.inject === "function") {
			const offSlotInject = ctx.slots.inject("conversation.user.text.node", () => ctx.slots.register({
				name: "conversation.user.text.node",
				key: "uph-plugin",
				priority: 100,
			}, PluginMentionChip));
			collectDisposer(offSlotInject);
		} else if (typeof ctx.slots?.register === "function") {
			const offNodeSlot = ctx.slots.register({
				name: "conversation.user.text.node",
				key: "uph-plugin",
				priority: 100,
			}, PluginMentionChip);
			collectDisposer(offNodeSlot);
		}

		return disposeAll;
		} catch (err) {
			disposeAll();
			throw err;
		}
	}
