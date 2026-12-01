	function groupAgentTools(tools) {
		const names = (Array.isArray(tools) ? tools : [tools])
			.flatMap(value => typeof value === "string" ? value.split(/,(?![^()]*\))/) : [])
			.map(name => name.trim()).filter(Boolean);
		const groups = new Map();
		for (const fullName of names) {
			const separator = fullName.startsWith("mcp__") ? fullName.indexOf("__", 5) : -1;
			const qualified = separator > 5 && separator + 2 < fullName.length;
			const namespace = qualified ? fullName.slice(0, separator) : "";
			if (!groups.has(namespace)) groups.set(namespace, { namespace, tools: [] });
			groups.get(namespace).tools.push({ fullName, name: qualified ? fullName.slice(separator + 2) : fullName });
		}
		return [...groups.values()];
	}

	function AgentCard({ agent }) {
		const info = agent && typeof agent === "object" ? agent : {};
		const file = typeof agent === "string" ? agent : info.file || info.name || "Agent";
		const name = info.displayName || info.name || file.replace(/\.[^.]+$/, "");
		const rawDescription = info.description || "Autonomous sub-agent workflow";
		const description = [">", "|", ">-", "|-"].includes(rawDescription) ? "Autonomous sub-agent workflow" : rawDescription;
		const groups = groupAgentTools(info.tools);
		const count = groups.reduce((total, group) => total + group.tools.length, 0);
		return h("li", { className: "cpm-agent-item" },
			h("div", { className: "cpm-agent-header" },
				h("h3", { className: "cpm-agent-name" }, name),
				h("div", { className: "cpm-agent-meta" },
					h("span", null, "Subagent"),
					info.model && h("span", { className: "cpm-agent-model" }, info.model),
					count > 0 && h("span", null, `${count} ${count === 1 ? "tool" : "tools"}`))),
			h("div", { className: "cpm-agent-description" }, h(SmartMarkdown, { text: description })),
			count > 0 && h("div", { className: "cpm-agent-tools" },
				groups.map(group => h("div", { key: group.namespace, className: "cpm-agent-tool-group" },
					h("span", { className: "cpm-agent-tool-source" }, group.namespace || "Tools"),
					h("ul", { className: "cpm-agent-tool-list", "aria-label": group.namespace || "Tools" },
						group.tools.map((tool, index) => h("li", { key: index },
							h("code", { className: "cpm-agent-tool", "aria-label": tool.fullName, "data-tool-name": tool.fullName }, tool.name))))))));
	}
