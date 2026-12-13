// Translate ecosystem-specific commands, root skills and agents into the
// installed plugin's skill tree. Does not register or mutate host services.
import { existsSync, copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { copyDir, copyDirAsync, describePlugin, expandPluginVars, isDotRelativePath, readPluginManifest, resolvePluginSpecPath } from '../parser.js'
import { parseAgentDefinition, compileSubagentsHubSkill } from '../agents-map.js'

function ensureSkillFrontmatter(content, skillName, description) {
  const desc = description || skillName
  if (content.startsWith('---')) {
    const end = content.indexOf('---', 3)
    if (end > 0) {
      const yamlStr = content.slice(3, end)
      let extra = ''
      if (!/^\s*name\s*:/m.test(yamlStr)) {
        extra += `name: ${skillName}\n`
      }
      if (!/^\s*description\s*:/m.test(yamlStr)) {
        extra += `description: ${desc}\n`
      }
      if (!/^\s*user-invocable\s*:/m.test(yamlStr)) {
        extra += `user-invocable: true\n`
      }
      if (extra) {
        return `---\n${extra}${yamlStr.trim()}\n---` + content.slice(end + 3)
      }
      return content
    }
  }
  return `---\nname: ${skillName}\ndescription: ${desc}\nuser-invocable: true\n---\n\n` + content
}

function isPureSkillPackage(plugin) {
  return (
    plugin.prompts.length === 0 &&
    plugin.connectors.length === 0 &&
    plugin.hooks.length === 0 &&
    plugin.lspServers.length === 0 &&
    plugin.agents.length === 0 &&
    plugin.commands.length === 0
  )
}

function canMoveTopLevelSkillDir(target, skillDir, manifestOrPure) {
  const isPure = typeof manifestOrPure === 'boolean'
    ? manifestOrPure
    : isPureSkillPackage(describePlugin(target, { manifest: manifestOrPure }))
  if (!isPure) return false
  if (resolve(dirname(skillDir)) !== resolve(target)) return false
  for (const name of ['SKILL.md', 'skill.md']) {
    const skillMdPath = join(skillDir, name)
    if (!existsSync(skillMdPath)) continue
    try {
      return !/\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}|\$(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\b/.test(readFileSync(skillMdPath, 'utf8'))
    } catch {
      return false
    }
  }
  return false
}

async function mirrorSkillDir(target, skillDir, dest, pureSkill) {
  if (resolve(dest) === resolve(skillDir)) return
  if (!existsSync(dest) && canMoveTopLevelSkillDir(target, skillDir, pureSkill)) {
    try {
      renameSync(skillDir, dest)
      return
    } catch {}
  }
  await copyDirAsync(skillDir, dest)
}

function readAgentYaml(target, file) {
  const candidates = [
    join(target, 'agents', file),
    join(target, '.agents', file),
    join(target, '.claude-plugin', 'agents', file),
    join(target, file),
    join(target, '.well-known', file),
  ]
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return readFileSync(p, 'utf8')
      } catch {}
    }
  }
  return ''
}


// DSH scans the installed skills/ directory independently of the manifest.
// Restrict only the fresh managed copy, before creating command and agent mirrors.
function restrictInstalledSkills(target, skillsDir, paths) {
  const key = path => process.platform === 'win32' ? path.toLowerCase() : path
  const selected = new Set()
  for (const spec of paths) {
    const file = resolvePluginSpecPath(target, spec)
    if (!file || !existsSync(file)) throw new Error('技能文件已失效，请刷新市场后重试。')
    selected.add(key(file))
  }
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    const path = join(skillsDir, entry.name)
    if (entry.isDirectory()) {
      const skill = ['SKILL.md','skill.md'].map(name => join(path,name)).find(existsSync)
      if (skill && !selected.has(key(skill))) {
        // A selected child is projected below. Remove just its ancestor's
        // entry point so the child and its supporting files survive that step.
        const prefix = key(path) + sep
        if ([...selected].some(file => file.startsWith(prefix))) rmSync(skill)
        else rmSync(path, { recursive: true, force: true })
      }
    } else if (entry.isFile() && /\.md$/i.test(entry.name) && !selected.has(key(path))) {
      rmSync(path)
    }
  }
}

// Reserve projections that do not exist in checkout/skills yet. The lock also
// covers the existing installed folders, so updates can change their scope.
export function projectedSkillNames(dir, pluginName, row) {
  const plugin = describePlugin(dir, { pluginName, rowFallback: row, manifest: readPluginManifest(dir, false) })
  const names = new Set([pluginName])
  for (const command of plugin.commands) names.add(command.name)
  for (const agent of plugin.agents) {
    if (!agent.name) continue
    names.add(agent.name)
    names.add(`${pluginName}-${agent.name}`)
    names.add(`${pluginName}-subagent`)
  }
  const declared = plugin.manifest?.skills
  if (declared && !/^(?:\.\/)?skills\/?$/.test(String(declared))) {
    for (const skill of plugin.skills) names.add(skill.name)
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(join(dir, entry.name, 'SKILL.md'))) names.add(entry.name)
  }
  return names
}

