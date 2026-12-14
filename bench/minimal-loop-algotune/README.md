# Minimal loop vs resuming the session: AlgoTune, 11 tasks

**Question.** When a coding agent stops with time left, most people resume its session and ask for more. FlowCrew
instead starts a fresh session each round from the same brief, the current code and the failing check output, and runs
the required check itself after every round. Same agent, same start, same time: how fast is the delivered code, and how
many tokens does each spend?

**Setup.**
- 11 AlgoTune tasks (make `solver.py` faster while staying correct). Both arms start from the same code: the solver a
  bare Codex session delivered when it stopped by itself.
- Both arms get the same time limit per task (the time the bare session had left, 6.9 to 39.6 min), the same Codex
  model, reasoning effort, tools, skills and configuration; what differs is the prompt text and FlowCrew's own
  invocation flags.
- **Resume:** `codex exec resume` on that bare session, with one message stating the remaining time.
- **FlowCrew:** the minimal loop, `runDurationMs` = the time limit, one required command that checks the solver is
  correct on the training problems, a result declared with `continue: true`, no review.
- Speed: each pair of delivered solvers timed against each other, call by call, on a fresh draw of held-out problems
  that neither arm could reach. Ratio = resume's time / FlowCrew's time, so above 1× means FlowCrew's solver is faster.

**Result.**

| | Resume the session | FlowCrew minimal loop |
|---|---|---|
| Speed of the delivered solver | 1× | 0.95× (95 % CI 0.78×–1.17×); faster on 6 of 11 tasks |
| Input tokens, all 11 tasks | 116.2 M | 58.5 M (0.50×) |
| Uncached input tokens | 2.06 M | 1.44 M (0.70×) |
| Output tokens | 0.67 M | 0.68 M |
| Deliveries checked by the engine | not checked | 11 of 11, all passed |
| Wall time, all 11 tasks | 256 min | 273 min (9 min of it is the final check running past the limit) |

The speed difference is within noise. One task, lti_simulation (0.46×), carries most of it: the resumed session found
a trick that reuses its previous output's memory, which works only because the caller discards each output. Without it the mean is 1.03×.

**Per task.**

| Task | Time limit (min) | Fresh sessions | Speed vs resume (direct) | Input tokens, resume | Input tokens, FlowCrew | Output tokens, resume | Output tokens, FlowCrew |
|---|---:|---:|---:|---:|---:|---:|---:|
| fft_real_scipy_fftpack | 6.9 | 1 | 1.23× | 3.60 M | 0.85 M | 16k | 18k |
| pde_heat1d | 23.2 | 2 | 0.81× | 11.20 M | 4.56 M | 59k | 59k |
| set_cover_conflicts | 14.6 | 2 | 1.04× | 9.56 M | 2.50 M | 38k | 38k |
| ode_seirs | 16.1 | 1 | 0.90× | 10.49 M | 4.11 M | 40k | 42k |
| wasserstein_dist | 22.4 | 1 | 0.76× | 8.76 M | 5.46 M | 60k | 58k |
| capacitated_facility_location | 36.0 | 2 | 1.01× | 13.28 M | 7.64 M | 84k | 96k |
| matrix_multiplication | 11.1 | 1 | 0.96× | 7.94 M | 1.63 M | 26k | 30k |
| lti_simulation | 39.6 | 2 | 0.46× | 16.66 M | 11.09 M | 106k | 102k |
| ode_stiff_robertson | 28.7 | 2 | 1.11× | 9.33 M | 5.71 M | 74k | 72k |
| count_riemann_zeta_zeros | 37.0 | 2 | 1.17× | 15.44 M | 10.06 M | 100k | 96k |
| cumulative_simpson_multid | 27.7 | 2 | 1.44× | 9.90 M | 4.90 M | 64k | 70k |

**Limits of this result.**
- One run per task and arm, 11 tasks. These tasks were also used while developing the loop, so they are not held out.
- On most tasks the first session used nearly all the time: 18 sessions ran over 11 tasks, and a second session changed
  the solver on only one task. This benchmark mostly shows the cost of carrying a long session forward, not the value
  of retrying after a failed check.
- Codex shows the model a recommended-plugin catalogue fetched from its service; it changed over the day, so some
  sessions of the two arms saw different catalogues.
- For lti_simulation the first held-out draw was discarded before grading because every solver graded on it,
  including the starting solver, failed one timed call; a fresh draw was used.
