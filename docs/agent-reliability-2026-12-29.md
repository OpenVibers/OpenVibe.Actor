# Agent reliability checks, 2026-12-29

This round addresses three reproducible gaps at base `9a9f0a88`. The previous round, PR #669, already handled malformed arguments, action ordering and duplicate memories at capacity.

| Evidence | Change | Measured result |
| --- | --- | --- |
| Three equal inputs with different nested object key order execute three times; computer batches have the same problem. Two equivalent legacy checkpoint entries are counted separately. | One deterministic call key for ordinary calls, batch steps and recovery; restored counts combine equivalent object inputs. Array order and value types remain distinct. | The third equivalent call is refused after two executions; a resumed run with two prior executions runs none. |
| A fixture with 12 pairs of 4,000-character arguments and 2,000-character results has 75,133 serialized request characters, but the old trigger sees only 24,678. | Count tool-call payloads along with content before shortening older results. | Four results shortened; 6,340 content characters saved (serialized request 75,133 → 68,801). Latest eight results and every call remain intact. This is a character measure, not provider token usage. |
| Cyrillic, Arabic, Greek and Japanese queries plus both directions of composed/decomposed accents fail to select the matching memory. | NFC normalization and Unicode letter/mark/number tokens in lexical recall. | All six fixtures rank the matching note above nine newer unrelated notes. |

Repetition counts remain in the existing checkpoint `counts` entries and are normalized on restoration; no checkpoint version change is needed. Context compaction creates only the outgoing view, retaining original messages and evidence. Unicode normalization affects matching only; stored memory text and ownership/status filters remain unchanged.

## Research and reuse

Six research-tool questions covered personal AI memory tools, agent tool loops, computer use, repeat-call identity, context sizing and multilingual recall. GitHub search/release APIs and harness web search supplemented OpenVibe Search, GitHub and Hacker News results. DeepSeek Search returned HTTP 402. The full research log is `~/openvibe/research/improve/2026-12-29-actor.md`.

- [Pydantic AI](https://github.com/pydantic/pydantic-ai/tree/34df41b2ddbf0a215ce536bb123d98abb1a7915a), MIT: `detect_loops/_capability.py` compares structured calls using sorted-key JSON; scripted-model tests assert when detection happens. This informed call identity and integration tests.
- [Agent-S](https://github.com/simular-ai/Agent-S/blob/60e345d41f797744a049ca47f549c26622a115ef/gui_agents/s3/agents/worker.py), Apache-2.0: its worker budgets recent images separately from text. This informed complete payload accounting while preserving recent results. No image-pruning code was adopted.
- [Mem0](https://github.com/mem0ai/mem0/tree/01e71093f862b7a76d83384433f7be3a955da06e), Apache-2.0: read the hybrid search path, BM25 scorer and reranker integration tests. Their explicit relevance ordering informed the recall fixtures. Actor retains its lightweight lexical ranking.

Design ideas only: no third-party code or dependencies copied.

## Validation and remaining scope

The four targeted files failed before the production changes and passed after them: `runtime-loop`, `computer-batch`, `context-edit`, and `memory`. The adjacent regression run passed 11 more files: checkpoint attribution/recovery/stale attempts, code-mode, resume code-mode allow-lists/choices, memory capacity/forget/loop/one-store and runtime subagents. The runner skipped the four unchanged targeted files already green: 15 distinct test files passed in total. Commands and results are recorded in the PR; the full repository suite remains the pipeline's check.

The portal snapshot contained 62 Actor-named harness jobs (48 done, nine failed, three stopped, one budget-stopped and one running). These are harness outcomes, not Actor product failure rates. The relevant recorded Actor incident was a resolved runner-credit failure.

Local recall still considers only the newest 300 active rows, below the 500 personal-memory cap. Semantic retrieval, translation, CJK word segmentation, screenshot pruning and result-content loop detection remain separate work. Context compaction is still a heuristic, not a hard context-window limit.
