---
name: swarm
description: Run a pi-swarm, a team of 2–4 pi agents working the SAME problem in parallel on a shared message board, where disagreements are settled by running something (a repro, a test, a recomputation) rather than by debate. Use when Mark says "swarm", "team of agents", "agents on a board", or wants several local-model agents to review, find bugs in, or build one thing together. Works from Claude Code (drives pi in tmux) and from a pi agent (same steps via bash).
---

# Running a pi-swarm

A **swarm** is a team of peer agents, not a pipeline. Every member gets one goal. They post
to a shared board, and **a claim only counts once a different member has re-run its
evidence** (CONFIRMED / REFUTED). This is Mark's model (2026-12-19). It comes from
Hugging Face's SmolSwarm-9B and the `pi-swarm` extension. Research and trial results:
`~/local-project/llm-dashboard/repo/wiki/models/smolswarm-9b.md` and
`.../wiki/topics/agent-teams.md`.

**Good fits:** a review or bug hunt (static plus node-level), a build with a test suite,
anything whose answers can be checked by running code.
**Poor fits:** problems that need live docker, a browser or a real deployment (trial 1
missed the one critical bug, which only showed live); one long chain of reasoning;
interactive work with Mark.

## 0. Preconditions

- `pi list` shows `git:github.com/huggingface/pi-swarm` (installed 2026-12-19). If not,
  install it with `pi install git:github.com/huggingface/pi-swarm` (Node ≥ 22.19, pi ≥ 1.9).
- The model's engine is up: `curl -s 127.0.0.1:1245/engines/status`. The default is
  `qwen4-35b-a3b` (resident, ~111 t/s across 4 streams). Name it explicitly; don't use
  `auto`.
- Four members compete with Mark's own sessions on the engine. Tell him when you launch.

## 1. Isolate: a scratch clone, never the real repo

pi-swarm makes worktrees and `swarm/<run-id>/*` branches. Keep them out of the real repo.

```bash
S=<scratchpad or other scratch dir>
git clone -q <repo> $S/swarm-<name> && cd $S/swarm-<name>
git checkout -q -b <name>-base <commit>          # the exact code to work on
# gitignored deps (node_modules, .venv) are NOT in member worktrees
# (<repo>/.pi/swarms/<run>/worktrees/<member>). For node, a root symlink makes them
# resolvable by walking up from any worktree:
cp -a <repo>/backend/node_modules backend/ && ln -s backend/node_modules node_modules
printf '/node_modules\n.pi/\n' >> .git/info/exclude
(cd backend && npm test)                          # baseline must be green; record it
```

## 2. Settings: `.pi/swarm.json` in the clone

```json
{ "maxActiveTurns": 4, "timeLimitMinutes": 90, "warnMinutes": 10, "finalMinutes": 3,
  "keepGoing": true, "merge": "user",
  "board": { "maxLen": 4000, "minPostGapS": 5, "maxPosts": 80, "wake": ["mention"] } }
```

`maxActiveTurns` defaults to 2. Set it to 4 so the members really run in parallel.
`merge: user` means nothing merges without Mark. All options are in
`~/.pi/agent/git/github.com/huggingface/pi-swarm/docs/swarm-md.md`. That doc also
explains how to override member prompts with a `SWARM.md`.

## 3. The goal file: `SWARM-GOAL.md`, committed in the clone

Members work in worktrees of the branch, so the goal must be **committed**. Untracked
files are invisible to them. Write it like a pi brief, plus the swarm's evidence rules:

- **The question**, open-ended. For a review: "What is wrong with this change, or what
  will break in real use? Not style nits."
- **The scope**: commit range, spec files, what each part does.
- **The evidence rule** (the heart of a swarm):
  1. Every claim is proven by an artifact committed on the team branch. For a review,
     that is a reproducing test under e.g. `test/swarm-findings/` that exits non-zero
     while the bug is present.
  2. A **different member** must re-run it and check it against the spec, then post
     CONFIRMED (saying what they ran) or REFUTED (with evidence). *"If you disagree, do
     not argue: validate. Run something."*
- **The deliverable**: one file at the repo root (e.g. `SWARM-FINDINGS.md`) with severity,
  file:line, user impact, test file and who confirmed each finding, plus a separate list
  of refuted findings with reasons.
- **Rules**: no production fixes (for a review); the existing suite must stay green; no
  docker, network, systemd, GPU processes or `sleep`; work only in your own worktree or
  the team branch.
