	// DSH exposes openBundle for installed packages. A custom server belongs
	// to the Connectors tab, which gives its actions a scoped setView callback.
	// Keep the handoff alive across the Hub panel unmount, for one request only.
	function createDshServerNavigation(layout) {
		let pending;
		function cancel() {
			if (!pending) return;
			clearTimeout(pending.timer);
			pending.observer.disconnect();
			document.removeEventListener("pointerdown", cancel, true);
			document.removeEventListener("keydown", cancel, true);
			pending = null;
		}
		const activePanel = () => layout?.panelInfo?.getSnapshot()?.activePanelId;
		function open(id, openList, failed) {
			cancel();
			if (!layout?.panelInfo || typeof MutationObserver !== "function") return false;
			const request = { id, failed };
			function selectTab() {
				if (pending !== request || activePanel() !== "plugins") return;
				// The tab ID suffix is DSH's slot ID, independent of locale.
				const tab = document.querySelector('[data-plugin-header-part="tabs"] [role="tab"][id$="-connectors"]');
				if (!tab) return;
				request.observer.disconnect();
				if (tab.getAttribute("aria-selected") !== "true") tab.click();
			}
			request.observer = new MutationObserver(selectTab);
			pending = request;
			request.timer = setTimeout(() => {
				if (pending !== request) return;
				cancel();
				const panel = activePanel();
				if (panel === "plugins" || panel === "universal-plugin-hub") failed();
			}, 3000);
			try {
				document.addEventListener("pointerdown", cancel, true);
				document.addEventListener("keydown", cancel, true);
				request.observer.observe(document.body, { childList: true, subtree: true });
				openList();
				selectTab();
				return true;
			} catch {
				cancel();
				return false;
			}
		}
		function receive(setView) {
			if (!pending || activePanel() !== "plugins") return;
			const { id, failed } = pending;
			cancel();
			try { setView({ kind: "server", id }); } catch { failed(); }
		}
		return { open, receive, cancel };
	}
