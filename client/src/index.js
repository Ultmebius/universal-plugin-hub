window.__ModuleLoader__.load({ id: "universal-plugin-hub", factory: (require) => {

	var module = { exports: {} };
	var exports = module.exports;
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

	const React = require("react");
	const { createElement: h, useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } = React;
		const SKILL_MARKDOWN_LABELS = { code: { copyLabel: "复制", copiedLabel: "已复制", toolbarLabels: { codeLabel: "代码", wrapLabel: "自动换行", unwrapLabel: "不换行" } }, footnotes: "注释" };
		// The host's own Markdown and path primitives are the preferred renderer
		// for a skill body, but they are an internal DSH package with no
		// compatibility promise: requiring it unguarded would take the whole
		// panel down on a host that renames or drops it. Fall back to this
		// plugin's own Markdown renderer and a plain path label instead.
		const NativeUI = (() => {
			try { return require("@deepseek-ai/dsh-client-ui-primitives") || {}; } catch { return {}; }
		})();
		const NativeMarkdownText = NativeUI.MarkdownText || (({ text }) => h("div", { className: "cpm-skill-content-native" }, h(SmartMarkdown, { text: String(text ?? "") })));
		const NativePathLabel = NativeUI.PathLabel || (({ path }) => h("span", { "data-path-label": true }, path));
	// @include mcp/connection-form.js

	// @include ui/application-toast.js

	// @include mcp/oauth.js
	const useSafeLayoutEffect = typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

	// ────────────────────────────── Styles ──────────────────────────────
	const ICON_SHAPE_CSS = `
:root {
	--cpm-icon-corner-shape: squircle;
	--cpm-icon-badge-size: 80%;
	--cpm-icon-tile-radius: calc(100% * 15 / 38);
}
`;

	const CSS = `${ICON_SHAPE_CSS}
/* @include styles/theme-and-navigation.css */
/* @include styles/tab-pan-cursors.css */

/* @include styles/market-cards.css */

/* @include styles/detail.css */

/* @include styles/manage.css */

/* @include styles/dialogs.css */

/* @include styles/upload-and-install.css */

/* @include styles/connector-forms.css */

/* @include styles/mcp-tools.css */
/* @include styles/markdown-and-skills.css */
/* @include styles/mcp-discovery.css */

/* @include styles/toast-and-tooltip.css */
`;

	// @include ui/theme.js

	// @include api-contract.ts
	// @include api.js

	// @include market/search.js

	// @include icons/brand-data.js

	// @include icons/plugin-icons.js

	// @include icons/catalog-icons.js

	// @include market/plugin-card.js

	// @include market/market-grid.js

	// @include skills/skill-detail.js

	// @include icons/controls.js

	// @include ui/select.js

	// @include ui/tooltip.js

	// @include ui/scroll.js

	// @include market/version.js

	// @include app/session.js

	// @include app/market-app.js

	// @include ui/markdown.js

	// @include ui/hover-preview.js

	// @include ui/clear-button.js

	// DSH connector adapter
	// @include mcp/dsh.ts
	// @include mcp/dsh-navigation.js
	// End DSH connector adapter
	// @include mcp/host-rows.js
	// @include mcp/overview.js
	// @include mcp/browser.js

	// @include skills/catalog.js

	// @include market/browse-view.js

	// @include dialogs/confirm-and-install.js

	// @include dialogs/add-source.js

	// @include mcp/native-fields.js
	// @include dialogs/add-mcp.js

	// @include market/detail-view.js

	// @include mcp/tools.js

	// @include manage/manage-page.js

	// @include manage/agent-card.js

	// @include ui/error-boundary.js

	// @include host/tool-call-icons.js

	// @include host/sidebar.js

	// @include chat/mention-config.js

	// @include chat/mention-text.js

	// @include chat/mention-store.js

	// @include chat/install-mentions.js

	const name = "universal-plugin-hub";
	const inject = ["slots", "theme"];

	function apply(ctx) {
		if (ctx.inject && ctx.on) {
			ctx.effect?.(() => startDshConnectors(ctx), "universal-plugin-hub: MCP list");
			ctx.effect?.(warmHubMcps, "universal-plugin-hub: prepare MCP servers");
			ctx.slots.inject("connectors.actions", () => ctx.slots.register({
				name: "connectors.actions", id: "universal-plugin-hub.open-server",
			}, function HubServerNavigation({ setView }) {
				useEffect(() => { dshStores.get(ctx)?.router?.receive(setView); }, [setView]);
				return null;
			}));
		}
		ctx.effect?.(ensureCss, "universal-plugin-hub: styles");
		ctx.effect?.(() => installAtPlugins(ctx), "universal-plugin-hub: @ plugins");
		ctx.effect?.(() => installToolCallIcons(ctx), "universal-plugin-hub: tool call icons");
		const registerSidebar = () => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
			name: "sidebar.panellist",
			id: "universal-plugin-hub",
			order: 5,
			label: () => "Plugin Hub",
		}, SidebarIcon));
		if (typeof Image === "function" && typeof Image.prototype.decode === "function" && ctx.effect) {
			ctx.effect(() => {
				const controller = new AbortController();
				let unregister;
				let idle;
				let disposed = false;
				void withCatalogPreparation(signal => prepareInitialMarket(ctx, signal), controller).catch(() => {}).then(() => {
					if (disposed) return;
					unregister = registerSidebar();
					idle = globalThis.requestIdleCallback?.(() => warmRecentCatalogArtwork(isDarkMode(ctx)));
				});
				return () => {
					disposed = true;
					controller.abort();
					if (idle !== undefined) globalThis.cancelIdleCallback?.(idle);
					if (typeof unregister === "function") unregister();
				};
			}, "universal-plugin-hub: prepare opening market");
		} else registerSidebar();

		ctx.slots.inject("main", () => ctx.slots.register({
			name: "main",
			key: "universal-plugin-hub",
		}, () => h(Section, { ctx })));
	}

	exports.name = name;
	exports.inject = inject;
	exports.apply = apply;
	return module.exports;
}});
