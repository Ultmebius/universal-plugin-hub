	// ────────────────────────────── Smart Lightweight Markdown Renderer ──────────────────────────────
	// Conjunctions, prepositions, or binary antonyms commonly used with irregular slashes (e.g. "and /or", "either /or", "yes /no", "true /false")
	const NON_COMMAND_WORDS = new Set([
		"or", "and", "nor", "not", "but", "yet", "so",
		"no", "yes", "true", "false",
		"off", "on", "in", "out", "up", "down", "left", "right",
		"write", "read", "output", "input", "after", "before",
		"to", "of", "for", "with", "without", "vs", "v", "a", "an", "the", "is", "are", "be", "it", "if",
	]);

	// Preceding words that signal a binary/comparison pair (e.g. "and /or", "either /or", "yes /no", "input /output")
	const PAIR_PRECEDING_REGEX = /\b(and|either|or|yes|no|true|false|input|output|read|write|on|off|in|out|up|down|before|after|client|server|master|slave|parent|child|key|value|male|female|plus|minus|min|max|black|white|win|loss|start|stop|buy|sell|send|receive|encode|decode|lock|unlock|show|hide|enable|disable)\s*$/i;

	function isValidSlashCommand(token, precedingText) {
		if (!token || !token.startsWith("/")) return false;
		const rawBase = token.slice(1).trim().split(/\s+/)[0] || "";
		const baseLower = rawBase.toLowerCase();
		if (!baseLower) return false;

		// Require at least one letter in command name (allows "/10x-team", "/2fa", "/3d"; rejects pure numbers like "/123", "/2024")
		if (!/[a-zA-Z]/.test(baseLower)) {
			return false;
		}

		// Reject file paths or extensions (e.g. "/index.html", "/app.js")
		if (/\.(js|ts|json|html|css|yaml|yml|md|txt|sh|py|go|rs|c|h|png|jpg|svg|xml|bin|wasm)$/i.test(baseLower)) {
			return false;
		}

		// Reject multi-level directory paths (e.g. "/api/v1")
		if (token.slice(1).includes("/")) {
			return false;
		}

		// Reject binary pair expressions (e.g. "and /or", "either /or", "yes /no", "true /false")
		if (PAIR_PRECEDING_REGEX.test(precedingText)) {
			return false;
		}

		// Reject isolated common words unless placeholder arguments are present (e.g. "/or" is rejected, but "/or <mode>" is allowed)
		const hasArgs = /<[^>]+>|\[[^\]]+\]/.test(token);
		if (!hasArgs && NON_COMMAND_WORDS.has(baseLower)) {
			return false;
		}

		return true;
	}

	function parseInlineMarkdown(text) {
		if (!text) return [];
		const parts = [];
		// Match:
		// 1. links: [text](url) -> group 2, 3
		// 2. code: `...` -> group 4
		// 3. bold: **...** or __...__ -> group 5, 6
		// 4. italic: *...* or _..._ (word boundary safe) -> group 7, 8
		// 5. bare URLs: https://... -> group 9
		// 6. slash commands: e.g. /mind <type>, /pair <a> <b>, /10x-team, /minds -> group 10
		const regex = /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*[^*\s]|[^*\s])\*|(?<=\s|^)_([^_]+)_(?=\s|$|[.,;:!?])|(https?:\/\/[^\s<)]+)|(?<=^|[\s\(\[\"\'\`])(\/[a-zA-Z0-9][a-zA-Z0-9_-]*(?:(?:\s+<[^>\n]+>|\s+\[[^\]\n]+\])*))(?=$|[\s\)\]\"\'\`.,;:!?\u2014\u2013\-]))/g;
		let lastIdx = 0;
		let match;

		while ((match = regex.exec(text)) !== null) {
			if (match.index > lastIdx) {
				parts.push({ type: "text", val: text.slice(lastIdx, match.index) });
			}
			if (match[2] && match[3]) {
				parts.push({ type: "link", text: match[2], url: match[3] });
			} else if (match[4]) {
				parts.push({ type: "code", val: match[4] });
			} else if (match[5] || match[6]) {
				parts.push({ type: "bold", val: match[5] || match[6] });
			} else if (match[7] || match[8]) {
				parts.push({ type: "italic", val: match[7] || match[8] });
			} else if (match[9]) {
				parts.push({ type: "link", text: match[9], url: match[9] });
			} else if (match[10]) {
				const precedingSlice = text.slice(0, match.index);
				if (isValidSlashCommand(match[10], precedingSlice)) {
					parts.push({ type: "cmd", val: match[10] });
				} else {
					parts.push({ type: "text", val: match[10] });
				}
			}
			lastIdx = regex.lastIndex;
		}

		if (lastIdx < text.length) {
			parts.push({ type: "text", val: text.slice(lastIdx) });
		}

		return parts;
	}

	function renderInlineMarkdownNodes(text) {
		if (!text) return null;

		// Smart Key-Colon classification:
		// 1. Callouts: Note:, Warning:, Important:, Tip:, Example:, Usage:, Details:, Returns:, Requires:
		const calloutMatch = text.match(/^(Note|Warning|Caution|Important|Tip|Example|Usage|Details|Returns|Parameters|Requires):\s+(.*)$/i);
		if (calloutMatch) {
			return h(React.Fragment, null,
				h("strong", { className: "cpm-md-callout" }, `${calloutMatch[1]}:`),
				" ",
				renderInlineMarkdownNodes(calloutMatch[2]),
			);
		}

		// 2. Code Key-Colon (e.g. "submit_pending: Submit an existing..." or "`body`: The request body")
		const keyColonMatch = text.match(/^(`?)([a-zA-Z0-9_\-\.\/]+)(`?):\s+(.*)$/);
		if (keyColonMatch) {
			const keyName = keyColonMatch[2];
			const restPart = keyColonMatch[4];
			return h(React.Fragment, null,
				h("strong", { className: "cpm-md-key" }, `${keyName}:`),
				" ",
				renderInlineMarkdownNodes(restPart),
			);
		}

		const tokens = parseInlineMarkdown(text);
		return tokens.map((tok, i) => {
			if (tok.type === "code") {
				return h("code", { key: i, className: "cpm-md-code" }, tok.val);
			} else if (tok.type === "bold") {
				return h("strong", { key: i, className: "cpm-md-bold" }, tok.val);
			} else if (tok.type === "italic") {
				return h("em", { key: i, className: "cpm-md-italic" }, tok.val);
			} else if (tok.type === "cmd") {
				const cmdText = tok.val;
				const argParts = cmdText.split(/(\s+<[^>]+>|\s+\[[^\]]+\])/g).filter(Boolean);
				return h("span", { key: i, className: "cpm-md-cmd" },
					argParts.map((part, pIdx) => {
						if (/^(\s*<[^>]+>|\s*\[[^\]]+\])$/.test(part)) {
							return h("span", { key: pIdx, className: "cpm-md-cmd-arg" }, part);
						}
						return part;
					}),
				);
			} else if (tok.type === "link") {
				return h("a", {
					key: i,
					href: tok.url,
					className: "cpm-md-link",
					target: "_blank",
					rel: "noreferrer",
					onClick: (e) => e.stopPropagation(),
				}, tok.text);
			}
			return tok.val;
		});
	}

	function parseSmartBlocks(raw) {
		if (!raw) return [];
		const lines = raw.split(/\r?\n/);
		const blocks = [];
		let currentList = null;
		let currentParagraph = [];
		let currentCodeBlock = null;

		function flushParagraph() {
			if (currentParagraph.length > 0) {
				blocks.push({ type: "p", text: currentParagraph.join(" ") });
				currentParagraph = [];
			}
		}

		function flushList() {
			if (currentList) {
				blocks.push(currentList);
				currentList = null;
			}
		}

		const hrRegex = /^\s*([-*_]\s*){3,}$/;
		const bulletRegex = /^\s*([-*+•]|\d+[.)])\s+(.+)$/;
		const headingRegex = /^\s*(#{1,4})\s+(.+)$/;
		const quoteRegex = /^\s*>\s*(.+)$/;

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const trimmed = line.trim();

			// 1. Fenced Code Block Handling (```lang ... ```)
			if (trimmed.startsWith("```")) {
				if (currentCodeBlock) {
					blocks.push(currentCodeBlock);
					currentCodeBlock = null;
				} else {
					flushParagraph();
					flushList();
					const lang = trimmed.slice(3).trim();
					currentCodeBlock = { type: "code", lang, code: "" };
				}
				continue;
			}
			if (currentCodeBlock) {
				currentCodeBlock.code += (currentCodeBlock.code ? "\n" : "") + line;
				continue;
			}

			// 2. Empty line
			if (!trimmed) {
				flushParagraph();
				flushList();
				continue;
			}

			// 3. Horizontal Rule
			if (hrRegex.test(trimmed)) {
				flushParagraph();
				flushList();
				blocks.push({ type: "hr" });
				continue;
			}

			// 4. Heading
			const headingMatch = line.match(headingRegex);
			if (headingMatch) {
				flushParagraph();
				flushList();
				blocks.push({
					type: "heading",
					level: headingMatch[1].length,
					text: headingMatch[2],
				});
				continue;
			}

			// 5. Blockquote
			const quoteMatch = line.match(quoteRegex);
			if (quoteMatch) {
				flushParagraph();
				flushList();
				blocks.push({
					type: "quote",
					text: quoteMatch[1],
				});
				continue;
			}

			// 6. Bullet / Ordered List Item
			const bulletMatch = line.match(bulletRegex);
			if (bulletMatch) {
				flushParagraph();
				const marker = bulletMatch[1];
				const itemText = bulletMatch[2];
				const isOrdered = /^\d+[.)]/.test(marker);

				if (!currentList || currentList.ordered !== isOrdered) {
					flushList();
					currentList = {
						type: "list",
						ordered: isOrdered,
						items: [],
					};
				}
				currentList.items.push(itemText);
				continue;
			}

			// 7. Indented List Continuation (2+ spaces under an active list)
			if (currentList && currentList.items.length > 0 && /^\s{2,}/.test(line)) {
				currentList.items[currentList.items.length - 1] += " " + trimmed;
				continue;
			}

			// 8. Normal paragraph text
			flushList();
			currentParagraph.push(trimmed);
		}

		if (currentCodeBlock) {
			blocks.push(currentCodeBlock);
		}
		flushParagraph();
		flushList();
		return blocks;
	}

		function SmartMarkdown({ text, className }) {
		if (!text) return null;
		const blocks = parseSmartBlocks(text);

		if (blocks.length === 0) return null;

		return h("div", { className: "cpm-smart-md" + (className ? ` ${className}` : "") },
			blocks.map((b, idx) => {
				if (b.type === "code") {
					return h("pre", { key: idx, className: "cpm-md-pre" },
						h("code", { className: b.lang ? `language-${b.lang}` : "" }, b.code),
					);
				}
				if (b.type === "quote") {
					return h("blockquote", { key: idx, className: "cpm-md-quote" }, renderInlineMarkdownNodes(b.text));
				}
				if (b.type === "hr") {
					return h("hr", { key: idx, className: "cpm-md-hr" });
				}
				if (b.type === "heading") {
						return h("div", { key: idx, className: `cpm-md-heading cpm-md-h${b.level}` }, renderInlineMarkdownNodes(b.text));
				}
				if (b.type === "list") {
					const Tag = b.ordered ? "ol" : "ul";
					return h(Tag, { key: idx, className: "cpm-md-list" + (b.ordered ? " is-ordered" : "") },
						b.items.map((item, itemIdx) => {
							return h("li", { key: itemIdx, className: "cpm-md-list-item" }, renderInlineMarkdownNodes(item));
						}),
					);
				}
				return h("p", { key: idx, className: "cpm-md-p" }, renderInlineMarkdownNodes(b.text));
			}),
		);
	}
