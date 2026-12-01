	const AT_PLUGIN_SCHEME = "uph-plugin:";
	const AT_PLUGIN_WIRE_RE = /@\[([^\]\n]+)\]\(uph-plugin:([^)\s]+)\)/uy;
	const AT_PLUGIN_RAW_TOKEN_RE = /@([^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。；：、！？（）【】《》“”‘’」』]+)/uy;
	const AT_PLUGIN_LEFT_ALLOWED_RE = /[\s(\[{"'“‘（【《，。；：、！？\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
	const AT_PLUGIN_TRAILING_PUNCT_RE = /[.,;:!?，。；：！？)"'\]”’）】》]+$/u;
	const EASY_REWRITE_BUBBLE = '[data-dsh-easyrewrite="user"] .dsh-easyrewrite-bubble';
	const AT_PLUGIN_CLIPBOARD = "data-uph-plugin-clipboard";
	const AT_PLUGINS_CSS = `
[role="listbox"] button[id^="dsh-slash-option-plugins-"] {
	gap: 8px;
}
[role="listbox"] button[id^="dsh-slash-option-plugins-"] > span:first-child {
	width: 16px;
	height: 16px;
	border-radius: 4px;
	overflow: hidden;
}
[role="listbox"] button[id^="dsh-slash-option-plugins-"] > span:nth-child(2) {
	font-weight: 600;
	color: var(--dsw-alias-label-primary);
}
[role="listbox"] button[id^="dsh-slash-option-plugins-"] > span:nth-child(3) {
	text-align: left;
}
.cpm-at-plugin-icon,
.cpm-at-plugin-chip-icon {
	position: relative;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 100%;
	height: 100%;
	flex: none;
	overflow: hidden;
	border-radius: 3px;
}
.cpm-at-plugin-icon .cpm-card-icon,
.cpm-at-plugin-chip-icon .cpm-card-icon,
.cpm-at-plugin-icon .cpm-icon-underlay > .cpm-card-icon,
.cpm-at-plugin-chip-icon .cpm-icon-underlay > .cpm-card-icon {
	width: 100% !important;
	height: 100% !important;
	flex: none !important;
	margin: 0 !important;
	padding: 0 !important;
	border: none !important;
	border-radius: 3px !important;
	corner-shape: initial !important;
	box-shadow: none !important;
	background: transparent !important;
	display: flex;
	align-items: center;
	justify-content: center;
	position: relative;
	overflow: hidden;
}
.cpm-at-plugin-icon .cpm-card-icon img,
.cpm-at-plugin-icon .cpm-card-icon svg,
.cpm-at-plugin-icon > svg,
.cpm-at-plugin-icon > img,
.cpm-at-plugin-chip-icon .cpm-card-icon img,
.cpm-at-plugin-chip-icon .cpm-card-icon svg,
.cpm-at-plugin-chip-icon > svg,
.cpm-at-plugin-chip-icon > img {
	width: 100% !important;
	height: 100% !important;
	border-radius: 3px !important;
	object-fit: contain !important;
	display: block;
}
[data-composer-chip="plugins"] {
	display: inline-flex;
	align-items: baseline;
	gap: 4px;
	max-width: 240px;
	padding: 0 4px;
	border-radius: var(--dsw-radius-sm, 4px);
	color: var(--dsw-alias-label-primary, #18181b);
	background: transparent;
	font-weight: 600;
	line-height: inherit;
	vertical-align: baseline;
	user-select: none;
	cursor: default;
	transition: background-color 120ms ease;
}
.cpm-at-plugin-chip {
	display: inline;
	margin: 0 2px;
	border-radius: var(--dsw-radius-sm, 4px);
	color: var(--dsw-alias-label-primary, #18181b);
	font-weight: 600;
	overflow-wrap: anywhere;
	user-select: all;
}
.cpm-at-plugin-chip > .cpm-at-plugin-chip-icon-wrap {
	display: inline-block;
	margin-inline-end: 4px;
	vertical-align: -0.125em;
	top: auto;
	pointer-events: none;
}
.cpm-at-plugin-chip .cpm-at-plugin-chip-icon,
.cpm-at-plugin-chip .cpm-card-icon {
	display: inline-block;
	vertical-align: top;
}
body[data-ds-dark-theme] [data-composer-chip="plugins"],
body[data-ds-dark-theme] .cpm-at-plugin-chip {
	color: var(--dsw-alias-label-primary, #f4f4f5);
}
@media (hover: hover) {
	[data-composer-chip="plugins"]:hover,
	.cpm-at-plugin-chip:hover {
		background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
	}
	body[data-ds-dark-theme] [data-composer-chip="plugins"]:hover,
	body[data-ds-dark-theme] .cpm-at-plugin-chip:hover {
		background: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
	}
}
[data-composer-chip="plugins"] > span:not([data-uph-chip-icon]) {
	display: inline-flex;
	align-items: baseline;
	padding: 0 !important;
	margin: 0 !important;
	border-radius: 0 !important;
	background: transparent !important;
	color: inherit !important;
	font-weight: inherit !important;
	line-height: inherit !important;
	vertical-align: baseline !important;
	max-width: none !important;
	min-width: 0;
	overflow: hidden;
}
[data-composer-chip="plugins"][data-uph-plugin-resolved="true"] > span:not([data-uph-chip-icon]) > span:first-child:not(:last-child) {
	display: none !important;
}
[data-composer-chip="plugins"]:not([data-uph-plugin-resolved="true"]) > span:not([data-uph-chip-icon]) {
	gap: 3px;
}
.cpm-at-plugin-chip.is-unresolved {
	opacity: 0.72;
	font-weight: 500;
}
.cpm-at-plugin-chip-marker {
	flex: none;
	font-weight: 500;
}
.cpm-at-plugin-chip-icon-wrap {
	display: inline-flex;
	width: clamp(13px, 1em, 16px);
	height: clamp(13px, 1em, 16px);
	flex: none;
	align-items: center;
	justify-content: center;
	align-self: center;
	overflow: hidden;
	line-height: 1;
	position: relative;
	top: 0.05em;
}
.cpm-at-plugin-popover {
	position: fixed;
	inset: auto;
	right: auto;
	bottom: auto;
	margin: 0;
	z-index: 100040;
	width: max-content;
	min-width: 0;
	max-width: min(204px, calc(100vw - 24px));
	max-height: min(160px, 36vh);
	padding: 6px 10px;
	overflow-y: auto;
	overscroll-behavior: contain;
	box-sizing: border-box;
	border-radius: var(--dsw-radius-lg, 16px);
	corner-shape: squircle;
	background: rgba(255, 255, 255, 0.72);
	backdrop-filter: blur(20px) saturate(180%);
	-webkit-backdrop-filter: blur(20px) saturate(180%);
	border: 1px solid rgba(0, 0, 0, 0.08);
	box-shadow: 0 16px 36px -4px rgba(0, 0, 0, 0.10), 0 2px 8px rgba(0, 0, 0, 0.04);
	color: #18181b;
	font-size: 12px;
	line-height: 1.48;
	letter-spacing: -0.005em;
	overflow-wrap: break-word;
	user-select: text;
}
.cpm-at-plugin-popover:not(:popover-open):not(.\:popover-open):not([data-open="true"]) {
	display: none;
}
.cpm-at-plugin-popover:is(:popover-open, .\:popover-open, [data-open="true"]) {
	display: block;
}
body[data-ds-dark-theme] .cpm-at-plugin-popover,
.cpm-at-plugin-popover.cpm-dark {
	background: rgba(32, 32, 35, 0.75);
	backdrop-filter: blur(22px) saturate(180%);
	-webkit-backdrop-filter: blur(22px) saturate(180%);
	border: 1px solid rgba(255, 255, 255, 0.14);
	box-shadow: 0 12px 36px rgba(0, 0, 0, 0.6);
	color: #f4f4f5;
}
.cpm-at-plugin-popover::-webkit-scrollbar {
	width: 0;
	height: 0;
}
.cpm-at-plugin-popover-desc {
	margin: 0;
	white-space: pre-wrap;
	text-wrap: pretty;
	color: inherit;
}
.cpm-at-plugin-popover[data-unresolved="true"] .cpm-at-plugin-popover-desc {
	opacity: 0.72;
}
@media (prefers-reduced-motion: no-preference) {
	.cpm-at-plugin-popover {
		opacity: 0;
		transform: translateY(4px) scale(0.96);
		transition:
			opacity 0.16s cubic-bezier(0.22, 1, 0.36, 1),
			transform 0.22s linear(0 0%, 0.049 2.9%, 0.1685 5.9%, 0.3235 8.8%, 0.4877 11.8%, 0.6428 14.7%, 0.7778 17.6%, 0.8871 20.6%, 0.9694 23.5%, 1.0265 26.5%, 1.0617 29.4%, 1.0792 32.4%, 1.0835 35.3%, 1.0787 38.2%, 1.0683 41.2%, 1.0551 44.1%, 1.0414 47.1%, 1.0286 50%, 1.0176 52.9%, 1.0086 55.9%, 1.002 58.8%, 0.9974 61.8%, 0.9946 64.7%, 0.9933 67.6%, 0.993 70.6%, 0.9935 73.5%, 0.9944 76.5%, 0.9955 79.4%, 0.9966 82.4%, 0.9977 85.3%, 0.9986 88.2%, 0.9993 91.2%, 0.9999 94.1%, 1 100%),
			display 0.16s,
			overlay 0.16s;
		transition-behavior: allow-discrete;
	}
	.cpm-at-plugin-popover[data-placement="bottom"] {
		transform: translateY(-4px) scale(0.96);
	}
	.cpm-at-plugin-popover:is(:popover-open, .\:popover-open, [data-open="true"]) {
		opacity: 1;
		transform: translateY(0) scale(1);
	}
	@starting-style {
		.cpm-at-plugin-popover:is(:popover-open, .\:popover-open, [data-open="true"]) {
			opacity: 0;
			transform: translateY(4px) scale(0.96);
		}
		.cpm-at-plugin-popover[data-placement="bottom"]:is(:popover-open, .\:popover-open, [data-open="true"]) {
			transform: translateY(-4px) scale(0.96);
		}
	}
}
@media (prefers-reduced-motion: reduce) {
	[data-composer-chip="plugins"],
	.cpm-at-plugin-chip,
	.cpm-at-plugin-popover {
		transition: none;
	}
}
@media (prefers-reduced-transparency: reduce) {
	.cpm-at-plugin-popover {
		background: #ffffff;
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
	}
	body[data-ds-dark-theme] .cpm-at-plugin-popover,
	.cpm-at-plugin-popover.cpm-dark {
		background: #27272a;
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
	}
}
@media (prefers-contrast: more) {
	.cpm-at-plugin-popover {
		border-color: rgba(0, 0, 0, 0.24);
		background: rgba(255, 255, 255, 0.94);
	}
	body[data-ds-dark-theme] .cpm-at-plugin-popover,
	.cpm-at-plugin-popover.cpm-dark {
		border-color: rgba(255, 255, 255, 0.32);
		background: rgba(39, 39, 42, 0.96);
	}
}
`;
