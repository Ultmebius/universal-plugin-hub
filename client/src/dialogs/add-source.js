	function UploadDropIcon() {
		return h("svg", { width: 24, height: 24, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" },
			h("path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }),
			h("polyline", { points: "17 8 12 3 7 8" }),
			h("line", { x1: "12", y1: "3", x2: "12", y2: "15" })
		);
	}

	// ────────────────────────────── Add Source Dialog (2-Step Naming) ──────────────────────────────
	function AddSourceDialog({ onCancel, onAdded, showToast, isDark, initialPhase, onBusyChange }) {
		const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
		const [url, setUrl] = useState("");
		const [phase, setPhase] = useState(initialPhase || "url");
		const [suggested, setSuggested] = useState("");
		const [mode, setMode] = useState("suggest");
		const [customName, setCustomName] = useState("");
		const [normalizedUrl, setNormalizedUrl] = useState("");
		const [repoLabel, setRepoLabel] = useState("");
		const [pluginCount, setPluginCount] = useState(0);
		const [busy, setBusyState] = useState(false);
		const [uploadProgress, setUploadProgress] = useState(null);
		const [importProgress, setImportProgress] = useState(null);
		const [isDragging, setIsDragging] = useState(false);
		const [localPreview, setLocalPreview] = useState(null);
		const [localDuplicate, setLocalDuplicate] = useState(null);
		const [localName, setLocalName] = useState("本地插件");
		const customInputRef = useRef(null);
		const uploadInputRef = useRef(null);
		const stagedUploadIdRef = useRef(null);
		const activeXhrRef = useRef(null);
		const unmountedRef = useRef(false);
		const busyRef = useRef(false);

		const setBusy = (next) => {
			const val = !!next;
			busyRef.current = val;
			if (!unmountedRef.current) setBusyState(val);
			if (typeof onBusyChange === "function") onBusyChange(val);
		};

		const formatUploadBytes = (bytes) => {
			const n = Number(bytes) || 0;
			if (n < 1024) return `${n} B`;
			if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
			return `${(n / (1024 * 1024)).toFixed(n >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
		};

		const discardStagedUpload = (uploadId) => {
			const id = uploadId || stagedUploadIdRef.current;
			if (!id) return;
			if (!uploadId || uploadId === stagedUploadIdRef.current) stagedUploadIdRef.current = null;
			try {
				Promise.resolve(api("/plugins/local/upload-cancel", {
					method: "POST",
					body: JSON.stringify({ uploadId: id }),
				})).catch(() => {});
			} catch {}
		};

		useEffect(() => () => {
			unmountedRef.current = true;
			if (activeXhrRef.current) {
				try { activeXhrRef.current.abort(); } catch {}
				activeXhrRef.current = null;
			}
			if (stagedUploadIdRef.current) discardStagedUpload(stagedUploadIdRef.current);
			if (busyRef.current) {
				busyRef.current = false;
				if (typeof onBusyChange === "function") onBusyChange(false);
			}
		}, []);

		useEffect(() => {
			if (!busy) return;
			if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
			const onKey = (e) => {
				if (e.key !== "Escape") return;
				e.preventDefault();
				e.stopPropagation();
			};
			window.addEventListener("keydown", onKey, true);
			return () => window.removeEventListener("keydown", onKey, true);
		}, [busy]);

		useEffect(() => {
			if (phase !== "upload") return;
			if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
			const preventPageDrop = (e) => {
				e.preventDefault();
				try { if (e.dataTransfer) e.dataTransfer.dropEffect = "none"; } catch {}
				if (e.type === "drop") setIsDragging(false);
			};
			window.addEventListener("dragover", preventPageDrop);
			window.addEventListener("drop", preventPageDrop);
			return () => {
				window.removeEventListener("dragover", preventPageDrop);
				window.removeEventListener("drop", preventPageDrop);
			};
		}, [phase]);

		useEffect(() => {
			if (!isDragging) return;
			if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
			const clearDrag = () => setIsDragging(false);
			window.addEventListener("dragend", clearDrag);
			window.addEventListener("drop", clearDrag);
			window.addEventListener("blur", clearDrag);
			return () => {
				window.removeEventListener("dragend", clearDrag);
				window.removeEventListener("drop", clearDrag);
				window.removeEventListener("blur", clearDrag);
			};
		}, [isDragging]);

		useEffect(() => {
			if ((phase !== "upload" || busy) && isDragging) setIsDragging(false);
		}, [phase, busy, isDragging]);

		const isLocalPath = (str) => /^[a-zA-Z]:[\\/]|^\/|^file:\/\/|\.(zip|tgz|tar\.gz)$/i.test(String(str || "").trim().replace(/^["']|["']$/g, ""));

		// The name the user picked, shown verbatim so the preview says which file
		// is being imported and not just which plugin it happened to contain.
		const uploadLabel = (payload) => String(
			payload?.filename || payload?.path || "",
		).split(/[\\/]/).filter(Boolean).pop() || "";

		// The preview header names what was actually recognised, so a marketplace
		// never reads as a plain plugin.
		const PREVIEW_TITLES = {
			marketplace: { title: "发现插件市场", hint: "检测到 marketplace 清单，将作为独立标签页添加" },
			skills: { title: "发现 Skills", hint: "将直接加入 Skills 标签页" },
			plugin: { title: "发现插件", hint: "将加入本地插件标签" },
		};

		const formatVersionBadge = (version) => {
			const raw = String(version ?? "").trim().replace(/^v(?=\d)/i, "");
			return raw ? `v${raw}` : null;
		};

		const renderChoiceCard = ({ groupName, value, selected, onSelect, title, badge, desc, children }) => h("label", {
			key: value,
			className: "cpm-radio-card" + (selected ? " is-selected" : ""),
			onClick: onSelect,
		},
			h("input", {
				className: "cpm-sr-only",
				type: "radio",
				name: groupName,
				value,
				checked: selected,
				onChange: onSelect,
			}),
			h("div", { className: "cpm-custom-radio" + (selected ? " checked" : ""), "aria-hidden": "true" },
				h("div", { className: "cpm-custom-radio-inner" }),
			),
			h("div", { className: "cpm-radio-card-content" },
				h("div", { className: "cpm-radio-card-header" },
					h("div", { className: "cpm-radio-card-title" }, title),
					badge || null,
				),
				desc && h("div", { className: "cpm-radio-card-desc" }, desc),
				children || null,
			),
		);

		// A dedicated class: .cpm-preview-header is already the hover card's
		// layout row, and reusing it collapsed the title into two lines.
		const previewHeader = (preview, kind, hintOverride) => {
			const meta = PREVIEW_TITLES[kind] || PREVIEW_TITLES.plugin;
			return h("div", { className: "cpm-source-header cpm-detect-header", key: "header" },
				h("div", { className: "cpm-source-header-title", id: "cpm-dialog-title" }, meta.title),
				h("div", { className: "cpm-detect-hint" }, hintOverride || meta.hint),
			);
		};

		// The well only exists for a collection that can actually overflow; a
		// single plugin is shown as itself, with no frame around a frame. The
		// list carries the fade, reusing the mask-top / mask-bottom / mask-both
		// classes the rest of the plugin already uses.
		const [wellMask, setWellMask] = useState("");
		const listRef = useRef(null);
		const syncWellMask = (el) => {
			if (!el) return;
			// The fade is 24px tall, so a shorter overflow cannot be faded without
			// swallowing the last row: treat it as no scroll at all.
			const max = el.scrollHeight - el.clientHeight;
			if (max < 24) { setWellMask(""); return; }
			const up = el.scrollTop > 3;
			const down = el.scrollTop < max - 3;
			setWellMask(up && down ? " mask-both" : down ? " mask-bottom" : up ? " mask-top" : "");
		};
		const previewItem = (p, flag, muted) => h("li", { className: "cpm-detect-row", key: p.name },
			h(PluginIcon, { plugin: p, isDark }),
			h("div", { className: "cpm-detect-body" },
				h("div", { className: "cpm-detect-name-row" },
					h("div", { className: "cpm-detect-name" }, p.displayName || p.name),
					flag && h("span", { className: "cpm-detect-flag" + (muted ? " cpm-detect-flag-muted" : "") }, flag),
				),
				h("div", { className: "cpm-detect-desc" }, p.description || "未提供描述"),
			),
		);
		const previewCount = (items, noun) => `${items.length} 个${noun}`;
		const previewMeta = (p) => {
			const pills = [
				p.skillsCount > 0 && `${p.skillsCount} 个技能`,
				p.agentsCount > 0 && `${p.agentsCount} 个智能体`,
				p.author && `by ${p.author}`,
			].filter(Boolean);
			return pills.length ? h("div", { className: "cpm-detect-meta" }, pills.map((t) => h("span", { key: t }, t))) : null;
		};
		// A single item has nothing to scroll, so it drops the summary row and the
		// frame entirely: one card, no nesting.
		const previewSingle = (p, flag, muted) => h("div", { className: "cpm-detect-single", key: "single" },
			h(PluginIcon, { plugin: p, isDark }),
			h("div", { className: "cpm-detect-body" },
				h("div", { className: "cpm-detect-name-row" },
					h("div", { className: "cpm-detect-name" }, p.displayName || p.name),
					flag && h("span", { className: "cpm-detect-flag" + (muted ? " cpm-detect-flag-muted" : "") }, flag),
				),
				h("div", { className: "cpm-detect-desc" }, p.description || "未提供描述"),
				previewMeta(p),
			),
		);
		// One renderer for every preview body: the marketplace, a skill pack and a
		// plugin folder differ only in nouns and in what each row calls a flag.
		const previewBody = (preview, { noun, source, ariaLabel, flagOf, muted = false }) => {
			const rows = preview.plugins || [];
			// An empty package has nothing to show as a card: say so instead of
			// rendering a blank one and calling it "1".
			if (!rows.length) return h("div", { className: "cpm-detect-well", key: "well" },
				h("div", { className: "cpm-detect-summary", key: "summary" },
					h("span", { className: "cpm-detect-count" }, previewCount(rows, noun)),
					h("span", { className: "cpm-detect-sep" }),
					h("span", { className: "cpm-detect-source" }, preview.uploadName || source),
				),
				h("div", { className: "cpm-detect-empty", key: "empty" }, `未识别到任何${noun}`));
			if (rows.length === 1) return previewSingle(preview.plugin, flagOf(preview.plugin), muted);
			return h("div", { className: "cpm-detect-well", key: "well" },
				h("div", { className: "cpm-detect-summary", key: "summary" },
					h("span", { className: "cpm-detect-count" }, previewCount(rows, noun)),
					h("span", { className: "cpm-detect-sep" }),
					h("span", { className: "cpm-detect-source" }, preview.uploadName || source),
				),
				h("ul", {
					className: "cpm-detect-list" + wellMask, key: "list", tabIndex: 0, role: "region",
					"aria-label": ariaLabel, ref: listRef, onScroll: (e) => syncWellMask(e.currentTarget),
				}, rows.map((p) => previewItem(p, flagOf(p), muted))),
			);
		};

		// A fresh preview mounts at the top, and may already overflow: measure once
		// so a list that was never scrolled still shows the fade.
		useEffect(() => {
			setWellMask("");
			syncWellMask(listRef.current);
		}, [phase, localPreview?.kind, localPreview?.plugins?.length]);


		const handleInspectLocal = async (rawPath) => {
			if (busyRef.current) {
				showToast("正在解析中", "请等待当前解析完成后再操作", { restart: false });
				return;
			}
			const clean = String(rawPath || "").trim();
			if (!clean) return;
			const payload = { path: clean };
			const baseName = clean.split(/[\\/]/).pop() || clean;
			setBusy(true);
			setUploadProgress(null);
			try {
				const res = await api("/plugins/local/inspect", {
					method: "POST",
					body: JSON.stringify(payload)
				}, (evt) => {
					if (unmountedRef.current) return;
					setUploadProgress((prev) => ({
						...(prev || {}),
						stage: evt.stage || "extracting",
						percent: Math.max(prev?.percent || 0, Math.min(99, Number(evt.percent) || 0)),
						detail: evt.detail || prev?.detail || "",
						filename: baseName,
					}));
				});
				if (unmountedRef.current) return;
				if (!res.ok) {
					showToast("无法解析导入内容", res.error || "请选择含 SKILL.md 的技能、Claude/Codex 插件或插件市场", { restart: false });
					return;
				}
				await settleInspect(res, payload);
			} catch (e) {
				if (unmountedRef.current) return;
				showToast("不符合规范，不可以上传", cleanError(e), { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setUploadProgress(null);
				}
			}
		};

		const fileToBase64 = (file) => new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => {
				const result = String(reader.result || "");
				resolve(result.slice(result.indexOf(",") + 1));
			};
			reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
			reader.readAsDataURL(file);
		});

		// Decide where an inspected upload goes. A plain plugin joins the local
		// tab, which was named on its very first upload — asking again would let
		// a second tab appear beside the first one. A marketplace keeps its own
		// tab and therefore keeps asking, seeded with the manifest's name.
		const settleInspect = async (res, payload) => {
			const kind = res.kind;
			if (kind === "skills") {
				setLocalPreview({ plugin: res.plugin, plugins: res.plugins, payload, kind, uploadName: uploadLabel(payload), takenSkillNames: res.takenSkillNames || [] });
				setPhase("local-preview");
				return;
			}
			if (kind === "marketplace") {
				setSuggested(res.suggestedName || "");
				setMode("suggest");
				setCustomName("");
				if (res.exists) {
					// A same-named market is already here: confirm the overwrite.
					setLocalDuplicate({ plugin: res.plugin, plugins: res.plugins, existingVersion: res.existingVersion, existingUpdatedAt: res.existingUpdatedAt, payload, kind });
					setPhase("local-duplicate");
					return;
				}
				setLocalPreview({
					plugin: res.plugin,
					plugins: res.plugins,
					payload,
					kind,
					uploadName: uploadLabel(payload),
					localTabName: res.localTabName || "",
					localConflicts: res.localConflicts || [],
				});
				setPhase("local-preview");
				return;
			}
			// Every upload is shown before it is imported, including one that lands
			// in an already-named local tab: the preview is the only chance to see
			// what was recognised. No sourceName is sent for these, so the tab keeps
			// the name it was born with.
			if (res.exists) {
				setLocalDuplicate({
					plugin: res.plugin,
					plugins: res.plugins,
					existingVersion: res.existingVersion,
					existingUpdatedAt: res.existingUpdatedAt,
					localTabName: res.localTabName || "",
					payload,
					kind,
				});
				setPhase("local-duplicate");
			} else {
				setLocalPreview({ plugin: res.plugin, plugins: res.plugins, payload, kind, uploadName: uploadLabel(payload), localTabName: res.localTabName });
				setPhase("local-preview");
			}
		};

		const inspectArchiveStream = (file) => new Promise((resolve, reject) => {
			const xhr = new XMLHttpRequest();
			activeXhrRef.current = xhr;
			xhr.open("POST", "/universal-plugin-hub/api/plugins/local/inspect?filename=" + encodeURIComponent(file.name || "plugin.zip"), true);
			xhr.setRequestHeader("Content-Type", "application/octet-stream");
			xhr.setRequestHeader("Accept", "application/x-ndjson");
			xhr.timeout = 0;

			let parsedOffset = 0;
			let streamResult = null;
			let hasStreamResult = false;
			let streamError = null;

			const consumeStreamChunks = (flushAll = false) => {
				const text = String(xhr.responseText || "");
				if (text.length <= parsedOffset) return;
				let end = text.length;
				if (!flushAll) {
					const lastNl = text.lastIndexOf("\n");
					if (lastNl < parsedOffset) return;
					end = lastNl + 1;
				}
				const chunk = text.slice(parsedOffset, end);
				parsedOffset = end;
				for (const rawLine of chunk.split("\n")) {
					const line = rawLine.trim();
					if (!line) continue;
					let msg;
					try { msg = JSON.parse(line); } catch { continue; }
					if (!msg || typeof msg !== "object") continue;
					if (msg.type === "progress") {
						const pct = Math.min(99, Math.max(0, Number(msg.percent) || 0));
						setUploadProgress((prev) => ({
							...(prev || {}),
							stage: msg.stage || "extracting",
							percent: Math.max(prev?.percent || 0, pct),
							detail: msg.detail || prev?.detail || "",
							extracted: msg.extracted,
							totalEntries: msg.totalEntries,
							filename: file.name,
						}));
					} else if (msg.type === "result") {
						streamResult = msg.data;
						hasStreamResult = true;
						setUploadProgress((prev) => ({
							...(prev || {}),
							stage: "finalizing",
							percent: 100,
							detail: "解析完成",
							filename: file.name,
						}));
					} else if (msg.type === "error") {
						const err = new Error(msg.error || "解析失败");
						err.status = msg.status || 500;
						streamError = err;
					}
				}
			};

			if (xhr.upload) {
				xhr.upload.onprogress = (ev) => {
					if (unmountedRef.current) return;
					const total = ev.lengthComputable && ev.total > 0 ? ev.total : (file.size || 0);
					const loaded = total > 0 ? Math.min(ev.loaded, total) : ev.loaded;
					const doneUpload = total > 0 && loaded >= total;
					const percent = total > 0 ? Math.min(30, Math.round((loaded / total) * 30)) : 0;
					setUploadProgress((prev) => ({
						...(prev || {}),
						stage: doneUpload ? (prev?.stage && prev.stage !== "uploading" ? prev.stage : "extracting") : "uploading",
						loaded,
						total,
						percent: doneUpload ? Math.max(prev?.percent || 0, 30) : Math.max(prev?.percent || 0, percent),
						detail: doneUpload ? (prev?.detail || "上传完成，正在解压档案…") : undefined,
						filename: file.name,
					}));
				};
				xhr.upload.onload = () => {
					if (unmountedRef.current) return;
					setUploadProgress((prev) => ({
						...(prev || {}),
						stage: prev?.stage && prev.stage !== "uploading" ? prev.stage : "extracting",
						loaded: file.size || prev?.total || 0,
						total: file.size || prev?.total || 0,
						percent: Math.max(prev?.percent || 0, 30),
						detail: prev?.detail || "上传完成，正在解压档案…",
						filename: file.name,
					}));
				};
			}
			xhr.onprogress = () => {
				if (unmountedRef.current) return;
				consumeStreamChunks(false);
			};
			const clearXhr = () => {
				if (activeXhrRef.current === xhr) activeXhrRef.current = null;
			};
			xhr.onload = () => {
				clearXhr();
				consumeStreamChunks(true);
				if (streamError) {
					reject(streamError);
					return;
				}
				if (hasStreamResult) {
					if (xhr.status >= 200 && xhr.status < 300) {
						resolve(streamResult || {});
						return;
					}
					const err = new Error((streamResult && streamResult.error) || `HTTP ${xhr.status}`);
					err.status = xhr.status;
					reject(err);
					return;
				}
				let body = null;
				try { body = JSON.parse(xhr.responseText || "null"); } catch {}
				if (xhr.status >= 200 && xhr.status < 300) {
					resolve(body || {});
					return;
				}
				const err = new Error((body && body.error) || `HTTP ${xhr.status}`);
				err.status = xhr.status;
				reject(err);
			};
			xhr.onerror = () => {
				clearXhr();
				reject(new Error("上传连接中断，请检查网络或服务状态后重试"));
			};
			xhr.onabort = () => {
				clearXhr();
				reject(new Error("上传已取消"));
			};
			xhr.send(file);
		});

		const handleInspectLocalUpload = async (file) => {
			if (busyRef.current) {
				showToast("正在解析中", "请等待当前解析完成后再操作", { restart: false });
				return;
			}
			if (!/\.(zip|tgz|tar\.gz)$/i.test(file.name) && !/^skill\.md$/i.test(file.name)) {
				showToast("不支持的文件格式", "请选择 .zip、.tgz、.tar.gz 或 SKILL.md", { restart: false });
				return;
			}
			if (file.size > MAX_UPLOAD_BYTES) {
				showToast("超出 500MB 上限", `文件「${file.name}」（${formatUploadBytes(file.size)}）超出 500MB 上限，无法上传`, { restart: false, duration: 4500 });
				return;
			}
			setBusy(true);
			setUploadProgress({ stage: "uploading", loaded: 0, total: file.size || 0, percent: 0, filename: file.name });
			try {
				let res;
				let payload;
				if (typeof XMLHttpRequest === "function") {
					res = await inspectArchiveStream(file);
					payload = res.uploadId ? { uploadId: res.uploadId, filename: file.name } : { filename: file.name };
				} else {
					const data = await fileToBase64(file);
					if (unmountedRef.current) return;
					setUploadProgress((prev) => ({
						stage: "extracting",
						loaded: file.size || prev?.total || 0,
						total: file.size || prev?.total || 0,
						percent: 30,
						detail: "上传完成，正在解压档案…",
						filename: file.name,
					}));
					payload = { data, filename: file.name };
					res = await api("/plugins/local/inspect", {
						method: "POST",
						body: JSON.stringify(payload)
					}, (evt) => {
						if (unmountedRef.current) return;
						const pct = Math.min(99, Math.max(30, Number(evt?.percent) || 30));
						setUploadProgress((prev) => ({
							...(prev || {}),
							stage: evt.stage || "extracting",
							percent: Math.max(prev?.percent || 0, pct),
							detail: evt.detail || prev?.detail || "",
							filename: file.name,
						}));
					});
					if (res?.uploadId) payload = { uploadId: res.uploadId, filename: file.name };
				}
				if (unmountedRef.current) {
					if (res?.uploadId) discardStagedUpload(res.uploadId);
					return;
				}
				if (!res.ok) {
					showToast("无法解析导入内容", res.error || "请选择含 SKILL.md 的技能、Claude/Codex 插件或插件市场", { restart: false });
					return;
				}
				if (res.uploadId) {
					if (stagedUploadIdRef.current && stagedUploadIdRef.current !== res.uploadId) {
						discardStagedUpload(stagedUploadIdRef.current);
					}
					stagedUploadIdRef.current = res.uploadId;
				}
				await settleInspect(res, payload);
			} catch (e) {
				if (unmountedRef.current) return;
				const msg = cleanError(e);
				if (e?.status === 413 || /超出\s*500\s*MB/i.test(msg)) {
					showToast("超出 500MB 上限", `文件「${file.name}」${file.size > 0 ? `（${formatUploadBytes(file.size)}）` : ""}超出 500MB 上限，无法上传`, { restart: false, duration: 4500 });
					return;
				}
				showToast("不符合规范，不可以上传", msg, { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setUploadProgress(null);
				}
			}
		};

		async function handleImportLocal(payload, overwrite, sourceName, kindOverride, overwriteNames, targetOverride) {
			if (busyRef.current) return;
			setBusy(true);
			setImportProgress(null);
			try {
				// A pure skill package must not go through the plugin pipeline:
				// it belongs in the Skills tab as a directly managed skill.
				// The duplicate branch never sets localPreview, so it passes its
				// own kind: overwriting must reach the same endpoint as the first
				// import, not the plugin pipeline.
				const kind = kindOverride || (localPreview && localPreview.kind);
				const isSkillPackage = kind === "skills";
				const isMarketplace = kind === "marketplace";
				// A skill collection names the members it agreed to replace, so
				// uploading a pack does not silently take over the others.
				const res = await api(isSkillPackage ? "/skills/import" : isMarketplace ? "/marketplaces/import" : "/plugins/local/import", {
					method: "POST",
					body: JSON.stringify(isSkillPackage
						? { ...payload, overwrite, ...(overwriteNames?.length ? { overwriteNames } : {}) }
						: { ...payload, overwrite, sourceName, ...(targetOverride ? { target: targetOverride } : {}) })
				}, (evt) => {
					if (unmountedRef.current) return;
					setImportProgress((prev) => ({
						stage: evt.stage || "copying",
						percent: Math.max(prev?.percent || 0, Math.min(99, Number(evt.percent) || 0)),
						detail: evt.detail || prev?.detail || "",
					}));
				});
				if (payload?.uploadId && payload.uploadId === stagedUploadIdRef.current) {
					stagedUploadIdRef.current = null;
				}
				if (res.kind === "marketplace") {
					const mergedIntoLocal = res.target === "local" || targetOverride === "local";
					const sourceId = res.sourceId || (mergedIntoLocal ? "local" : undefined);
					setImportProgress({ stage: "artwork", percent: 98, detail: "正在准备插件图标…" });
					const openingArtwork = await loadCatalogOpeningArtwork(sourceId, isDark);
					if (unmountedRef.current) return;
					const tabLabel = res.source?.name || localPreview?.localTabName || localDuplicate?.localTabName || localName;
					showToast(
						mergedIntoLocal ? "插件已加入本地标签" : "插件市场已添加",
						mergedIntoLocal ? `「${tabLabel}」已导入 ${res.plugins?.length || 1} 个插件` : `「${tabLabel}」已作为独立标签页加入`,
						{ restart: false },
					);
					await onAdded(sourceId, undefined, { ...res, openingArtwork });
					if (unmountedRef.current) return;
					setUrl("");
					setPhase(initialPhase || "url");
					setLocalPreview(null);
					setLocalDuplicate(null);
					return;
				}
				if (res.kind === "skills") {
					const count = res.skills?.length || 1;
					showToast("Skill 已导入", count > 1 ? `${count} 个 Skill 已加入 Skills 标签页` : `「${res.skills?.[0]?.name || ""}」已加入 Skills 标签页`, { restart: false });
					await onAdded("skills-local");
					if (unmountedRef.current) return;
					setUrl("");
					setPhase(initialPhase || "url");
					setLocalPreview(null);
					setLocalDuplicate(null);
					return;
				}
				showToast("导入成功", res.plugins?.length > 1 ? `成功导入 ${res.plugins.length} 项插件 / Skills` : `成功导入「${res.plugin.displayName || res.plugin.name}」`, { restart: false });
				await onAdded("local", true);
				if (unmountedRef.current) return;
				setUrl("");
				setPhase(initialPhase || "url");
				setLocalPreview(null);
				setLocalDuplicate(null);
			} catch (e) {
				if (unmountedRef.current) return;
				const msg = cleanError(e);
				if (e?.status === 410 || /上传缓存已过期/.test(msg)) {
					if (payload?.uploadId && payload.uploadId === stagedUploadIdRef.current) {
						stagedUploadIdRef.current = null;
					}
					setLocalPreview(null);
					setLocalDuplicate(null);
					setPhase(initialPhase || "url");
					showToast("上传缓存已过期", "请重新选择文件上传", { restart: false });
					return;
				}
				showToast("添加本地插件失败", msg, { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setImportProgress(null);
				}
			}
		}

		const extractRepoLabel = (raw) => {
			if (!raw) return "";
			let s = String(raw).trim().replace(/^['"]|['"]$/g, "");
			const sshMatch = s.match(/^git@[^:]+:([^/]+)\/(.+?)(\.git)?$/);
			if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
			const httpMatch = s.match(/^https?:\/\/[^/]+\/([^/]+)\/([^/]+?)(\.git)?$/i);
			if (httpMatch) return `${httpMatch[1]}/${httpMatch[2]}`;
			const shortMatch = s.match(/^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+?)(\.git)?$/);
			if (shortMatch) return `${shortMatch[1]}/${shortMatch[2]}`;
			return s.replace(/^https?:\/\//i, "").replace(/\.git$/i, "");
		};

		const cleanError = (err) => {
			if (!err) return "操作失败";
			let msg = String(err.message || err).replace(/^Error:\s*/i, "").trim();
			if (msg.length > 50) msg = msg.slice(0, 48) + "…";
			return msg;
		};

		const ensure = async (input) => {
			if (busyRef.current) return;
			const raw = (typeof input === "string" ? input : url).trim();
			if (!raw) {
				showToast("请输入地址或上传文件", "支持 Claude / Codex 仓库、插件 / Skills 文件夹及压缩包", { restart: false });
				return;
			}
			if (isLocalPath(raw)) {
				await handleInspectLocal(raw);
				return;
			}
			setBusy(true);
			try {
				const body = await api("/sources/ensure", {
					method: "POST",
					headers: { "X-UPH-Catalog-View": "compact" },
					body: JSON.stringify({ url: raw }),
				});
				if (unmountedRef.current) return;
				const finalRepoLabel = body.repoLabel || extractRepoLabel(raw);
				setRepoLabel(finalRepoLabel);
				setSuggested(body.suggestedName || finalRepoLabel.split("/").pop() || "Custom");
				setCustomName("");
				setMode("suggest");
				setNormalizedUrl(body.normalizedUrl || raw);
				setPluginCount(body.pluginCount || 0);
				setPhase("name");
			} catch (e) {
				if (unmountedRef.current) return;
				showToast("校验失败", cleanError(e), { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setImportProgress(null);
				}
			}
		};

		const confirm = async () => {
			if (busyRef.current) return;
			const name = mode === "custom" ? customName.trim() : suggested;
			if (!name) {
				showToast("名称不能为空", "请输入或选择分类标签名", { restart: false });
				return;
			}
			setBusy(true);
			try {
				const res = await api("/sources", {
					method: "POST",
					headers: { "X-UPH-Catalog-View": "compact" },
					body: JSON.stringify({ url: normalizedUrl || url.trim(), name }),
				});
				const openingArtwork = await loadCatalogOpeningArtwork(res.source?.id, isDark);
				if (unmountedRef.current) return;
				const count = res.pluginCount !== undefined ? res.pluginCount : pluginCount;
				showToast("插件源已添加", `分类「${name}」已创建，成功导入 ${count} 个插件`, { restart: false });
				await onAdded(res.source?.id, false, { ...res, openingArtwork });
			} catch (e) {
				if (unmountedRef.current) return;
				showToast("添加源失败", cleanError(e), { restart: false });
			} finally {
				if (!unmountedRef.current) {
					setBusy(false);
					setImportProgress(null);
				}
			}
		};

		const urlBusyLabel = isLocalPath(url) ? "正在解析…" : "正在安装…";
		const inlineBusyProgress = () => {
			if (!busy) return null;
			const hasDet = importProgress && typeof importProgress.percent === "number";
			return h("div", { className: "cpm-upload-inline-progress", key: "imp-prog" },
				hasDet && h("div", { className: "cpm-upload-progress-meta" },
					h("span", null, importProgress.detail || "正在导入文件…"),
					h("span", null, `${importProgress.percent}%`),
				),
				hasDet
					? h("progress", { className: "cpm-upload-progress", max: 100, value: importProgress.percent, "aria-label": "正在导入插件" })
					: h("progress", { className: "cpm-upload-progress", "aria-label": "正在导入插件" }),
				!hasDet && h("div", { className: "cpm-upload-status", role: "status", "aria-live": "polite", style: { marginTop: 0 } }, "正在导入文件，请勿关闭弹窗…"),
			);
		};

		return h("div", { className: "cpm-dialog" },
			h("div", {
				role: "dialog",
				"aria-modal": "true",
				"aria-labelledby": "cpm-dialog-title",
				className: "cpm-dialog-box cpm-source-dialog-box" + (phase === "upload" ? " cpm-upload-dialog" : "") + (isDragging ? " is-dragging" : ""),
				style: { position: "relative" },
				onClick: (e) => e.stopPropagation(),
				onDragEnter: (e) => {
					e.preventDefault();
					e.stopPropagation?.();
					if (phase === "upload" && !busyRef.current && !isDragging) setIsDragging(true);
				},
				onDragOver: (e) => {
					e.preventDefault();
					e.stopPropagation?.();
					try { if (e.dataTransfer) e.dataTransfer.dropEffect = phase === "upload" && !busyRef.current ? "copy" : "none"; } catch {}
					if (phase === "upload" && !busyRef.current && !isDragging) setIsDragging(true);
				},
				onDragLeave: (e) => {
					const target = e.currentTarget;
					if (target && e.relatedTarget && typeof target.contains === "function" && target.contains(e.relatedTarget)) {
						return;
					}
					// Chromium on Windows occasionally fires spurious dragleave(relatedTarget=null)
					// over nested drag ghosts while the pointer stays inside the dialog bounds.
					if (
						e.relatedTarget == null
						&& target
						&& typeof target.getBoundingClientRect === "function"
						&& typeof e.clientX === "number"
						&& typeof e.clientY === "number"
						&& (e.clientX !== 0 || e.clientY !== 0)
					) {
						const rect = target.getBoundingClientRect();
						if (
							rect && rect.width > 0 && rect.height > 0
							&& e.clientX > rect.left && e.clientX < rect.right
							&& e.clientY > rect.top && e.clientY < rect.bottom
						) {
							return;
						}
					}
					setIsDragging(false);
				},
				onDrop: (e) => {
					e.preventDefault();
					e.stopPropagation?.();
					setIsDragging(false);
					if (phase !== "upload" || busyRef.current) return;
					const file = e.dataTransfer?.files?.[0];
					const text = e.dataTransfer?.getData("text/plain")?.trim();
					const dropPath = file?.path || text;
					if (!dropPath && file && (/\.(zip|tgz|tar\.gz)$/i.test(file.name) || /^skill\.md$/i.test(file.name))) {
						// Web drop: no filesystem path available — upload the zip content instead.
						handleInspectLocalUpload(file);
					} else if (!dropPath && file) {
						showToast("无法读取拖入内容", "浏览器环境拿不到文件夹路径，请改为拖入 .zip 压缩包", { restart: false });
					} else if (dropPath) {
						if (/^https?:\/\//i.test(dropPath)) ensure(dropPath); else handleInspectLocal(dropPath);
					}
				},
			},
				phase === "upload" && [
					h("div", { className: "cpm-upload-header", key: "header" },
						h("h2", { className: "cpm-dialog-title", id: "cpm-dialog-title" }, "上传插件 / Skills"),
						h("p", { className: "cpm-upload-subtitle" }, "自动识别本地插件与独立 Skills"),
					),
					h("button", {
						className: "cpm-dropzone" + (busy ? " is-busy" : ""),
						type: "button",
						key: "dz",
						autoFocus: true,
						disabled: busy,
						"aria-busy": busy ? "true" : undefined,
						onClick: () => uploadInputRef.current && uploadInputRef.current.click(),
					},
						h("span", { className: "cpm-dropzone-icon", "aria-hidden": "true" },
							busy ? h("span", { className: "cpm-spin-ring", style: { width: 18, height: 18, borderWidth: 2 } }) : h(UploadDropIcon)
						),
						h("span", { className: "cpm-dropzone-title" }, busy
							? (uploadProgress?.stage === "uploading"
								? "正在流式上传文件…"
								: uploadProgress?.stage === "extracting"
									? "正在解压档案…"
									: (uploadProgress?.stage === "analyzing" || uploadProgress?.stage === "finalizing" || uploadProgress?.stage === "parsing")
										? "正在解析插件内容…"
										: "正在解压并解析文件…")
							: "拖入插件 / Skills，或点击上传"),
						busy
							? h("span", { className: "cpm-upload-progress-wrap" },
								h("span", { className: "cpm-upload-progress-meta" },
									h("span", null, uploadProgress?.stage === "uploading" && uploadProgress.total > 0
										? `${formatUploadBytes(uploadProgress.loaded)} / ${formatUploadBytes(uploadProgress.total)}`
										: (uploadProgress?.detail || uploadProgress?.filename || "正在校验本地路径与清单")),
									h("span", null, (typeof uploadProgress?.percent === "number" && (uploadProgress.total > 0 || uploadProgress.stage !== "uploading"))
										? `${uploadProgress.percent}%`
										: "请勿关闭弹窗"),
								),
								(typeof uploadProgress?.percent === "number" && (uploadProgress.total > 0 || uploadProgress.stage !== "uploading"))
									? h("progress", {
										className: "cpm-upload-progress",
										max: 100,
										value: uploadProgress.percent,
										"aria-label": uploadProgress?.stage === "uploading" ? "文件上传进度" : "文件解压与解析进度",
									})
									: h("progress", {
										className: "cpm-upload-progress",
										"aria-label": "正在解压与识别文件内容",
									}),
							)
							: h("span", { className: "cpm-dropzone-formats" },
								[".zip", ".tgz", ".tar.gz", "SKILL.md"].map((fmt) => h("span", { className: "cpm-dropzone-format", key: fmt }, fmt)),
							),
					),
					h("input", {
						key: "file",
						ref: uploadInputRef,
						type: "file",
						accept: ".zip,.tgz,.tar.gz,.md",
						"aria-label": "选择插件、市场或 Skills 文件",
						style: { display: "none" },
						onChange: (e) => {
							const f = e.target.files && e.target.files[0];
							if (f) handleInspectLocalUpload(f);
							e.target.value = "";
						},
					}),
					busy && h("div", { className: "cpm-upload-status", role: "status", "aria-live": "polite", key: "status" },
						uploadProgress?.stage === "uploading"
							? `正在上传${uploadProgress?.filename ? `「${uploadProgress.filename}」` : "文件"}，上传与解析完成前无法关闭…`
							: (uploadProgress?.stage === "extracting" || uploadProgress?.stage === "analyzing" || uploadProgress?.stage === "finalizing" || uploadProgress?.stage === "parsing")
								? (uploadProgress.detail ? `${uploadProgress.detail}，请勿关闭弹窗…` : "正在解压并识别插件内容，请勿关闭弹窗…")
								: "正在读取并解析本地内容，完成前无法关闭…"
					),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: onCancel }, "取消"),
					),
					h("div", {
						key: "drag-overlay",
						className: "cpm-source-drag-overlay" + (isDragging ? " is-visible" : ""),
						"aria-hidden": isDragging ? undefined : "true",
					}),
					h("div", {
						key: "drag-content",
						className: "cpm-source-drag-content" + (isDragging ? " is-visible" : ""),
						"aria-hidden": isDragging ? undefined : "true",
					},
						h("span", { className: "cpm-dropzone-icon", "aria-hidden": "true" }, h(UploadDropIcon)),
						h("div", { className: "cpm-source-drag-title" }, "释放以解析插件 / Skills"),
					),
				],
				phase === "url" && [
					h("div", { className: "cpm-dialog-title", id: "cpm-dialog-title", key: "title" }, "添加插件市场"),
					h("div", { className: "cpm-field", key: "f" },
						h("label", { htmlFor: "cpm-source-url", style: { marginBottom: 6, display: "block" } }, "Git 仓库地址（Claude / Codex 市场或插件）"),
						h("div", { className: "cpm-input-wrap" },
							h("input", {
								id: "cpm-source-url",
								className: "cpm-input",
								type: "text",
								autoComplete: "off",
								spellCheck: false,
								placeholder: "输入 Git 地址，如 https://github.com/... 或 owner/repo",
								value: url,
								onChange: (e) => setUrl(e.target.value),
								onKeyDown: (e) => {
									if (e.key === "Enter" && !busy && url.trim()) ensure();
								},
								autoFocus: true,
							}),
							h(ClearBtn, { value: url, onClear: () => setUrl("") }),
						),
					),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", disabled: busy, onClick: onCancel }, "取消"),
						h("button", { className: "cpm-btn cpm-btn-primary", disabled: busy || !url.trim(), onClick: ensure }, busy ? urlBusyLabel : "下一步"),
					),
				],
				phase === "local-preview" && localPreview && localPreview.kind === "marketplace" && [
					previewHeader(
						localPreview,
						"marketplace",
						mode === "local" && localPreview.localTabName
							? `检测到 marketplace 清单，将直接合并到「${localPreview.localTabName}」标签页`
							: undefined,
					),
					previewBody(localPreview, {
						noun: "插件",
						source: mode === "local" && localPreview.localTabName ? `加入「${localPreview.localTabName}」` : "导入后可逐个安装",
						ariaLabel: "市场中识别到的插件",
						muted: true,
						flagOf: (p) => formatVersionBadge(p.version),
					}),
					h("fieldset", { className: "cpm-radio-fieldset", key: "group" },
						h("legend", { className: "cpm-source-prompt-label" },
							localPreview.localTabName ? "选择该市场插件的添加方式" : "为这个市场起一个分类标签名",
						),
						h("div", { className: "cpm-radio-group" },
							localPreview.localTabName && renderChoiceCard({
								groupName: "cpm-market-mode",
								value: "local",
								selected: mode === "local",
								onSelect: () => setMode("local"),
								title: "加入本地插件标签",
								badge: localPreview.localConflicts?.length > 0 && h(
									"span",
									{ className: "cpm-conflict-pill" },
									`${localPreview.localConflicts.length} 项同名冲突`,
								),
								desc: ["直接合并到已有标签：", h("span", { className: "cpm-tag-preview", key: "tag" }, localPreview.localTabName)],
							}),
							renderChoiceCard({
								groupName: "cpm-market-mode",
								value: "suggest",
								selected: mode === "suggest",
								onSelect: () => setMode("suggest"),
								title: "使用推荐市场名",
								desc: [
									"分类标签名：",
									// Only the market's own name: falling back to the local
									// tab's label would show a name the server rejects as taken.
									h("span", { className: "cpm-tag-preview", key: "tag" }, suggested || "（未提供，请自行命名）"),
								],
							}),
							renderChoiceCard({
								groupName: "cpm-market-mode",
								value: "custom",
								selected: mode === "custom",
								onSelect: () => { setMode("custom"); if (customInputRef.current) customInputRef.current.focus(); },
								title: "我自己命名",
								desc: "自定义简短易记的分类导航标签名：",
								children: h("div", { className: "cpm-input-wrap" },
									h("input", {
										ref: customInputRef,
										className: "cpm-input cpm-source-custom-input",
										value: customName,
										autoComplete: "off",
										placeholder: "输入自定义标签名",
										onChange: (e) => { setCustomName(e.target.value); setMode("custom"); },
										onFocus: () => setMode("custom"),
										onClick: (e) => e.stopPropagation(),
									}),
									h(ClearBtn, { value: customName, onClear: () => setCustomName("") }),
								),
							}),
						),
					),
					inlineBusyProgress(),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: () => { discardStagedUpload(localPreview?.payload?.uploadId); setLocalPreview(null); setPhase(initialPhase || "url"); } }, "返回"),
						h("button", {
							className: "cpm-btn cpm-btn-primary",
							disabled: busy || (mode === "custom" ? !customName.trim() : mode === "suggest" ? !suggested : false),
							onClick: () => {
								if (mode === "local") {
									const conflicts = localPreview.localConflicts || [];
									if (conflicts.length > 0) {
										const lead = conflicts[0];
										const matchedPlugin = (localPreview.plugins || []).find((p) => p.name === lead.name) || localPreview.plugin;
										setLocalDuplicate({
											plugin: {
												...matchedPlugin,
												name: lead.name,
												displayName: lead.displayName || matchedPlugin?.displayName || lead.name,
												version: lead.newVersion ?? matchedPlugin?.version,
											},
											plugins: localPreview.plugins,
											conflicts,
											existingVersion: lead.existingVersion,
											existingUpdatedAt: lead.existingUpdatedAt,
											localTabName: localPreview.localTabName,
											target: "local",
											payload: localPreview.payload,
											kind: "marketplace",
										});
										setLocalPreview(null);
										setPhase("local-duplicate");
										return;
									}
									handleImportLocal(localPreview.payload, false, undefined, "marketplace", undefined, "local");
									return;
								}
								handleImportLocal(localPreview.payload, false, mode === "custom" ? customName.trim() : suggested, "marketplace");
							},
						}, busy ? "正在导入…" : "确认添加"),
					),
				],
				phase === "local-preview" && localPreview && localPreview.kind === "skills" && [
					previewHeader(localPreview, "skills"),
					// One SKILL.md is one skill, so the common upload gets a single card
					// with no frame around a frame. A folder of skills still lists them.
					previewBody(localPreview, {
						noun: "技能", source: "加入 Skills 标签页", ariaLabel: "识别到的技能",
						flagOf: (p) => (localPreview.takenSkillNames?.includes(p.name) ? "同名" : null),
					}),
					// The name already answers to a skill, so DSH would keep using that
					// copy. Overwriting replaces it in the DSH root, which outranks the
					// agents root, so one switch controls one command again.
					localPreview.takenSkillNames?.length && h("div", { className: "cpm-source-prompt-label", key: "prompt", style: { color: "#d97706" } },
						`已存在同名 Skill：${localPreview.takenSkillNames.join("、")}。覆盖后将使用你上传的这份`),
					inlineBusyProgress(),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: () => { discardStagedUpload(localPreview?.payload?.uploadId); setLocalPreview(null); setPhase(initialPhase || "url"); } }, "取消"),
						localPreview.takenSkillNames?.length
							? h("button", {
								className: "cpm-btn cpm-btn-primary",
								disabled: busy,
								onClick: () => handleImportLocal(localPreview.payload, true, undefined, "skills", localPreview.takenSkillNames),
							}, busy ? "正在覆盖…" : "覆盖")
							: h("button", {
								className: "cpm-btn cpm-btn-primary",
								disabled: busy,
								onClick: () => handleImportLocal(localPreview.payload, false, undefined, "skills"),
							}, busy ? "正在导入…" : "确认添加"),
					),
				],
				phase === "local-preview" && localPreview && localPreview.kind !== "marketplace" && localPreview.kind !== "skills" && [
					previewHeader(localPreview, "plugin"),
					// One plugin is shown as that plugin. Only a multi-plugin folder
					// needs the framed, scrollable list.
					previewBody(localPreview, {
						noun: "插件", ariaLabel: "识别到的插件", muted: true,
						source: localPreview.localTabName ? `加入「${localPreview.localTabName}」` : "将新建本地插件标签",
						flagOf: (p) => formatVersionBadge(p.version),
					}),
					localPreview.localTabName
						? null
						: h("fieldset", { className: "cpm-radio-fieldset", key: "group" },
							h("legend", { className: "cpm-source-prompt-label" }, "请选择本地插件分类标签的显示名称："),
							h("div", { className: "cpm-radio-group" },
								renderChoiceCard({
									groupName: "cpm-local-tab-name",
									value: "本地插件",
									selected: localName === "本地插件",
									onSelect: () => setLocalName("本地插件"),
									title: "使用中文名",
									desc: ["分类标签名：", h("span", { className: "cpm-tag-preview", key: "tag" }, "本地插件")],
								}),
								renderChoiceCard({
									groupName: "cpm-local-tab-name",
									value: "Local Plugins",
									selected: localName === "Local Plugins",
									onSelect: () => setLocalName("Local Plugins"),
									title: "使用英文名",
									desc: ["分类标签名：", h("span", { className: "cpm-tag-preview", key: "tag" }, "Local Plugins")],
								}),
							),
						),
					inlineBusyProgress(),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: () => { discardStagedUpload(localPreview?.payload?.uploadId); setLocalPreview(null); setPhase(initialPhase || "url"); } }, "返回"),
						h("button", {
							className: "cpm-btn cpm-btn-primary",
							disabled: busy,
							onClick: () => handleImportLocal(localPreview.payload, false, localPreview.localTabName ? undefined : localName),
						}, busy ? "正在导入…" : "确认添加"),
					),
				],
				phase === "local-duplicate" && localDuplicate && [
					h("div", { className: "cpm-source-header", key: "header" },
						h("h2", { className: "cpm-source-header-title cpm-dup-title", id: "cpm-dialog-title" }, "存在同名插件 / Skills"),
						h("div", { className: "cpm-source-meta-row" },
							h("span", { className: "cpm-source-repo-text" }, localDuplicate.plugin.name),
							localDuplicate.localTabName && h("span", { className: "cpm-source-meta-sep" }, "·"),
							localDuplicate.localTabName && h("span", { className: "cpm-source-count-text" }, `目标标签：${localDuplicate.localTabName}`),
						),
					),
					h("div", { className: "cpm-dup-body", key: "info" },
						localDuplicate.conflicts?.length > 1
							? [
								h("div", { key: "desc", className: "cpm-dup-multi-lead" },
									`已有 ${localDuplicate.conflicts.length} 个同名插件将被新版本覆盖`),
								h("ul", { className: "cpm-local-dup-list", key: "clist" }, localDuplicate.conflicts.map((c) => {
									const oldVer = formatVersionBadge(c.existingVersion) || "未声明";
									const newVer = formatVersionBadge(c.newVersion) || "未声明";
									return h("li", { className: "cpm-local-dup-item", key: c.name },
										h("span", { className: "cpm-local-dup-item-name" }, c.displayName || c.name),
										h("span", { className: "cpm-local-dup-item-vers" },
											h("span", null, oldVer),
											h("span", { "aria-hidden": "true" }, "→"),
											h("span", { className: "cpm-local-dup-item-new" }, newVer),
										),
									);
								})),
							]
							: [
								h("div", { key: "top", className: "cpm-dup-identity" },
									h(PluginIcon, { plugin: localDuplicate.plugin, isDark }),
									h("div", { className: "cpm-dup-name" }, localDuplicate.plugin.displayName || localDuplicate.plugin.name),
								),
								h("div", { className: "cpm-dup-compare", key: "grid" },
									h("div", { className: "cpm-dup-ver-col" },
										h("div", { className: "cpm-dup-ver-label" }, "当前版本"),
										h("div", { className: "cpm-dup-ver-value" }, formatVersionBadge(localDuplicate.existingVersion) || "未声明"),
										h("div", { className: "cpm-dup-ver-sub" }, localDuplicate.existingUpdatedAt ? new Date(localDuplicate.existingUpdatedAt).toLocaleDateString() : "已存在"),
									),
									h("span", { className: "cpm-dup-arrow", "aria-hidden": "true" },
										h("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" },
											h("path", { d: "M5 12h14" }),
											h("path", { d: "M13 6l6 6-6 6" }),
										),
									),
									h("div", { className: "cpm-dup-ver-col" },
										h("div", { className: "cpm-dup-ver-label" }, "新导入版本"),
										h("div", { className: "cpm-dup-ver-value is-new" }, formatVersionBadge(localDuplicate.plugin.version) || "未声明"),
										h("div", { className: "cpm-dup-ver-sub" }, "准备覆盖"),
									),
								),
							],
						!localDuplicate.conflicts?.length && localDuplicate.plugins?.length > 1 && h("ul", { className: "cpm-local-dup-list" }, localDuplicate.plugins.map((p) => h("li", { className: "cpm-local-dup-item", key: p.name }, h("span", { className: "cpm-local-dup-item-name" }, p.displayName || p.name), formatVersionBadge(p.version) && h("span", { className: "cpm-local-dup-item-vers" }, formatVersionBadge(p.version))))),
					),
					inlineBusyProgress(),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", autoFocus: true, disabled: busy, onClick: () => { discardStagedUpload(localDuplicate?.payload?.uploadId); setLocalDuplicate(null); setPhase(initialPhase || "url"); } }, "取消"),
						h("button", {
							className: "cpm-btn cpm-btn-primary",
							disabled: busy,
							onClick: () => handleImportLocal(localDuplicate.payload, true, undefined, localDuplicate.kind, undefined, localDuplicate.target),
						}, busy ? "正在覆盖…" : "覆盖更新"),
					),
				],
				phase === "name" && [
					h("div", { className: "cpm-source-header", key: "header" },
						h("div", { className: "cpm-source-header-title" }, "命名插件源分类标签"),
						h("div", { className: "cpm-source-meta-row" },
							h("div", { className: "cpm-source-live-dot" }),
							h("span", { className: "cpm-source-repo-text" },
								h("svg", { width: 13, height: 13, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round", style: { opacity: 0.75, flexShrink: 0 } },
									h("line", { x1: "6", y1: "3", x2: "6", y2: "15" }),
									h("circle", { cx: "18", cy: "6", r: "3" }),
									h("circle", { cx: "6", cy: "18", r: "3" }),
									h("path", { d: "M18 9a9 9 0 0 1-9 9" })
								),
								repoLabel || "Git Repository"
							),
							h("span", { className: "cpm-source-meta-sep" }, "·"),
							h("span", { className: "cpm-source-count-text" }, `${pluginCount} 个可用插件`)
						),
					),
					h("fieldset", { className: "cpm-radio-fieldset", key: "group" },
						h("legend", { className: "cpm-source-prompt-label" }, "请选择或输入在顶部导航栏中的显示名称："),
						h("div", { className: "cpm-radio-group" },
							renderChoiceCard({
								groupName: "cpm-git-source-name",
								value: "suggest",
								selected: mode === "suggest",
								onSelect: () => setMode("suggest"),
								title: "使用推荐市场名",
								desc: ["分类标签名：", h("span", { className: "cpm-tag-preview", key: "tag" }, suggested)],
							}),
							renderChoiceCard({
								groupName: "cpm-git-source-name",
								value: "custom",
								selected: mode === "custom",
								onSelect: () => { setMode("custom"); if (customInputRef.current) customInputRef.current.focus(); },
								title: "我自己命名",
								desc: "自定义简短易记的分类导航标签名：",
								children: h("div", { className: "cpm-input-wrap" },
									h("input", {
										ref: customInputRef,
										className: "cpm-input cpm-source-custom-input",
										value: customName,
										autoComplete: "off",
										placeholder: "输入自定义标签名",
										onChange: (e) => { setCustomName(e.target.value); setMode("custom"); },
										onFocus: () => setMode("custom"),
										onClick: (e) => e.stopPropagation(),
										onKeyDown: (e) => {
											if (e.key === "Enter" && !e.nativeEvent.isComposing && !busy && customName.trim()) confirm();
										}
									}),
									h(ClearBtn, { value: customName, onClear: () => setCustomName("") }),
								),
							}),
						),
					),
					h("div", { className: "cpm-dialog-actions", key: "a" },
						h("button", { className: "cpm-btn cpm-btn-secondary", type: "button", disabled: busy, onClick: () => setPhase("url") }, "上一步"),
						h("button", { className: "cpm-btn cpm-btn-primary", disabled: busy || (mode === "custom" && !customName.trim()), onClick: confirm }, busy ? "正在准备市场…" : "确认添加"),
					),
				],
			),
		);
	}
