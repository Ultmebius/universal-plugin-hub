	// Only the host scans/validates source files and writes DSH rows. Never keep
	// preview data in Hub state, the tool cache, or local storage. The service
	// writes only the picks (id + digest) understood by the current preview.
	function DshMcpImport({ getImportService, onBack, onDone }) {
		const [state, setState] = useState({ phase: "scanning" });
		const [chosen, setChosen] = useState(new Set());
		const [acknowledged, setAcknowledged] = useState(false);
		const working = useRef(false);
		const revision = useRef(0);
		const scan = async () => {
			const seq = ++revision.current;
			setChosen(new Set());
			setAcknowledged(false);
			setState({ phase: "scanning" });
			try {
				const service = getImportService?.();
				const res = await service?.scanImports();
				if (seq !== revision.current) return;
				if (!res?.ok || !Array.isArray(res.value)) throw new Error();
				const groups = res.value.filter(s => s.kind === "codex" || s.kind === "claude-code").map(s => ({
					title: s.kind === "codex" ? "Codex" : "Claude Code", state: s.state,
					rows: (s.servers || []).map(({ id, name, project, digest, command, disabled, blocked }) => ({
						id, name, digest, command, disabled,
						project: project?.split(/[\\/]/).filter(Boolean).at(-1),
						blocked: blocked?.kind === "name-taken" ? "名称已使用" : blocked || !id || !digest || !name ? "无法导入" : "",
					})),
				}));
				setState({ phase: "preview", groups, service });
			} catch {
				if (seq === revision.current) setState({ phase: "failed" });
			}
		};
		useEffect(() => {
			void scan();
			return () => { revision.current++; };
		}, []);
		const rows = state.groups?.flatMap(group => group.rows) || [];
		const picked = rows.filter(item => !item.blocked && chosen.has(item.id));
		const local = picked.filter(item => item.command != null);
		const nameKey = item => item.name.toLowerCase().replaceAll("-", "_");
		const toggle = (item, checked) => {
			setChosen(prev => {
				const ids = new Set(prev);
				// Match the credential reference collision rules of the native form.
				for (const other of rows) if (nameKey(other) === nameKey(item)) ids.delete(other.id);
				if (checked) ids.add(item.id);
				return ids;
			});
			setAcknowledged(false);
		};
		const close = () => {
			if (working.current) return;
			if (state.phase === "confirm") { setAcknowledged(false); setState({ ...state, phase: "preview" }); }
			else if (state.phase === "done" && state.imported) onDone();
			else onBack();
		};
		useDialogEscape(true, close, true);
		const submit = async () => {
			if (!picked.length || working.current) return;
			if (local.length && state.phase !== "confirm") return setState({ ...state, phase: "confirm" });
			if (local.length && !acknowledged) return;
			if (state.service !== getImportService?.()) return setState({ phase: "failed" });
			working.current = true;
			const seq = revision.current;
			setState({ ...state, phase: "busy" });
			try {
				const res = await state.service.importServers(picked.map(({ id, digest }) => ({ id, digest })));
				if (seq !== revision.current) return;
				if (!res?.ok || !Array.isArray(res.value)) throw new Error();
				const outcomes = picked.map(({ id, name }) => ({ name, status: res.value.find(item => item.id === id)?.status }));
				const imported = outcomes.filter(item => item.status === "imported").length;
				setState({ phase: "done", outcomes, imported });
			} catch {
				if (seq === revision.current) setState({ phase: "failed" });
			} finally { working.current = false; }
		};
		const { phase } = state;
		return h("div", { className: "cpm-dialog" },
			h("div", { className: "cpm-mcp-modal", role: "dialog", "aria-modal": "true", "aria-label": "将 MCP 导入到 DSH" },
				h("div", { className: "cpm-mcp-body cpm-mcp-import" },
					h("strong", null, "将 MCP 导入到 DSH"),
					phase === "scanning" && h("span", { role: "status" }, "正在读取来源…"),
					phase === "busy" && h("span", { role: "status" }, "正在导入，请稍候…"),
					phase === "failed" && h("span", { role: "alert" }, "请检查 DSH 连接器是否可用，并刷新列表。"),
					phase === "preview" && h(React.Fragment, null,
						h("span", null, "由 DSH 原生导入并启用所选服务，对当前配置的所有会话生效。不会复制请求头、环境变量或登录信息；URL 和命令参数会原样保留。"),
						...state.groups.map(group => h("section", { key: group.title },
							h("strong", null, group.title),
							group.rows.length ? group.rows.map(item => h("label", { key: item.id },
								h("input", {
									type: "checkbox", checked: chosen.has(item.id), disabled: !!item.blocked,
									"aria-label": item.name, onChange: (e) => toggle(item, e.target.checked),
								}),
								item.name, item.project && " · " + item.project,
								item.disabled && " · 原为停用", item.blocked && " · " + item.blocked,
							)) : h("div", null, group.state === "unreadable" ? "配置无法读取" : "未找到服务"),
						)),
					),
					phase === "confirm" && h(React.Fragment, null,
						h("span", null, "以下命令将在本机运行，请先检查命令及参数。"),
						...local.map(item => h("pre", { key: item.id, className: "cpm-mcp-command-review" }, item.command)),
						h("label", null, h("input", { type: "checkbox", checked: acknowledged, onChange: e => setAcknowledged(e.target.checked) }),
							"我了解这些命令会以当前用户权限运行，不经过沙箱。"),
					),
					phase === "done" && h(React.Fragment, null,
						h("span", { role: "status" }, "已导入 " + state.imported + " / " + state.outcomes.length + " 个服务"),
						...state.outcomes.map(({ name, status }, i) => h("div", { key: i }, name, " · ",
							status === "imported" ? "已导入" : status === "skipped" ? "配置已变化，请重新扫描" : "未导入，请检查 DSH 设置")),
					),
				),
				h("div", { className: "cpm-mcp-footer" },
					h("button", { type: "button", className: "cpm-btn cpm-btn-secondary", disabled: phase === "busy", onClick: close },
						phase === "done" && state.imported ? "完成" : "返回"),
					(phase === "done" || phase === "failed") && h("button", { type: "button", className: "cpm-btn cpm-btn-secondary", onClick: scan }, "重新扫描"),
					(phase === "preview" || phase === "confirm") && h("button", {
						type: "button", className: "cpm-btn cpm-btn-primary", onClick: submit,
						disabled: !picked.length || (phase === "confirm" && !acknowledged),
					}, phase === "confirm" ? "确认导入并启用" : "导入到 DSH"),
				),
			),
		);
	}
