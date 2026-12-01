	function Section({ ctx }) {
		const useStyleEffect = React.useInsertionEffect || useSafeLayoutEffect;
		useStyleEffect(ensureCss, []);
		return h(ErrorBoundary, null, h(MarketApp, { ctx }));
	}

	// Filled squircle + U cut-out, one evenodd path: the body is a Lamé superellipse
	// (exponent 3.1) so curvature falls to zero at the edge midpoints — no corner
	// straight-to-arc seam. The U is an elliptical bowl, 0.55 × 0.252 of the body
	// side with 0.115-thick arms and round caps, centred 0.255 down the body.
	const SIDEBAR_ICON_PATH = "M21.75 12C21.75 15.81 21.67 16.03 21.2 17.46C20.56 19.36 19.36 20.56 17.46 21.2C16.03 21.67 15.81 21.75 12 21.75C8.19 21.75 7.97 21.67 6.54 21.2C4.64 20.56 3.44 19.36 2.8 17.46C2.33 16.03 2.25 15.81 2.25 12C2.25 8.19 2.33 7.97 2.8 6.54C3.44 4.64 4.64 3.44 6.54 2.8C7.97 2.33 8.19 2.25 12 2.25C15.81 2.25 16.03 2.33 17.46 2.8C19.36 3.44 20.56 4.64 21.2 6.54C21.67 7.97 21.75 8.19 21.75 12ZM6.64 5.09A5.36 4.06 0 0 0 17.36 5.09A1.12 0.85 0 0 0 15.12 5.09A3.12 2.37 0 0 1 8.88 5.09A1.12 0.85 0 0 0 6.64 5.09Z";

	function SidebarIcon({ size = 18 } = {}) {
		return h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 24 24",
			fill: "currentColor",
			fillRule: "evenodd",
			style: { display: "block" },
			"aria-hidden": "true",
		},
			h("path", { d: SIDEBAR_ICON_PATH })
		);
	}
