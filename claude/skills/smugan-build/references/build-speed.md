---
id: build-speed
reviewed_at: 2026-11-24
coverage: "Rust and TypeScript inner loop, Tauri apps, E2E selection; measure before keeping a change"
---

# Keep the edit, check and test loop short

Inference takes most of an agent's runtime (71-98%, arXiv 2605.26297; a
median 88% in Copilot sessions, arXiv 2608.00101), and a build the model
waits on adds to it. Pay for the narrowest check that proves the change.

- In the loop, `cargo check -p <crate>` instead of `cargo build`: it skips
  code generation and linking. Build only to run the binary.
- Test only the crate the change touched (`cargo test -p <crate>`); the
  workspace suite is for the end of the task and CI.
- Never two cargo commands at once on the same target folder: the second
  waits for the lock ("Blocking waiting for file lock", rust-lang/cargo#15396)
  and the turn pays both. rust-analyzer is one of them.
- Reuse the running dev server (vite, `tauri dev`, `wrangler dev`) instead of
  restarting it: a restart repeats the cold build and can leave the old
  process holding the port and its memory.
- TypeScript: `tsc -b` only on the package the change touched, not the whole
  monorepo.

## E2E without dead time

- Test the logic in the Rust commands and at the IPC boundary (the
  `#[tauri::command]` functions and what crosses `invoke`): milliseconds each.
- Real end-to-end only for the critical journeys: sign-in, the main CRUD,
  payment.
- One server for the whole run (Playwright `webServer` with
  `reuseExistingServer`), never one per test.
- Each test owns its state (data, storage, account), so none waits on another.
- Wait for a condition, never for time: a locator, an event, or polling with a
  deadline (Romano et al., ICSE 2021: 45% of flaky UI tests come from waiting
  on asynchronous work). The `fixed-wait` check blocks a new fixed wait.
