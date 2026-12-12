// One patch owner for all Hub registrations. DSH-managed rows never enter this writer.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as yaml from 'js-yaml'
import { cordisPatchPath } from './lsp.js'

/** Sentinel wrapper distinguishing DSH `!!js` YAML expressions from plain objects. */
class CordisJsExpr {
  constructor(expr) {
    this.expr = expr
  }
}

// DSH's Cordis loader (@deepseek-ai/cordis-plugin-include) extends YAML with `!!js` scalar expressions.
const CORDIS_JS_TAG = yaml.defineScalarTag('tag:yaml.org,2002:js', {
  resolve: (source) => new CordisJsExpr(source),
  identify: (value) => value instanceof CordisJsExpr,
  represent: (value) => value.expr,
})

const CORDIS_LOAD_SCHEMA = yaml.CORE_SCHEMA.withTags(CORDIS_JS_TAG)
const CORDIS_DUMP_SCHEMA = yaml.DUMP_SCHEMA.withTags(CORDIS_JS_TAG)

// js-yaml v4 (used by DSH's loader) rejects unquoted empty `!!js` scalars; force single quotes when empty.
// js-yaml 5.3 uses a Style object while 5.4+ uses numeric SCALAR_STYLE values.
function quoteEmptyJsTags(docs) {
  yaml.visit(docs, (node) => {
    if (node.kind === 'scalar' && (node.tag === '!!js' || node.tag === 'tag:yaml.org,2002:js') && node.value === '') {
      if (node.style && typeof node.style === 'object') {
        node.style.singleQuoted = true
      } else {
        node.style = yaml.SCALAR_STYLE.SINGLE_QUOTED
      }
    }
  })
}

/** Extract a concise single-line YAML parse location and reason for UI error toasts. */
function formatCordisYamlError(error) {
  const reason = typeof error?.reason === 'string' && error.reason.trim()
    ? error.reason.trim()
    : String(error?.message || error || '').split(/\r?\n/)[0].trim()
  const mark = error?.mark
  if (mark && Number.isInteger(mark.line) && Number.isInteger(mark.column)) {
    const loc = `第 ${mark.line + 1} 行第 ${mark.column + 1} 列`
    return reason ? `${loc}：${reason}` : loc
  }
  return reason
}

export function loadCordisPatch(file) {
  let source
  try {
    source = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw new Error(`无法读取 ${file}，已中止写入以保护现有配置。`, { cause: error })
  }
  // Strip UTF-8 BOM once: Windows Notepad writes one, and js-yaml v5 rejects BOM before comments.
  const text = source.charCodeAt(0) === 0xFEFF ? source.slice(1) : source
  // js-yaml can reject an empty stream. An explicit null value is still a document.
  if (text.split(/\r\n?|\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line))) return []

  let parsed
  try {
    parsed = yaml.load(text, { schema: CORDIS_LOAD_SCHEMA })
  } catch (error) {
    const detail = formatCordisYamlError(error)
    const suffix = detail ? `（${detail}）` : ''
    throw new Error(`无法解析 ${file}${suffix}，已中止写入以保护现有配置。请通过 DSH 配置文件手动修改。`, { cause: error })
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${file} 的顶层必须是数组，已中止写入以保护现有配置。`)
  }
  return parsed
}

let PATCH_TMP_SEQ = 0
let ACTIVE_CORDIS_BATCH = null

function readCordisPatchRaw() {
  try {
    return loadCordisPatch(cordisPatchPath())
  } catch {
    return []
  }
}

function writeCordisPatchRaw(patch) {
  const file = cordisPatchPath()
  // A tolerant read can return [] for a damaged document.
  // Check the on-disk document before any mutation can replace it.
  loadCordisPatch(file)
  mkdirSync(dirname(file), { recursive: true })
  const content = yaml.dump(patch, {
    schema: CORDIS_DUMP_SCHEMA,
    indent: 2,
    lineWidth: -1,
    transform: quoteEmptyJsTags,
  })
  const seq = (PATCH_TMP_SEQ = (PATCH_TMP_SEQ + 1) & 0xffffff).toString(36)
  const tmp = join(dirname(file), `.cordis.patch.${process.pid}.${Date.now().toString(36)}.${seq}.tmp`)
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

export function readCordisPatch() {
  if (ACTIVE_CORDIS_BATCH) {
    return (ACTIVE_CORDIS_BATCH.patch ??= readCordisPatchRaw())
  }
  return readCordisPatchRaw()
}

export function writeCordisPatch(patch) {
  if (ACTIVE_CORDIS_BATCH) {
    ACTIVE_CORDIS_BATCH.patch = patch
    ACTIVE_CORDIS_BATCH.dirty = true
    return
  }
  writeCordisPatchRaw(patch)
}

export function withCordisPatchBatch(fn) {
  if (ACTIVE_CORDIS_BATCH) return fn()
  const batch = { patch: null, dirty: false }
  ACTIVE_CORDIS_BATCH = batch
  let completed = false
  try {
    const result = fn()
    completed = true
    return result
  } finally {
    ACTIVE_CORDIS_BATCH = null
    if (batch.dirty && batch.patch !== null) {
      if (completed) writeCordisPatchRaw(batch.patch)
      else {
        try { writeCordisPatchRaw(batch.patch) } catch {}
      }
    }
  }
}
