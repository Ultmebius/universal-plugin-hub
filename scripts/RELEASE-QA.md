# Universal Plugin Hub 2.0.0 release checks

Run these from the candidate checkout with the release development dependencies installed.
Use the same source, lockfile, generated client and package version throughout verification.
After any file or version change, repeat the gate on the new candidate.

```sh
npm run check:types
npm run check:types:host
npm run check:client
npm run check:ecosystems
node scripts/check-release.mjs
npm pack
```

The runner invokes **every** test file once. Stage 1 runs the icon suite on its own,
including the original 500 ms wall-clock budget for 200 warm requests. Avoid other
heavy jobs on the same machine during the timing checks. On Windows, stage 2 isolates the lifecycle suite with the existing 150 ms active-lock fast-fail gate. Stage 3 runs all remaining suites.
Record both summaries and require exit 0. Ordinary parallel runs also check that
each of the 200 responses reuses the same bytes, that the LRU does not grow, that
sibling previews are not materialized, and that the CPU budget is met. A parallel
pass alone is not a latency sign-off.

## Test the exact package

Record the SHA-256 of the resulting TGZ and compare every installed regular file
to its archive entry. Generate a ZIP from those **same** package files and compare
their bytes as well. Do not point a test profile at an older linked development
worktree. Keep credentials, service URLs with tokens, and personal settings out
of reports.

Run each row on both **DSH 0.2.2-rc.5** and **DSH 0.3.0-alpha.1**. Use disposable
homes for DSH, Skills, Codex, Claude Code and application data; host processes,
browser profiles and working directories must not use personal configurations.
Run only synthetic commands or loopback fixtures. Never import real credentials.

| Environment | Required checks |
| --- | --- |
| Desktop CLI | Fresh install, 1.6.1 → candidate, 1.7.0 → candidate, rollback to 1.7.0; compare files, approvals and fixture data after upgrade and rollback; run peers check. |
| Desktop linked source | Cold-start the 1.7.0 link, replace only that source with the candidate, then roll back without losing a newly added fixture Skill. Inspect sidebar, Skills, market and MCP. |
| Desktop renderer | Verify real bidirectional native switches, no duplicate MCP connections, actual harmless Hook subprocess and a real LSP hover. Check 100/125/150% scaling, both themes, narrow and wide windows and observer cleanup. |
| Web | Open the actual host in a clean browser context. Check sidebar, LSP hover, the native/Hub shared list, edits, same-name independent switches, and deletion of only the selected source. |
| Both renderers | Cancel local execution before launch, round-trip argument fields through JSON, probe/save/edit a working directory containing spaces, and verify it from the child process. Test a synthetic HTTP Bearer token, edit without retyping, and require re-entry on URL change. |
| DSH 0.3 only | Verify that Hub opens the MCP form directly without an import action. Import synthetic Codex and Claude Code records on the DSH Connectors page. Verify each server appears once in Hub, secrets stay hidden and enabling a local process requires confirmation. With Connectors off, unknown expressions must remain read-only. |

A successful save with status `scheduled` does **not** prove live activation.
Observe the corresponding `/apply-status` outcome and inspect the actual child
or loopback server. Record restart-required, rejected and failed outcomes separately.
Report mocked OAuth phases separately from real third-party sign-in. An isolated
Electron window is not a sign-off on a user’s running production GUI.
