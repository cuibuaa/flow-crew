# Minimal loop vs resuming the session: SWE-bench Verified

**Question.** Same comparison as the [AlgoTune notes](../minimal-loop-algotune/README.md), on real bug-fix tasks: when a
coding agent stops with time left, resume its session, or let FlowCrew start a fresh session each round and run a check
itself? Same agent, prompt and time: how many fixes pass the hidden tests, and how many tokens does each spend?

**Setup.**
- 12 SWE-bench Verified instances (django 6, sphinx 3, matplotlib 2, sympy 1), drawn with a fixed seed from 40 that
  were not used in any earlier evaluation. Graded on the original hidden tests and on strengthened hidden tests
  (SWE-ABS); a fix counts only if it passes both. Neither arm could see any hidden test.
- Both arms start from the issue text with the same prompt bytes, the same Codex model and reasoning effort, web search
  off, and 20 minutes per instance.
- **Resume:** `codex exec`; whenever the session stopped with at least a minute left, `codex exec resume` on that
  session with one message stating the remaining time.
- **FlowCrew:** the minimal loop, `runDurationMs` = 20 minutes, a result declared with `continue: true`, no review, and
  one required command: run the repository's existing tests for the source files the change touches, plus tests the
  author added, and fail only on tests that pass on the base commit and fail on the change (or added tests that fail).
  The author could read and run the same script.
- Tokens: both arms counted from the Codex session records of every session.

**Result.**

| | Resume the session | FlowCrew minimal loop |
|---|---|---|
| Fixes passing the hidden tests | 6 of 12 | 5 of 12 |
| Input tokens, all 12 instances | 75.1 M (73.5 M cached) | 33.8 M (31.7 M cached), 0.45× |
| Output tokens | 0.51 M | 0.41 M |
| Deliveries that passed their check | not checked | 12 of 12 |

The arms agree on 11 of 12 instances. On the one that differs (sphinx-8459), FlowCrew's first session also edited a
second file that the strengthened tests reject; later rounds kept that edit. Exact McNemar p = 1.0: no measurable
difference in fixes.

| Instance | Resume fixed | FlowCrew fixed | Resumes | FlowCrew rounds | Input tokens resume / FlowCrew (M) |
|---|---|---|---|---|---|
| django-11999 | no | no | 6 | 2 | 3.80 / 1.10 |
| django-12273 | no | no | 1 | 3 | 6.30 / 5.99 |
| django-12304 | no | no | 7 | 2 | 4.92 / 0.74 |
| django-13279 | yes | yes | 5 | 4 | 7.27 / 2.55 |
| django-14311 | no | no | 6 | 4 | 3.85 / 2.46 |
| django-14787 | yes | yes | 10 | 3 | 7.39 / 1.45 |
| matplotlib-20676 | no | no | 4 | 4 | 5.21 / 3.02 |
| matplotlib-20859 | yes | yes | 6 | 2 | 9.56 / 0.99 |
| sphinx-8459 | yes | no | 5 | 3 | 5.94 / 5.12 |
| sphinx-9258 | yes | yes | 6 | 3 | 5.91 / 3.78 |
| sphinx-9698 | yes | yes | 5 | 3 | 6.53 / 2.45 |
| sympy-13757 | no | no | 1 | 4 | 8.45 / 4.17 |

**Limits.**
- One run per instance and arm, 12 instances: a difference of one or two fixes is noise.
- The check never failed: in all 37 FlowCrew rounds it passed, so every later round was an improvement round after a
  pass. These runs measure the token cost of fresh sessions, not the value of retrying after a failed check.
- The check is a simple rule with known gaps: it treats a parametrized test's cases as one test, and counts a test
  skipped on the base commit that fails on the change as a new failure.
- FlowCrew's Codex sessions kept their session records (no `--ephemeral`) so their tokens could be counted the same way
  as resume's.
- Wall time is not compared: the arms ran at different times with different concurrency.

## With the issue's tests visible: 28 more bug fixes

**Why.** In the 12 runs above the check never failed, because no existing test covers the issue. Here the agent gets
the issue's own tests, as a user who writes acceptance tests would provide them, so a check can fail when the fix is
incomplete.

