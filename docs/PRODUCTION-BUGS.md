# Production bug report — MMTR memory core

> **English** ｜ [中文](PRODUCTION-BUGS.zh-CN.md)

Field report from a long-running deployment (an always-on companion agent, ~2 months of daily use,
~850 memories, 12–15 sessions/day). Every item below was observed in production data, not hypothesised.
Personal content, identities and infrastructure details have been removed; only the engineering
failure modes, their measurement and the fixes are kept, so the same mistakes can be avoided.

Numbers are round and anonymised; relative timings are preserved.

---

## 1. Time is the single biggest source of memory corruption

An LLM asked to convert "tomorrow at 6:20" into an absolute timestamp will produce plausible-looking
wrong answers. Everything downstream (promises, wake-ups, decay) then inherits the error.

| Observation | Evidence | Fix in this repo |
|---|---|---|
| A scheduled alarm resolved ~133 days into the past, so it fired immediately | stored job `at` = a date four months earlier than intended | time parsing moved into code (`parseWhen`), model only emits natural language |
| Another alarm resolved ~10 days into the future and silently never fired | stored job `at` off by +10.4 days | parser rejects anything more than 30 days ahead |
| Promise due dates landed months off (two cases: −9 months, −10 months) | `due_at` earlier than `created_at` | `makePromise()` validates `due > now`, else downgrades to an observation window |
| The injected "now" block and the day-of-week disagreed with reality | model reasoned "the context says day X but the user says day Y" | the date stamp now always carries `MM-DD + weekday + HH:MM` together |
| Cross-midnight reasoning failed ("that was today" after 00:00) | model mis-dated events around midnight | same as above |

**Lesson:** never let the model compute absolute time. Parse it, validate it, and echo the parsed value back.

---

## 2. The wake-up path is a separate execution branch — and it rots

Scheduled proactive messages ran through a shortcut path instead of the normal turn pipeline.

- **Tool-call leakage.** A leaked `<tool_call name="...">` / `<parameter ...>` block was delivered to the
  end user verbatim. The scrubber existed but only matched the *closed* `<tool_call>` form, so
  attribute-bearing and unclosed variants passed through. Fix: scrub by tag family with attributes,
  and add an assertion test with the real leaked strings.
- **Duplicate storms.** The same alarm was created four times within seconds; each fired and pushed
  four near-identical messages. Fix: dedupe by scheduled time (±90 s) at creation, and dedupe by
  content before publish.
- **No conversation context.** Wake-up turns were generated without recent history, so the agent asked
  a question the user had answered two messages earlier. Fix: inject the last N turns.
- **Stale alarms replay.** A queue entry older than 30 minutes still fired when the worker came back,
  publishing a message scheduled days earlier with its original timestamp. Fix: skip stale entries
  (`now - at > 30 min` → mark done, do not publish).

---

## 3. Client cursor loss replays history (this one looks like a "ghost message")

The event feed filtered only by `at > since`. When a mobile client lost its cursor (reinstall,
`pm clear`, service restart) it requested `since=0` and the server returned the **entire** event buffer —
34 events, 33 of them older than 6 hours. Users saw "messages from three days ago" arriving at night.

Fix: server-side freshness window (6 h) plus an explicit `backfill` flag so the client can render
history without notifying.

**Lesson:** an event feed needs both a cursor *and* a freshness bound; a cursor alone assumes the client
never forgets.

---

## 4. Attachment handling fails silently

| Case | Observed |
|---|---|
| 4 KB text file | read fine |
| 34 KB text file | no content reached the agent |
| 800 KB PDF | no content; agent told the user "I got nothing" |

Two distinct bugs: (a) no size/type ladder — big files just vanish; (b) when the model produced no
text for the turn, the gateway published a **filler placeholder** ("…(she said nothing, maybe thinking)")
as a real message. Four such placeholders were delivered in one night.

Fix: explicit failure surfaces ("this is a PDF, the server has no parser, ask for .txt"), paginated reads
(`from/to/truncated/nextOffset`), never publish an empty turn — retry once for text, then skip.

---

## 5. Extraction prompt vs. extraction *recall* — they are different problems

The initial diagnosis was "the extractor is sanitising content". The data said otherwise:

- After hardening the extraction prompt, stored memories got **more** concrete (share of records with
  explicit detail 5% → 11%, mean record length 92 → 154 chars, hollow euphemisms 10 → 1).
- Yet the agent still said "I only have a vague impression" about an event for which **20 detailed
  memories already existed** in the store, timestamped minutes apart.

So: writes were fine, **retrieval was failing**. Fixes: retry recall with a simplified query, then fall
back to "most recent memories" instead of answering "I can't find it".

**Lesson:** measure write quality and read quality separately, or you will fix the wrong layer.

---

## 6. Extraction needs a hard failure signal, not a soft request

Soft instructions ("do not sanitise", "keep the details") are followed inconsistently. What worked was
a **contract**:

1. The system prompt defines a literal sentinel (`refusesexmemory`) that the extractor may emit *only* if
   it is refusing to record a legitimate intimate scene.
2. The caller treats that sentinel — and any non-JSON response — as an invalid extraction: the write is
   discarded and the same exchange is re-extracted once with a sterner suffix.
3. A second refusal is logged and dropped, leaving the raw text for manual replay.

With the sentinel in place, zero refusals occurred across 83 re-extractions of previously-missed
exchanges, and the recovered records were concrete (acts, body parts, quoted lines).

---

## 7. Dedupe and inflation

- Re-running extraction over old exchanges produced **near-duplicate pairs** for the same scene
  (two records, same minute, same beats, different wording).
- 25 records could be produced for a single 25-minute scene, including one redundant "summary" record
  on top of the itemised ones.
- Compression never ran: level distribution was L0=759 / L1=2 / L2–L3=0, so the store grew ~130
  records per 40 hours with no consolidation.

Fixes shipped: similarity dedupe within a time bucket (keep the richer record), an explicit
`MMTR_AUTO_COMPRESS` gate (off by default — compression must be an operator decision), and a
housekeeping tick that only settles expired promises unless compression is enabled.

---

## 8. Entity extraction invents places out of abbreviations

A conversational abbreviation for "end conversation" was written into memory as **a place name**,
and the fabricated entity was then re-injected on every subsequent turn ("we agreed to meet at
<abbreviation> tomorrow"). One bad entity, propagated forever by the memory layer.

Fix: prompt rule — Latin abbreviations and file extensions are never places/people/organisations —
plus a cleanup pass over existing rows.

---

## 9. Things that were *not* bugs (worth writing down)

- Verbose replies, informal punctuation, in-character tone: product decisions, not defects.
- Session splitting on long conversations: by design, but it produced 12 sessions in 40 hours and made
  per-session summaries redundant with per-turn records — a design tension, not a bug.
- Model thinking in English while replying in Chinese: only worth fixing if the persona depends on
  Chinese prosody; otherwise leave it.

---

## 10. Checklist this deployment settled on

1. Parse and validate every absolute time in code; never trust model-computed timestamps.
2. Scheduled/proactive paths must reuse the normal turn pipeline (tools + scrub + context).
3. Event feeds need freshness bounds, not just cursors.
4. Never publish an empty turn; surface attachment failures explicitly.
5. Separate write-quality metrics from read-quality metrics.
6. Give refusals a sentinel so the caller can invalidate and retry deterministically.
7. Dedupe at write time; make compression an explicit operator switch.
8. Treat abbreviations as non-entities unless proven otherwise.
