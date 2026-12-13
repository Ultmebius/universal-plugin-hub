	// ────────────────────────────── Modern Vector SVG Icons ──────────────────────────────
	const IconSearch = ({ size = 14, color = "var(--cpm-muted)" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("circle", { cx: 11, cy: 11, r: 7.5 }),
			h("path", { d: "M21 21l-4.5-4.5" }),
		);

	const topMenuPaths = {
		installed: "M12 2 21 7v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5",
		updates: "M3 10a9.2 9.2 0 0 1 15.5-4.5L21 8m0-6v6h-6 M21 14a9.2 9.2 0 0 1-15.5 4.5L3 16m0 6v-6h6",
		default: "M4 6h16M4 12h12M4 18h8",
		"name-asc": "M3 6h6M3 12h8M3 18h10M18 20V4m-4 4 4-4 4 4",
		"name-desc": "M3 6h10M3 12h8M3 18h6M18 4v16m-4-4 4 4 4-4",
		market: "M4 11v9h16v-9M2 9l2.5-5h15L22 9a2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0ZM10 20v-5h4v5",
		upload: "M12 15V3m-5 5 5-5 5 5M3 14v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4",
		// MCP symbol scaled to the menu's 24-unit grid: https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/favicon.svg
		mcp: "M3.15 11.37L11.49 3.02C12.65 1.87 14.51 1.87 15.67 3.02C16.82 4.17 16.82 6.04 15.67 7.19L9.36 13.5 M9.45 13.41L15.67 7.19C16.82 6.04 18.69 6.04 19.84 7.19L19.88 7.24C21.04 8.39 21.04 10.26 19.88 11.41L12.34 18.96C11.95 19.34 11.95 19.97 12.34 20.35L13.89 21.9 M13.58 5.11L7.41 11.28C6.25 12.43 6.25 14.3 7.41 15.45C8.56 16.61 10.43 16.61 11.58 15.45L17.75 9.28",
	};
	const TopMenuIcon = ({ kind }) => h("svg", {
		width: 16, height: 16, viewBox: "0 0 24 24", fill: "none",
		stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round",
		"aria-hidden": true,
	}, kind === "all"
		? [3, 14].flatMap(x => [3, 14].map(y => h("rect", { key: x + ":" + y, x, y, width: 7, height: 7, rx: 1.5 })))
		: h("path", { d: topMenuPaths[kind] }));

	const IconRefresh = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M21 3v5h-5" }),
			h("path", { d: "M21 8A9 9 0 1 0 20.8 13.5" }),
		);

	const IconPlus = ({ size = 13, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("line", { x1: 12, y1: 5, x2: 12, y2: 19 }),
			h("line", { x1: 5, y1: 12, x2: 19, y2: 12 }),
		);

	const IconGear = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("circle", { cx: 12, cy: 12, r: 3 }),
			h("path", { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" }),
		);

	// Lid and can are separate groups so the hover can lift the lid off the can
	// while the can rocks the other way. The gap between them at rest (y 4..5.6
	// for the handle, the bar at y 6) is what makes the lift read.
	const IconTrash = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.9,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("g", { className: "cpm-del-lid" },
				h("path", { d: "M3.2 6.2h17.6" }),
				h("path", { d: "M8.6 6.2V4.1a1.7 1.7 0 0 1 1.7-1.7h3.4a1.7 1.7 0 0 1 1.7 1.7v2.1" }),
			),
			h("g", { className: "cpm-del-body" },
				h("path", { d: "M18.6 6.2l-0.9 13.1a1.8 1.8 0 0 1-1.8 1.7H8.1a1.8 1.8 0 0 1-1.8-1.7L5.4 6.2" }),
				h("line", { x1: 10.2, y1: 10.6, x2: 10.2, y2: 16.6 }),
				h("line", { x1: 13.8, y1: 10.6, x2: 13.8, y2: 16.6 }),
			),
		);

	const IconClose = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("line", { x1: 18, y1: 6, x2: 6, y2: 18 }),
			h("line", { x1: 6, y1: 6, x2: 18, y2: 18 }),
		);

	const IconLink = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" }),
			h("path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }),
		);

	const IconArrow = ({ size = 11, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0, display: "block" },
		},
			h("polyline", { points: "6 9 12 15 18 9" }),
		);

	const IconChevronDown = ({ size = 11, color = "currentColor", style }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0, display: "block", ...(style || {}) },
		},
			h("polyline", { points: "6 9 12 15 18 9" }),
		);

	const IconChevronUp = ({ size = 11, color = "currentColor", style }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0, display: "block", ...(style || {}) },
		},
			h("polyline", { points: "18 15 12 9 6 15" }),
		);

	const IconChevronLeft = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0, marginRight: 2 },
		},
			h("polyline", { points: "15 18 9 12 15 6" }),
		);

	const IconEye = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" }),
			h("circle", { cx: 12, cy: 12, r: 3 }),
		);

	const IconEyeOff = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" }),
			h("line", { x1: 1, y1: 1, x2: 23, y2: 23 }),
		);

	const IconCheck = ({ size = 13, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("polyline", { points: "20 6 9 17 4 12" }),
		);

	const IconSettings = ({ size = 14, color = "currentColor" }) =>
		h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: color,
			strokeWidth: 1.8,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flexShrink: 0 },
		},
			h("path", { d: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" }),
			h("circle", { cx: 12, cy: 12, r: 3 }),
		);
