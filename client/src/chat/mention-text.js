	function placePluginChipPopover(anchorRect, width, height, viewport) {
		const margin = 12, gap = 8;
		const vw = Math.max(margin * 2 + 80, Number(viewport?.width) || 0);
		const vh = Math.max(margin * 2 + 48, Number(viewport?.height) || 0);
		const w = Math.min(Number(width) || 0, vw - margin * 2);
		const h = Math.min(Number(height) || 0, vh - margin * 2);
		const anchorCenterX = anchorRect.left + anchorRect.width / 2;
		const left = Math.max(margin, Math.min(anchorCenterX - w / 2, vw - w - margin));
		const spaceAbove = anchorRect.top - gap - margin;
		const spaceBelow = vh - anchorRect.bottom - gap - margin;
		const preferBottom = anchorRect.top - h - gap < margin && spaceBelow > spaceAbove;
		const placement = preferBottom ? "bottom" : "top";
		const rawTop = preferBottom ? anchorRect.bottom + gap : anchorRect.top - h - gap;
		const top = Math.max(margin, Math.min(rawTop, vh - h - margin));
		const edgeInset = Math.min(12, Math.floor(w / 2));
		const originX = Math.max(edgeInset, Math.min(w - edgeInset, anchorCenterX - left));
		const originY = placement === "bottom" ? "0%" : "100%";
		return { left: Math.round(left), top: Math.round(top), placement, originX: Math.round(originX), originY };
	}

	function formatAtPluginMention(pluginName, displayName) {
		const id = String(pluginName || "").trim();
		const label = String(displayName || id).replace(/[\r\n\[\]]+/g, " ").trim() || id;
		return `@[${label}](${AT_PLUGIN_SCHEME}${encodeURIComponent(id)})`;
	}

	function parseAtPluginCandidateValue(value) {
		if (typeof value !== "string" || !value) return null;
		try {
			const parsed = JSON.parse(value);
			if (parsed && typeof parsed.name === "string" && parsed.name) {
				return { name: parsed.name, displayName: parsed.displayName || parsed.name };
			}
		} catch {}
		return null;
	}

	function isAtPluginLeftBoundary(text, index) {
		return index === 0 || AT_PLUGIN_LEFT_ALLOWED_RE.test(text[index - 1]);
	}

	function matchAtPluginMention(text, from, byLowerName, wireOnly = false) {
		if (typeof text !== "string" || !text.includes("@")) return undefined;
		let cursor = from;
		while (cursor < text.length) {
			const at = text.indexOf("@", cursor);
			if (at < 0) return undefined;
			AT_PLUGIN_WIRE_RE.lastIndex = at;
			const wire = AT_PLUGIN_WIRE_RE.exec(text);
			if (wire !== null) {
				if (wire[2] !== undefined && isAtPluginLeftBoundary(text, at)) {
					try {
						const decoded = decodeURIComponent(wire[2]);
						const live = byLowerName?.get(decoded.toLowerCase()) || null;
						return {
							id: "uph-plugin",
							start: at,
							end: at + wire[0].length,
							data: { name: live?.name || decoded, label: live?.displayName || wire[1] },
						};
					} catch {}
				}
				cursor = at + wire[0].length;
				continue;
			}
			if (!wireOnly && isAtPluginLeftBoundary(text, at) && byLowerName && byLowerName.size > 0) {
				AT_PLUGIN_RAW_TOKEN_RE.lastIndex = at;
				const raw = AT_PLUGIN_RAW_TOKEN_RE.exec(text);
				if (raw !== null && !raw[1].startsWith("\"")) {
					const cleaned = raw[1].replace(AT_PLUGIN_TRAILING_PUNCT_RE, "");
					if (cleaned.length > 0) {
						const live = byLowerName.get(cleaned.toLowerCase());
						if (live) {
							return {
								id: "uph-plugin",
								start: at,
								end: at + 1 + cleaned.length,
								data: { name: live.name, label: live.displayName || live.name },
							};
						}
					}
				}
			}
			cursor = at + 1;
		}
		return undefined;
	}

	function atPluginReference(mention, label) {
		return { source: "plugins", ref: mention, label, clipboardText: mention };
	}

	function copyAtPluginReferences(event) {
		if (event.defaultPrevented || !event.clipboardData || event.target?.isContentEditable ||
			event.target?.closest?.("input, textarea")) return;
		const selection = document.getSelection?.();
		if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
		const range = selection.getRangeAt(0);
		const common = range.commonAncestorContainer;
		const element = common.nodeType === 1 ? common : common.parentElement;
		const bubble = element?.closest('[data-message-bubble], ' + EASY_REWRITE_BUBBLE);
		const chipSelector = '[' + AT_PLUGIN_CLIPBOARD + ']';
		if (!bubble?.querySelector(chipSelector)) return;

		const fragment = range.cloneContents();
		// User text is inline. Leave structured content such as a host JSON block
		// to the browser so its formatting and rich clipboard formats are kept.
		if (fragment.querySelector("div, p, pre, table, ul, ol, blockquote")) return;
		const enclosingChip = element.closest(chipSelector);
		let text;
		if (enclosingChip && fragment.textContent === enclosingChip.textContent) {
			text = enclosingChip.getAttribute(AT_PLUGIN_CLIPBOARD);
		} else {
			let replaced = false;
			for (const chip of fragment.querySelectorAll(chipSelector)) {
				// A clipped label is ordinary selected text. A whole chip carries the original reference.
				if (chip.querySelector(".cpm-at-plugin-chip-label")?.textContent !== chip.getAttribute("data-uph-plugin-label")) continue;
				chip.replaceWith(chip.getAttribute(AT_PLUGIN_CLIPBOARD));
				replaced = true;
			}
			if (!replaced) return;
			for (const br of fragment.querySelectorAll("br")) br.replaceWith("\n");
			text = fragment.textContent;
		}
		event.clipboardData.setData("text/plain", text);
		event.preventDefault();
	}

	function restoreEasyRewriteBubble({ bubble, mount, original }) {
		if (mount.parentElement === bubble) mount.replaceWith(original);
	}

	function watchEasyRewriteBubbles(publish) {
		const entries = new Map();
		const watchedBubbles = new WeakSet();
		let nextId = 0;

		function collect(root, bubbles) {
			if (root.nodeType !== 1) return;
			if (root.matches(EASY_REWRITE_BUBBLE)) bubbles.add(root);
			for (const bubble of root.querySelectorAll(EASY_REWRITE_BUBBLE)) bubbles.add(bubble);
		}

		function update(bubbles) {
			let changed = false;
			for (const bubble of bubbles) {
				if (bubble.isConnected && !watchedBubbles.has(bubble)) {
					observer.observe(bubble, { subtree: true, characterData: true });
					watchedBubbles.add(bubble);
				}
				const previous = entries.get(bubble);
				const original = bubble.firstChild;
				if (bubble.isConnected && original && !original.nextSibling &&
					(previous?.mount === original || (previous?.original === original && previous.text === original.data))) continue;
				if (entries.delete(bubble)) changed = true;
				// EasyRewrite renders the resting bubble as one text node. Leave its editor,
				// attachments, buttons and any future renderer using structured children alone.
				if (!bubble.isConnected || original?.nodeType !== 3 || original.nextSibling) continue;
				const text = original.data;
				const first = matchAtPluginMention(text, 0, null, true);
				if (!first) continue;
				const mount = document.createElement("span");
				mount.style.display = "contents";
				entries.set(bubble, { id: nextId++, bubble, original, text, first, mount });
				changed = true;
			}
			if (changed) publish([...entries.values()]);
		}

		const observer = new MutationObserver((mutations) => {
			const bubbles = new Set();
			let removed = false;
			for (const mutation of mutations) {
				const target = mutation.type === "characterData" ? mutation.target.parentElement : mutation.target;
				if (target?.matches?.(EASY_REWRITE_BUBBLE)) bubbles.add(target);
				for (const node of mutation.addedNodes) collect(node, bubbles);
				if (!removed && entries.size > 0 && mutation.removedNodes.length > 0) {
					removed = Array.from(mutation.removedNodes).some((node) => node.nodeType === 1);
				}
			}
			if (removed) {
				for (const bubble of entries.keys()) {
					if (!bubble.isConnected) bubbles.add(bubble);
				}
			}
			update(bubbles);
		});
		observer.observe(document.body, { subtree: true, childList: true });
		update(document.querySelectorAll(EASY_REWRITE_BUBBLE));
		return () => {
			observer.disconnect();
			// Restore text before another client instance scans the bubbles.
			for (const entry of entries.values()) restoreEasyRewriteBubble(entry);
			entries.clear();
		};
	}

	function pasteAtPluginReferences(event, byLowerName) {
		const clipboard = event.clipboardData;
		if (event.defaultPrevented || !clipboard || clipboard.files?.length ||
			Array.from(clipboard.items || []).some((item) => item.kind === "file")) return;
		const root = event.target?.closest?.('[data-composer-input][contenteditable="true"]');
		if (!root || root.hasAttribute("data-composer-composing")) return;
		const text = clipboard.getData("text/plain");
		if (!text.includes("(uph-plugin:")) return;

		// DSH bundles Lexical privately. Use the mounted editor and its registered
		// classes so the pasted nodes share the host's history and draft model.
		const editor = root.__lexicalEditor;
		if (editor?.getRootElement?.() !== root || !editor.isEditable?.() || editor.isComposing?.() ||
			typeof editor.update !== "function") return;
		const ReferenceChip = editor._nodes?.get?.("reference-chip")?.klass;
		const Text = editor._nodes?.get?.("text")?.klass;
		const LineBreak = editor._nodes?.get?.("linebreak")?.klass;
		if (!ReferenceChip || !Text || !LineBreak) return;

		const clean = text.replace(/[\uE100-\uE11D\uFFFC]/gu, "").replace(/\r\n?/g, "\n");
		const first = matchAtPluginMention(clean, 0, byLowerName, true);
		if (!first) return;

		let inserted = false;
		editor.update(() => {
			const selection = editor._pendingEditorState?._selection;
			if (!selection?.anchor || !selection?.focus || typeof selection.insertNodes !== "function") return;
			const nodes = [];
			const appendText = (segment) => {
				const lines = segment.split("\n");
				for (let i = 0; i < lines.length; i++) {
					if (i > 0) nodes.push(new LineBreak());
					if (lines[i]) nodes.push(new Text(lines[i]));
				}
			};
			let cursor = 0;
			for (let match = first; match; match = matchAtPluginMention(clean, cursor, byLowerName, true)) {
				appendText(clean.slice(cursor, match.start));
				const ref = atPluginReference(clean.slice(match.start, match.end), match.data.label);
				nodes.push(new ReferenceChip(ref));
				cursor = match.end;
			}
			appendText(clean.slice(cursor));
			selection.insertNodes(nodes);
			inserted = true;
		}, { tag: "paste", discrete: true });
		if (inserted) {
			event.preventDefault();
			event.stopPropagation();
		}
	}

	function readComposerPluginReference(chip, byLowerName) {
		const editor = chip.closest?.("[data-composer-input]")?.__lexicalEditor;
		const state = editor?.getEditorState?.();
		const node = state?._nodeMap?.get?.(chip[`__lexicalKey_${editor.getKey?.()}`]);
		if (typeof node?.getReference !== "function" || typeof state.read !== "function") return undefined;
		return state.read(() => matchAtPluginMention(node.getReference(), 0, byLowerName, true));
	}

	function filterAtPluginCandidates(plugins, query) {
		const q = String(query || "").trim().toLowerCase();
		if (!q) return plugins;
		const prefixed = [];
		const matched = [];
		for (const plugin of plugins) {
			const nameLower = String(plugin.name || "").toLowerCase();
			const titleLower = String(plugin.displayName || plugin.name || "").toLowerCase();
			if (titleLower.startsWith(q) || nameLower.startsWith(q)) prefixed.push(plugin);
			else if (titleLower.includes(q) || nameLower.includes(q)) matched.push(plugin);
		}
		return prefixed.length && matched.length ? [...prefixed, ...matched] : (prefixed.length ? prefixed : matched);
	}
