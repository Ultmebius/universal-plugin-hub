	function compareSemver(v1, v2) {
		if (!v1 && !v2) return 0;
		if (!v1) return -1;
		if (!v2) return 1;
		const parse = (version) => String(version).trim().match(/^[v^~]?(\d+(?:\.\d+)*)(?:-([0-9a-z-]+(?:\.[0-9a-z-]+)*))?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i);
		const first = parse(v1);
		const second = parse(v2);
		if (!first || !second) return 0;
		const left = first[1].split(".").map(Number);
		const right = second[1].split(".").map(Number);
		for (let i = 0; i < Math.max(left.length, right.length); i++) {
			const difference = (left[i] || 0) - (right[i] || 0);
			if (difference) return Math.sign(difference);
		}
		if (!first[2] || !second[2]) return Number(!first[2]) - Number(!second[2]);
		const leftPre = first[2].split(".");
		const rightPre = second[2].split(".");
		for (let i = 0; i < Math.min(leftPre.length, rightPre.length); i++) {
			const a = leftPre[i];
			const b = rightPre[i];
			if (a === b) continue;
			const numericA = /^\d+$/.test(a);
			const numericB = /^\d+$/.test(b);
			if (numericA && numericB) {
				const difference = Number(a) - Number(b);
				if (difference) return Math.sign(difference);
			} else if (numericA !== numericB) {
				return numericA ? -1 : 1;
			} else {
				return a < b ? -1 : 1;
			}
		}
		return Math.sign(leftPre.length - rightPre.length);
	}

	function getPluginUpdateVersion(installed, listed) {
		if (!installed?.version || !listed || listed.sourceMissing || installed.name !== listed.name || installed.sourceId !== listed.sourceId) return null;
		const version = listed.version || listed.detail?.version;
		return version && compareSemver(version, installed.version) > 0 ? String(version) : null;
	}

	function getAvailablePluginUpdates(sources, plugins, rows, snapshot) {
		const updates = new Map();
		const ids = new Set(sources.filter(source => !source.virtual).map(source => source.id));
		const known = new Map((snapshot?.entries || []).map(row => [JSON.stringify([row.sourceId, row.name]), row]));
		for (const plugin of plugins) {
			if (!ids.has(plugin.sourceId)) continue;
			const key = JSON.stringify([plugin.sourceId, plugin.name]);
			const row = known.get(key) || rows?.[plugin.sourceId]?.find(item => item.name === plugin.name);
			const version = getPluginUpdateVersion(plugin, row);
			if (version) updates.set(plugin.name, { key, version });
		}
		return updates;
	}
