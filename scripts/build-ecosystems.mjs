import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import ts from 'typescript'

const normalize = text => text.replace(/\r\n/g, '\n')
// All server-side TS is compiled ahead of time; never load a compiler in DSH.
for (const module of ['ecosystems/plugin', 'host/services', 'host/hmr']) {
  const source = new URL('../src/' + module + '.ts', import.meta.url)
  const output = new URL('../src/' + module + '.js', import.meta.url)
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
      console.error('Generated ' + module + ' is stale. Run npm run build:ecosystems.')
      process.exitCode = 1
    }
  } else {
    writeFileSync(output, compiled)
  }
}