**Setup.** The other 28 instances of the same draw of 40, with the same agent, prompt, limits and token counting as
above. Both arms start with the instance's original test patch applied and one more sentence in the prompt naming
those tests: make them pass without breaking existing tests. FlowCrew's required command fails if any test that the
patch added or changed fails, or if a test that passes on the base commit fails on the change. Graded as above; the
strengthened tests stay hidden. The resume arm's tree was saved at every stop and checked afterwards with the same
script, outside its time.

**Result.**

| | Resume the session | FlowCrew minimal loop |
|---|---|---|
| Fixes passing the hidden tests | 19 of 28 | 19 of 28 |
| Input tokens, all 28 instances | 142.0 M (138.7 M cached) | 92.2 M (88.2 M cached), 0.65× |
| Output tokens | 1.08 M | 0.86 M |
| Deliveries that passed their check | not checked | 24 of 28 |

The arms differ on two instances, one each way: no measurable difference. In every run where the visible tests could
run, the agent had made them pass before it first stopped, so FlowCrew never had to retry after a failed check. Of the
four deliveries that did not pass their check, two are django instances where the test runner could not start in this
benchmark's environment (no test produced a result, in both arms), and two are sympy instances where the check was still
running when the benchmark's outer time limit stopped the run; both of those were correct.

| Instance | Resume fixed | FlowCrew fixed | Resumes | FlowCrew rounds | FlowCrew check at delivery | Input tokens resume / FlowCrew (M) |
|---|---|---|---|---|---|---|
| django-11206 | no | no | 6 | 3 | passed | 5.17 / 3.30 |
| django-11276 | no | no | 2 | 2 | runner could not start | 4.75 / 5.85 |
| django-11333 | yes | yes | 7 | 2 | passed | 4.96 / 2.28 |
| django-11490 | yes | yes | 1 | 2 | passed | 7.07 / 4.92 |
| django-11734 | yes | yes | 1 | 2 | passed | 4.83 / 3.95 |
| django-11815 | no | no | 4 | 3 | passed | 5.18 / 3.76 |
| django-12155 | yes | yes | 4 | 2 | passed | 4.39 / 0.62 |
| django-12663 | yes | yes | 0 | 2 | passed | 3.69 / 6.07 |
| django-13012 | no | no | 0 | 2 | runner could not start | 4.55 / 4.41 |
| django-13028 | yes | yes | 8 | 2 | passed | 4.93 / 3.80 |
| django-13297 | yes | yes | 1 | 2 | passed | 4.14 / 2.20 |
| django-13346 | yes | yes | 1 | 2 | passed | 8.37 / 4.37 |
| django-13410 | yes | no | 6 | 3 | passed | 4.16 / 1.65 |
| django-14122 | yes | yes | 1 | 2 | passed | 3.33 / 3.50 |
| django-14855 | yes | yes | 11 | 2 | passed | 6.33 / 2.66 |
| django-15128 | no | no | 2 | 1 | passed | 4.07 / 1.05 |
| django-15280 | yes | yes | 1 | 2 | passed | 4.44 / 5.37 |
| django-15863 | no | no | 3 | 3 | passed | 4.02 / 3.31 |
| django-16938 | yes | yes | 9 | 2 | passed | 4.28 / 2.77 |
| matplotlib-22865 | yes | yes | 6 | 3 | passed | 4.46 / 2.32 |
| sphinx-7440 | yes | yes | 2 | 1 | passed | 5.29 / 0.77 |
| sphinx-8056 | yes | yes | 7 | 2 | passed | 5.55 / 1.13 |
| sphinx-9591 | yes | yes | 5 | 3 | passed | 6.45 / 2.77 |
| sphinx-9602 | no | no | 3 | 2 | passed | 4.94 / 3.73 |
| sympy-13615 | no | yes | 3 | 1 | stopped at the harness limit | 7.84 / 5.26 |
| sympy-15875 | yes | yes | 1 | 1 | stopped at the harness limit | 5.20 / 5.68 |
| sympy-18763 | no | no | 3 | 2 | passed | 5.13 / 1.40 |
| sympy-22714 | yes | yes | 6 | 2 | passed | 4.55 / 3.35 |

**Limits.** One run per instance and arm. The two runner failures and two outer-limit stops are harness problems, not
agent results. With a strong agent that runs the tests itself, these runs measure the cost of fresh sessions, not the
gain from retrying after a failed check.
