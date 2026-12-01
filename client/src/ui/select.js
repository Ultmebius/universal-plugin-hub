	function renderCountBadge(value) {
		const text = String(value ?? "");
		return h(
			"span",
			{ className: "cpm-badge" + (text.length > 1 ? " is-capsule" : "") },
			h("span", { className: "cpm-badge-num" }, text),
		);
	}

	function CustomSelect({ value, options, onChange, openUp = false }) {
		const [open, setOpen] = useState(false);
		const ref = useRef(null);

		useEffect(() => {
			if (!open) return;
			const handleOutside = (e) => {
				if (ref.current && !ref.current.contains(e.target)) {
					setOpen(false);
				}
			};
			const handleKeyDown = (e) => {
				if (e.key === "Escape") {
					setOpen(false);
				}
			};
			document.addEventListener("mousedown", handleOutside);
			document.addEventListener("keydown", handleKeyDown);
			return () => {
				document.removeEventListener("mousedown", handleOutside);
				document.removeEventListener("keydown", handleKeyDown);
			};
		}, [open]);

		const activeOption = options.find((o) => o.value === value) || options[0];

		return h("div", { ref, className: "cpm-custom-select" + (open ? " is-open" : "") },
			h("button", {
				type: "button",
				className: "cpm-select-trigger" + (open ? " open" : ""),
				"aria-expanded": open,
				onClick: () => setOpen(!open),
			},
				h("span", null, activeOption?.label || ""),
				h("span", { className: "cpm-select-chevron" },
					h("svg", { width: 13, height: 13, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round" },
						h("polyline", { points: "6 9 12 15 18 9" })
					),
				),
			),
			open && h("div", { className: "cpm-select-menu" },
				options.map((opt) => {
					const isSelected = opt.value === value;
					return h("div", {
						key: opt.value,
						className: "cpm-select-item" + (isSelected ? " selected" : ""),
						onClick: () => {
							onChange(opt.value);
							setOpen(false);
						},
					},
						h("span", null, opt.label),
						isSelected && h(IconCheck, { size: 14 }),
					);
				}),
			),
		);
	}
