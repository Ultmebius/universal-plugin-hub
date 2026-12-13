	function formatHubError(err) {
		if (!err) return "操作失败";
		let msg = String(err.message || err).replace(/^Error:\s*/i, "").trim();
		if (msg.length > 50) msg = msg.slice(0, 48) + "…";
		return msg;
	}

	// A persisted change and a live one are different outcomes. The write answers
	// `scheduled` with a token because applying it can restart this plugin, so
	// the real result is read back from /apply-status instead of being assumed.
	// Returns a promise that resolves once the outcome is reported; callers must
	// not await it before refreshing, or every action pays the poll window.
	function showApplicationToast(showToast, result, title, body) {
		const toast = (t, b) => { showToast(t, b, { restart: false }); };
		const saved = () => toast(title, body);
		const failed = (message) => toast("已保存，但未即时生效", message || "DSH 未能完成运行时配置应用，请查看启动日志。");
		const application = result && result.application;
		// No runtime report at all: the host has no applicator, so neither the
		// write nor this helper can claim the change is live.
		if (!application) {
			toast("已保存", "当前 DSH 未提供运行时应用接口，请重启后确认是否生效。");
			return Promise.resolve();
		}
		if (application === "applied") {
			saved();
			return Promise.resolve();
		}
		if (application !== "scheduled" && application !== "pending") {
			failed(result.applicationError);
			return Promise.resolve();
		}
		const token = result.applicationToken;
		return (async () => {
			// Poll for this change's own outcome. A restart of the hub resets the
			// server's status to `applied` for the token it was given, and a
			// transient failure while that restart happens is retried rather than
			// swallowed — that restart is the success path for a linked plugin.
			for (let attempt = 0; attempt < 40; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, attempt < 3 ? 120 : 300));
				let status = null;
				try { status = await api("/apply-status" + (token === undefined ? "" : `?token=${encodeURIComponent(token)}`)); } catch { continue; }
				if (!status) continue;
				// Identity first: a newer change's `applied` must not be reported as
				// this change's success. `APPLIED_TOKEN` (-1) is the server telling
				// us our own change was applied by a previous, now-restarted fiber.
				const APPLIED_TOKEN = -1;
				if (token !== undefined && status.token !== undefined
					&& status.token !== token && status.token !== APPLIED_TOKEN) {
					toast("已保存", "配置已保存，更新状态已被后续操作接管。");
					return;
				}
				if (status.application === "applied") { saved(); return; }
				if (status.application === "failed") { failed(status.applicationError); return; }
				if (status.application === "restart-required") {
					toast("已保存，但未即时生效", "该变更需要重启 DSH 后才会加载。");
					return;
				}
				// `idle`/`unknown`/`pending`: the change has not been applied yet.
			}
			toast("已保存", "DSH 仍在应用配置，稍后可在列表中确认。");
		})();
	}

	async function performPluginUpdate(name, refreshState, showToast, patchPluginInState) {
		try {
			const result = await api(`/plugins/${encodeURIComponent(name)}/update`, { method: "POST" });
			if (!result || result.ok === false) {
				await refreshState();
				showToast("更新失败", result?.error || "更新未能完成，请刷新后重试", { restart: false });
				return;
			}
			clearMcpToolsCache((key) => key.startsWith(`${name}::`));
			if (result.plugin) patchPluginInState?.(result.plugin);
			await refreshState({ quiet: true });
			const summary = result.plugin?.enabled === false
				? "插件已更新，仍处于关闭状态。"
				: `${(result.skills || []).length} 个技能已实时重新就绪并生效。`;
			void showApplicationToast(showToast, result, "更新完成", summary);
		} catch (error) {
			showToast("更新失败", error.message, { restart: false });
		}
	}
