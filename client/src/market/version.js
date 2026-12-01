	function compareSemver(v1, v2) {
		if (!v1 && !v2) return 0;
		if (!v1) return -1;
		if (!v2) return 1;
		const parse = (v) => String(v).replace(/^[v^~]/i, "").split(/[-+.]/).map((n) => parseInt(n, 10) || 0);
		const p1 = parse(v1);
		const p2 = parse(v2);
		const maxLen = Math.max(p1.length, p2.length, 3);
		for (let i = 0; i < maxLen; i++) {
			const num1 = p1[i] || 0;
			const num2 = p2[i] || 0;
			if (num1 > num2) return 1;
			if (num1 < num2) return -1;
		}
		return 0;
	}