export async function projectPluginSkills(plugin, target, pluginName, displayName, selectedPaths = null) {
  // Ensure skills/ directory exists
  const skillsDir = join(target, 'skills')
  mkdirSync(skillsDir, { recursive: true })
  if (selectedPaths) restrictInstalledSkills(target, skillsDir, selectedPaths)

  // Codex / Agent Plugins manifests may declare `skills: ["."]` or custom paths outside skills/.
  const NON_SKILL_COPY_DIRS = new Set([
    'skills', 'commands', 'agents', '.agents', '.claude-plugin', '.codex-plugin', '.well-known',
    'hooks', 'prompts', 'mcp', 'lsp', 'scripts', 'server', 'node_modules', '.git', 'assets', 'docs',
  ])
  const rootSkillMd = ['SKILL.md', 'skill.md'].map((f) => join(target, f)).find(existsSync)
  const pureSkill = !rootSkillMd && isPureSkillPackage(plugin)
  const declaredSkills = plugin.manifest?.skills
  const skillPaths = typeof declaredSkills === 'string'
    ? (isDotRelativePath(declaredSkills) ? [declaredSkills] : [])
    : (Array.isArray(declaredSkills) ? declaredSkills.filter((p) => typeof p === 'string' && isDotRelativePath(p)) : [])
  for (const path of skillPaths) {
    const root = resolvePluginSpecPath(target, path)
    if (!root || !existsSync(root) || resolve(root) === resolve(skillsDir)) continue
    if (statSync(root).isFile()) {
      const base = basename(root)
      if (/^skill\.md$/i.test(base)) {
        const parent = dirname(root)
        if (resolve(parent) !== resolve(target)) {
          const dest = join(skillsDir, basename(parent))
          await mirrorSkillDir(target, parent, dest, pureSkill)
        }
      } else if (/\.md$/i.test(base) && !['README.md', 'CONTRIBUTING.md', 'LICENSE.md', 'CHANGELOG.md'].includes(base)) {
        const skillName = base.replace(/\.md$/i, '')
        const singleDir = join(skillsDir, skillName)
        if (!existsSync(singleDir)) {
          mkdirSync(singleDir, { recursive: true })
          const rawContent = readFileSync(root, 'utf8')
          writeFileSync(join(singleDir, 'SKILL.md'), ensureSkillFrontmatter(rawContent, skillName), 'utf8')
        }
      }
      continue
    }
    const dirs = existsSync(join(root, 'SKILL.md')) || existsSync(join(root, 'skill.md'))
      ? [root]
      : readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !NON_SKILL_COPY_DIRS.has(e.name) && !e.name.startsWith('.'))
          .map((e) => join(root, e.name))
    for (const dir of dirs) {
      if (resolve(dir) === resolve(target)) continue // handled as a root skill below
      if (!existsSync(join(dir, 'SKILL.md')) && !existsSync(join(dir, 'skill.md'))) continue
      const dest = join(skillsDir, basename(dir))
      await mirrorSkillDir(target, dir, dest, pureSkill)
    }
  }

  // 1. Mirror commands/ (nested subdirs, manifest string/array/object paths & inline commands) into skills/
  for (const cmd of plugin.commands) {
    const cmdSkillDir = join(skillsDir, cmd.name)
    if (existsSync(cmdSkillDir)) continue
    if (cmd.filePath) {
      if (/^skill\.md$/i.test(basename(cmd.filePath))) {
        mkdirSync(cmdSkillDir, { recursive: true })
        await copyDirAsync(dirname(cmd.filePath), cmdSkillDir)
      } else {
        mkdirSync(cmdSkillDir, { recursive: true })
        const rawContent = readFileSync(cmd.filePath, 'utf8')
        const formatted = ensureSkillFrontmatter(rawContent, cmd.name, cmd.description)
        writeFileSync(join(cmdSkillDir, 'SKILL.md'), formatted, 'utf8')
      }
    } else if (typeof cmd.content === 'string') {
      mkdirSync(cmdSkillDir, { recursive: true })
      const formatted = ensureSkillFrontmatter(cmd.content, cmd.name, cmd.description)
      writeFileSync(join(cmdSkillDir, 'SKILL.md'), formatted, 'utf8')
    }
  }

  // 2. If the plugin has a root SKILL.md, mirror it into skills/<pluginName>/SKILL.md
  if (rootSkillMd && (!selectedPaths || selectedPaths.some(p => /^\.\/skill\.md$/i.test(p)))) {
    const rootSkillDir = join(skillsDir, pluginName)
    if (!existsSync(rootSkillDir)) {
      mkdirSync(rootSkillDir, { recursive: true })
      // Keep relative scripts/references/assets usable when DSH copies the skill.
      for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (entry.isDirectory() && !['skills', '.git', 'node_modules'].includes(entry.name)) await copyDirAsync(join(target, entry.name), join(rootSkillDir, entry.name))
        else if (entry.isFile()) copyFileSync(join(target, entry.name), join(rootSkillDir, entry.name))
      }
      const rawContent = readFileSync(rootSkillMd, 'utf8')
      const formatted = ensureSkillFrontmatter(rawContent, pluginName)
      writeFileSync(join(rootSkillDir, 'SKILL.md'), formatted, 'utf8')
    }
  }

  // 2.5. Skill directories beside a root SKILL.md belong to that one skill.
  // Only expand them when the package has no root skill of its own.
  try {
    if (!rootSkillMd && !selectedPaths) for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        entry.name !== 'skills' &&
        entry.name !== 'commands' &&
        entry.name !== 'agents' &&
        entry.name !== '.agents' &&
        entry.name !== 'node_modules' &&
        entry.name !== '.git'
      ) {
        const sMd = join(target, entry.name, 'SKILL.md')
        if (existsSync(sMd) && !existsSync(join(skillsDir, entry.name))) {
          const subDir = join(skillsDir, entry.name)
          await mirrorSkillDir(target, join(target, entry.name), subDir, pureSkill)
        }
      }
    }
  } catch {}

  // 4. Compile Claude Agents into a clean Subagents Hub Skill (task-level specialized delegates)
  const agents = plugin.agents
  const validAgents = []
  const convertErrors = []

  for (const agent of agents) {
    const text = agent.raw || readAgentYaml(target, agent.file)
    const parsed = parseAgentDefinition(pluginName, agent.file, text)
    if (parsed?.error) {
      convertErrors.push(parsed.error)
    } else if (parsed) {
      validAgents.push(parsed)
      // Also generate individual skill for direct user invocation and model task-delegation
      const agentSkillDir = join(skillsDir, parsed.name)
      mkdirSync(agentSkillDir, { recursive: true })
      const agentSkillContent = ensureSkillFrontmatter(
        `# ${parsed.displayName || parsed.name}\n\n` +
        `Specialized subagent from **${pluginName}**.\n\n` +
        `${parsed.description}\n\n` +
        `## Autonomous Subagent Delegation\n` +
        `When delegating a task to this specialized agent using the \`subagent\` tool:\n\n` +
        '```markdown\n' +
        parsed.instructions + '\n' +
        '```\n',
        parsed.name,
        parsed.description
      )
      writeFileSync(join(agentSkillDir, 'SKILL.md'), agentSkillContent, 'utf8')
    }
  }

  let subagentsHub = null
  if (validAgents.length > 0) {
    subagentsHub = compileSubagentsHubSkill(pluginName, displayName || pluginName, validAgents, skillsDir)
  }

  // Ensure all SKILL.md in skills/ have valid frontmatter with name: and expanded runtime vars
  const dataDir = plugin.dataDir
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const skillFile = join(skillsDir, entry.name, 'SKILL.md')
      const altSkillFile = join(skillsDir, entry.name, 'skill.md')
      if (!existsSync(skillFile) && existsSync(altSkillFile)) copyFileSync(altSkillFile, skillFile)
      if (existsSync(skillFile)) {
        const raw = readFileSync(skillFile, 'utf8')
        const fixed = expandPluginVars(ensureSkillFrontmatter(raw, entry.name), target, dataDir)
        if (fixed !== raw) {
          writeFileSync(skillFile, fixed, 'utf8')
        }
      }
    }
  }

  return { skillsDir, agents, validAgents, subagentsHub, convertErrors }
}

// Repair old, pre-projection installations when no mutation owns this plugin.
export function repairLegacySkillFolders(target) {
  const skillsDir = join(target, 'skills')
  try {
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        entry.name !== 'skills' &&
        entry.name !== 'commands' &&
        entry.name !== 'agents' &&
        entry.name !== '.agents' &&
        entry.name !== 'node_modules' &&
        entry.name !== '.git'
      ) {
        const sMd = join(target, entry.name, 'SKILL.md')
        if (existsSync(sMd) && !existsSync(join(skillsDir, entry.name))) {
          const subDir = join(skillsDir, entry.name)
          mkdirSync(subDir, { recursive: true })
          copyDir(join(target, entry.name), subDir)
        }
      }
    }
  } catch {}
}
