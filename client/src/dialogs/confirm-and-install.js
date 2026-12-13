	function backdropDismissProps(onDismiss) {
		let pressedBackdrop = false;
		return {
			onPointerDown: (event) => { pressedBackdrop = event.button === 0 && event.target === event.currentTarget; },
			onPointerCancel: () => { pressedBackdrop = false; },
			onClick: (event) => {
				const dismiss = pressedBackdrop && event.target === event.currentTarget;
				pressedBackdrop = false;
				if (dismiss) onDismiss();
			},
		};
	}

	function useDialogEscape(open, onDismiss, capture = false) {
		const onDismissRef = useRef(onDismiss);
		onDismissRef.current = onDismiss;
		useEffect(() => {
			if (!open) return undefined;
			const onKey = (e) => {
				if (e.key !== "Escape") return;
				if (capture) {
					e.stopPropagation();
					e.preventDefault();
				}
				onDismissRef.current?.(e);
			};
			window.addEventListener("keydown", onKey, capture);
			return () => window.removeEventListener("keydown", onKey, capture);
		}, [open, capture]);
	}

	function ConfirmDialogBox({
		titleId,
		title,
		description,
		descriptionStyle,
		cancelLabel = "取消",
		confirmLabel,
		confirmBusyLabel,
		confirmStyle,
		busy = false,
		cancelDisabled = false,
		onCancel,
		onConfirm,
	}) {
		return h("div", {
			className: "cpm-dialog-box",
			role: "dialog",
			"aria-modal": "true",
			"aria-labelledby": titleId,
			onClick: (e) => e.stopPropagation(),
		},
			h("div", { id: titleId, className: "cpm-dialog-title" }, title),
			description && h("div", {
				className: "cpm-field",
				style: descriptionStyle || { fontSize: 13, lineHeight: 1.6, color: "var(--cpm-muted)" },
			}, description),
			h("div", { className: "cpm-dialog-actions" },
				h("button", {
					className: "cpm-btn cpm-btn-secondary",
					disabled: !!cancelDisabled,
					onClick: onCancel,
				}, cancelLabel),
				h("button", {
					className: "cpm-btn cpm-btn-primary",
					style: confirmStyle,
					disabled: !!busy,
					onClick: onConfirm,
				}, busy && confirmBusyLabel ? confirmBusyLabel : confirmLabel),
			),
		);
	}

	// ────────────────────────────── Modern Install Dialog ──────────────────────────────
	function InstallDialog({ plugin, iconPlugin, artwork, isDark, onCancel, onConfirm, onBusyChange }) {
		const [busy, setBusyState] = useState(false);
		const busyRef = useRef(false);
		const unmountedRef = useRef(false);
		useEffect(() => () => { unmountedRef.current = true; }, []);
		const setBusy = (next) => {
			const val = !!next;
			busyRef.current = val;
			if (!unmountedRef.current) {
				setBusyState(val);
				if (typeof onBusyChange === "function") onBusyChange(val);
			}
		};
		const handleCancel = () => {
			if (busyRef.current) return;
			onCancel();
		};
		const handleConfirm = async () => {
			if (busyRef.current) return;
			setBusy(true);
			try {
				await onConfirm();
			} finally {
				setBusy(false);
			}
		};
		const titleId = "cpm-install-dialog-title";
		return h("div", { className: "cpm-dialog", ...backdropDismissProps(handleCancel) },
			h("div", {
				className: "cpm-dialog-box cpm-install-dialog",
				role: "dialog",
				"aria-modal": "true",
				"aria-labelledby": titleId,
				onClick: (e) => e.stopPropagation(),
			},
				h("div", { className: "cpm-install-dialog-header" },
					h(PluginIcon, { plugin: iconPlugin || plugin, artwork, catalog: !!iconPlugin, isDark }),
					h("div", { className: "cpm-install-dialog-header-info" },
						h("div", { id: titleId, className: "cpm-install-dialog-title" }, `安装 ${plugin.displayName || plugin.name}`),
						(plugin.author || plugin.skillVariant) && h("div", { className: "cpm-install-dialog-sub" },
							[plugin.author && `by ${plugin.author}`, plugin.skillVariant && plugin.shortDescription].filter(Boolean).join(" · ")),
					),
				),
				plugin.description && h("div", { className: "cpm-install-desc" }, plugin.description),
				h("div", { className: "cpm-dialog-actions", style: { marginTop: 18 } },
					h("button", { className: "cpm-btn cpm-btn-secondary", onClick: handleCancel, disabled: busy }, "取消"),
					h("button", {
						className: "cpm-btn cpm-btn-primary",
						disabled: busy,
						onClick: handleConfirm,
					}, busy ? "正在安装…" : "确认安装"),
				),
			),
		);
	}
