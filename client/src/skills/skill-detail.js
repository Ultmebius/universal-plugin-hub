	function SkillSwitch({ skill, busy, onToggle }) {
			const [interactive, setInteractive] = useState(false);
			return h("input", { type: "checkbox", switch: "", className: "cpm-toggle cpm-skill-toggle" + (skill.enabled ? " on" : "") + (interactive ? " is-interactive" : ""), role: "switch", checked: !!skill.enabled,
				"aria-label": `启用 ${skill.name}`, style: { appearance: "none", margin: 0 },
				disabled: busy || !skill.available || !!skill.error,
				onClick: e => e.stopPropagation(), onChange: e => { setInteractive(true); onToggle(skill, e.currentTarget.checked); } });
	}

		function useRememberedDetailScroll(identity, containerRef, page, updateMask, content) {
			useLayoutEffect(() => {
				const el = containerRef.current;
				if (!el) return;
				const positions = page ? (page.scrollPositions ||= {}) : {};
				let pending = positions[identity] || 0;
				const restore = () => {
					if (pending !== null) {
						el.scrollTop = pending;
						if (el.scrollTop === pending) pending = null;
					}
					updateMask();
				};
				const save = () => { if (pending === null) positions[identity] = el.scrollTop; };
				const interact = () => { pending = null; save(); };
				restore();
				el.addEventListener?.("scroll", save);
				el.addEventListener?.("wheel", interact, { passive: true });
				el.addEventListener?.("pointerdown", interact);
				el.addEventListener?.("keydown", interact);
				const observer = typeof ResizeObserver === "function" ? new ResizeObserver(restore) : null;
				observer?.observe(el);
				Array.from(el.children || []).forEach(child => observer?.observe(child));
				return () => {
					save();
					observer?.disconnect();
					el.removeEventListener?.("scroll", save);
					el.removeEventListener?.("wheel", interact);
					el.removeEventListener?.("pointerdown", interact);
					el.removeEventListener?.("keydown", interact);
				};
			}, [identity, containerRef, page, updateMask, content]);
		}

		function useDetailScrollMask(identity, containerRef, content, scrollState) {
			const localRef = useRef(null);
			const detailRef = containerRef || localRef;
			const [maskClass, setMaskClass] = useState(" mask-bottom");
			const updateMask = useCallback(() => {
				const el = detailRef.current;
				if (!el) return;
				setMaskClass(el.scrollHeight - el.clientHeight > 4 && el.scrollTop < el.scrollHeight - el.clientHeight - 4 ? " mask-bottom" : "");
			}, [detailRef]);
			useRememberedDetailScroll(identity, detailRef, scrollState, updateMask, content);
			useLayoutEffect(() => {
				updateMask();
				const el = detailRef.current;
				const observer = el && typeof ResizeObserver === "function" ? new ResizeObserver(updateMask) : null;
				if (observer) { observer.observe(el); Array.from(el.children).forEach(child => observer.observe(child)); }
				if (typeof window !== "undefined") window.addEventListener("resize", updateMask);
				return () => { observer?.disconnect(); if (typeof window !== "undefined") window.removeEventListener("resize", updateMask); };
			}, [content, detailRef, updateMask]);
			return { detailRef, maskClass, updateMask };
		}

		function SkillDetail({ skill, onBack, onToggle, onRemove, busy, isDark, containerRef, scrollState }) {
		const [detail, setDetail] = useState(null);
		const [error, setError] = useState("");
		const [removing, setRemoving] = useState(false);
			const { detailRef, maskClass, updateMask } = useDetailScrollMask(skill.id, containerRef, detail || error, scrollState);
		useEffect(() => {
			let live = true;
			setDetail(null); setError("");
			api("/skills/detail?id=" + encodeURIComponent(skill.id)).then(body => { if (live) setDetail(body.skill); }).catch(e => { if (live) setError(e.message); });
			return () => { live = false; };
		}, [skill.id]);
		const uploaded = !!(detail && detail.uploaded);
		const remove = async () => {
			if (!onRemove || removing) return;
			setRemoving(true);
			try { await onRemove(skill); } finally { setRemoving(false); }
		};
			return h("div", { ref: detailRef, onScroll: updateMask, className: "cpm-detail cpm-skill-detail" + maskClass },
				h("div", { className: "cpm-manage-head" },
					h("button", { type: "button", className: "cpm-back", style: { padding: 0 }, onClick: onBack }, h(IconChevronLeft), "Back")),
				h("header", { className: "cpm-skill-header" },
					h("div", { className: "cpm-title-row" },
						h("div", { className: "cpm-title-group" }, h(PluginIcon, { plugin: skill, isDark, eager: true }),
							h("h1", { className: "cpm-title" }, skill.displayName || skill.name)),
						// Removal sits beside the switch it undoes, in reading order
						// before it, rather than detached under the description.
						uploaded && onRemove && h("button", {
							className: "cpm-btn cpm-btn-danger cpm-skill-remove", disabled: removing || busy,
							onClick: remove,
						}, removing ? "Removing…" : "Remove"),
						h(SkillSwitch, { skill, busy, onToggle })),
					skill.description && h("p", { className: "cpm-skill-summary" }, skill.description),
					(skill.activePath || skill.path) && h("div", { className: "cpm-skill-location" },
						h("span", { className: "cpm-skill-location-label" }, "本地文件"),
						h(NativePathLabel, { path: skill.activePath || skill.path }))),
				(skill.statusMessage || skill.error || error) && h("p", { className: "cpm-skill-warning", role: "alert" }, error || skill.statusMessage || skill.error),
				detail ? h("article", { className: "cpm-skill-content", "aria-label": skill.displayName || skill.name },
					h(NativeMarkdownText, { text: detail.content, labels: SKILL_MARKDOWN_LABELS }))
					: !error && h("p", { className: "cpm-skill-loading", role: "status" }, "正在加载…"));
	}
