	function useSkillsCatalog(available, setRows) {
		const [failed, setFailed] = useState(false);
		useEffect(() => {
			if (!available) return;
			let active = true;
			const previous = SESSION_STORE.rows?.["skills-local"];
			setFailed(false);
			api("/skills").then(body => {
				if (!active) return;
				const skills = body.skills || [];
				setRows(prev => {
					if (prev?.["skills-local"] !== previous || JSON.stringify(previous) === JSON.stringify(skills)) return prev;
					return { ...prev, "skills-local": skills };
				});
			}).catch(() => {
				if (active) setFailed(true);
			});
			return () => { active = false; };
		}, [available, setRows]);
		return failed;
	}

	function useWarmSkillIcons(skills, isDark) {
		const warmed = useRef(new Map());
		useEffect(() => {
			if (!skills?.length || typeof Image !== "function") return;
			for (const skill of skills.slice(0, 12)) {
				const first = getPluginIconCandidates(skill, isDark)[0];
				const icon = first ? (first.startsWith("/universal-plugin-hub/api/skills/icon?") ? first : null) : getPluginBadge(skill).src;
				if (!icon || warmed.current.has(icon)) continue;
				if (warmed.current.size >= 24) warmed.current.delete(warmed.current.keys().next().value);
				const image = new Image();
				image.src = icon;
				warmed.current.set(icon, image);
				image.decode?.().catch(() => {
					if (warmed.current.get(icon) === image) warmed.current.delete(icon);
				});
			}
		}, [skills, isDark]);
	}
