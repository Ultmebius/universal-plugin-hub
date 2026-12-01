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
