	// ────────────────────────────── Smart Fuzzy Search Engine ──────────────────────────────
	function normalizeSearchStr(s) {
		return String(s || "").toLowerCase().replace(/[-_.\s/]+/g, "");
	}

	const searchFields = new WeakMap();
	function calcSearchScore(query, rawItem) {
		if (!query) return 1;
		const q = query.trim().toLowerCase();
		if (!q) return 1;

		const qNorm = normalizeSearchStr(q);
		const item = rawItem || {};
		let fields = searchFields.get(item);
		if (!fields) {
			const name = String(item.name || "").toLowerCase();
			const displayName = String(item.displayName || "").toLowerCase();
			fields = {
				name, nameNorm: normalizeSearchStr(name),
				displayName, displayNorm: normalizeSearchStr(displayName),
				author: String(item.author || "").toLowerCase(),
				desc: String(item.description || "").toLowerCase(),
			};
			searchFields.set(item, fields);
		}
		const { name, nameNorm, displayName, displayNorm, author, desc } = fields;

		// 1. Exact match on raw or normalized name
		if (name === q || displayName === q) return 1000;
		if (nameNorm === qNorm || displayNorm === qNorm) return 900;

		// 2. Starts with query prefix
		if (name.startsWith(q) || displayName.startsWith(q)) return 800;
		if (nameNorm.startsWith(qNorm) || displayNorm.startsWith(qNorm)) return 750;

		// 3. Substring of normalized string (e.g. "ab" matches "a-b-testing", "airtable", "ad-be")
		if (nameNorm.includes(qNorm)) return 600 + (100 - Math.min(nameNorm.indexOf(qNorm), 99));
		if (displayNorm.includes(qNorm)) return 550 + (100 - Math.min(displayNorm.indexOf(qNorm), 99));

		// 4. Token multi-word matching (e.g. "sec audit" matches "security testing ... audit")
		const tokens = q.split(/\s+/).filter(Boolean);
		if (tokens.length > 1) {
			const allTokensMatch = tokens.every((t) => {
				const tNorm = normalizeSearchStr(t);
				return nameNorm.includes(tNorm) || displayNorm.includes(tNorm) || desc.includes(t) || author.includes(t);
			});
			if (allTokensMatch) return 500;
		}

		// 5. Subsequence fuzzy match (e.g. "ab" matches "Adobe for creativity")
		let qIdx = 0;
		for (let i = 0; i < nameNorm.length && qIdx < qNorm.length; i++) {
			if (nameNorm[i] === qNorm[qIdx]) {
				qIdx++;
			}
		}
		if (qIdx === qNorm.length) {
			return 400;
		}

		// 6. Author or Description match
		if (author.includes(q)) return 300;
		if (desc.includes(q)) return 200;
		const descNorm = fields.descNorm ?? (fields.descNorm = normalizeSearchStr(desc));
		if (descNorm.includes(qNorm)) return 150;

		return 0;
	}
