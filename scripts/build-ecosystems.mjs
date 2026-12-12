import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import ts from 'typescript'

const source = new URL('../src/ecosystems/plugin.ts', import.meta.url)
const output = new URL('../src/ecosystems/plugin.js', import.meta.url)
const normalize = text => text.replace(/\r\n/g, '\n')
const compiled = ts.transpileModule(normalize(readFileSync(source, 'utf8')), {
  fileName: source.pathname,
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    strict: true,
    newLine: ts.NewLineKind.LineFeed,
  },
}).outputText

if (process.argv.includes('--check')) {
  if (!existsSync(output) || normalize(readFileSync(output, 'utf8')) !== compiled) {
    console.error('Generated ecosystem module is stale. Run npm run build:ecosystems.')
    process.exitCode = 1
  }
} else {
  writeFileSync(output, compiled)
}