- **Do NOT anchor it.** Leave out suspected bugs, earlier review results and what the
  builder claimed. The point is independent eyes.

For a **build**, replace the evidence rule with: workers land commits with tests, the
verifier re-runs the full suite on the team branch's latest commit, and a disagreement
about behaviour is settled by a test that both sides run.

## 4. Launch (interactive only: `/swarm` needs the TUI; `pi -p` cannot run it)

```bash
cd $S/swarm-<name>
tmux new-session -d -s swarm-<name> -x 220 -y 60 -c "$PWD" \
  "pi --provider llama-server --model qwen4-35b-a3b --name swarm-<name>; exec bash"
# WAIT until pi is ready. Keys sent during startup are LOST (it happened in trial 1):
until tmux capture-pane -p -t swarm-<name> | grep -q 'qwen4-35b-a3b'; do sleep 3; done; sleep 10
tmux send-keys -t swarm-<name> '/swarm <one line: read SWARM-GOAL.md first; suggested team split>'
tmux send-keys -t swarm-<name> Enter          # send Enter separately
```

- Suggest the team in that line: e.g. "3 workers on different parts who each write
  repros and cross-check each other, plus a verifier who re-runs every repro and the
  full suite". The session model (the coordinator) writes the plan and briefs.
- Wait for the menu (`Start swarm …? → Start`), read the briefs with
  `tmux capture-pane -p -t swarm-<name> | tail -60`, then
  `tmux send-keys -t swarm-<name> Enter` to start. Use "Edit a brief" if a brief leaks
  hints or misreads the goal.
- Mark watches with `tmux attach -t swarm-<name>`: `alt+s` opens the board, `alt+w`
  toggles the status panel, Ctrl-b d detaches. **Never press Ctrl-c or Esc in that
  window.**

## 5. Wait and monitor

The run dir is `.pi/swarms/<run-id>/`: `board.jsonl` (posts), `plan.json`,
`members.json`, `sessions/`, and finally **`results.json`** (outcome, summary, per-member
tokens, posts, wakes, tool errors). Wait in the background for `results.json`:

```bash
D=$(ls -d $S/swarm-<name>/.pi/swarms/*/ | tail -1)
until [ -f "$D/results.json" ]; do sleep 10; done   # run_in_background in Claude Code
```

The `costUsd` fields are pi's notional pricing. Local runs cost nothing.

## 6. Check the result yourself before reporting

Local models can be confidently wrong, and so can a whole team of them.

1. Read `results.json` (`outcome`, `summary`) and the deliverable on the team branch:
   `git show swarm/<run-id>/main:SWARM-FINDINGS.md`.
2. **Re-run every repro yourself** on the team branch. To learn whether bugs are still
   live, also copy the repros onto the repo's current HEAD and run them there. A repro
   that fails on HEAD may just be **stale**: it calls an old function signature after a
   fix. Read the failure output before calling it a live bug.
3. Compare against any ground truth you have (an earlier Opus or live review) and
   report: matched, missed, new, false positives.
4. Nothing merges into the real repo without Mark (`merge: user`).

## 7. Report to Mark and record it

- Report wall time, outcome, findings (confirmed, refuted, verified by you or not),
  what was missed and why (e.g. "needed live docker"), and leftover sessions and
  branches.
- Add the run to the wiki: the trial section in `wiki/models/smolswarm-9b.md` (or a new
  eval page), a line in `wiki/log.md`, then commit.
- Clean up when Mark is done looking: `tmux kill-session -t swarm-<name>`, then remove the
  scratch clone.

## Known gotchas

- Keys sent while pi starts are dropped. Wait, and send the text and Enter separately.
- Member worktrees live deep under `.pi/swarms/…`, which is long enough that headless
  Chrome fails (XDG socket path length). Browser smokes won't run inside a swarm.
- Gitignored deps are missing in worktrees (see step 1).
- `read_board` polling and `sleep` count as waits, and the third wait ends a member's
  turn. This is by design, so members must post work, not idle.
- A coordinator may reassign work mid-run when a member is heads-down. That's fine;
  check the board for duplicates.
- Trial 1 (daily-briefing Phase 5, 2026-12-19): 48 min, 6 confirmed findings (1 matched
  Opus, 5 new and real), missed the live-only critical. Still open: whether a board beats
  3 independent reviewers with no board.
