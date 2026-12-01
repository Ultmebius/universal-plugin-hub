	// ────────────────────────────── Clearable Input Helper ──────────────────────────────
	// Renders a refined × button inside the input's right edge; shown only while
	// there is content. onMouseDown preventDefault keeps focus in the input after clicking.
	function ClearBtn({ value, onClear }) {
		if (!value) return null;
		return h("button", {
			type: "button",
			className: "cpm-clear-btn",
			"aria-label": "清空",
			onMouseDown: (e) => e.preventDefault(),
			onClick: onClear,
		},
			h("svg", {
				width: 10,
				height: 10,
				viewBox: "0 0 24 24",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 2.5,
				strokeLinecap: "round",
				strokeLinejoin: "round",
			},
				h("line", { x1: "18", y1: "6", x2: "6", y2: "18" }),
				h("line", { x1: "6", y1: "6", x2: "18", y2: "18" }),
			),
		);
	}
