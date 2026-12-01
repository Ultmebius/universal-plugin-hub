	class ErrorBoundary extends React.Component {
		constructor(props) {
			super(props);
			this.state = { hasError: false, error: null };
		}
		static getDerivedStateFromError(error) {
			return { hasError: true, error };
		}
		componentDidCatch(error, errorInfo) {
			console.error("UniversalPluginHub error caught by ErrorBoundary:", error, errorInfo);
		}
		render() {
			if (this.state.hasError) {
				return h("div", { style: { padding: 32, color: "#ef4444", fontSize: 13, fontFamily: "sans-serif" } },
					h("div", { style: { fontWeight: 600, fontSize: 15, marginBottom: 8 } }, "插件视图运行异常"),
					h("pre", { style: { background: "rgba(0,0,0,0.06)", padding: 12, borderRadius: 6, overflow: "auto", maxHeight: 300, whiteSpace: "pre-wrap", color: "#b91c1c" } },
						String(this.state.error?.stack || this.state.error?.message || this.state.error)
					),
					h("button", {
						className: "cpm-btn cpm-btn-primary",
						style: { marginTop: 12 },
						onClick: () => this.setState({ hasError: false, error: null })
					}, "重试恢复"),
				);
			}
			return this.props.children;
		}
	}
