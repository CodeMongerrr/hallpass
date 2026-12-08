# AI review: what we have against current practice (December 2026)

Written by the AI seat for CodeMongerrr and the CTO. It covers `packages/ai` and `evals`: how model calls are made, checked, cached and tested, compared with what current guides and papers recommend. Every gap below was checked against the code by a second reader before it went in; gaps that did not hold up are listed at the end.

## In one paragraph

The base is sound. No model call has tools, every structured reply is checked against a schema in code, untrusted text is wrapped and marked, people-facing text has code checks plus a second model pass and a template to fall back on, and there is an offline and a real eval with golden sets. The biggest remaining gaps are operational, not design: the real eval never runs on its own, the daily spend cap covers only translation, and the JSON schemas are sent as hints, not enforced. The parsing, injection and failure-handling gaps found during the review are fixed in the PRs listed below.

## What we have

| Area | Today |
|---|---|
| Model calls | OpenRouter through `fetch`, optionally via Cloudflare AI Gateway. Fast tier Haiku 5.5, smart tier Sonnet 5.5, Gemini Flash Lite fallback. Temperature 0, one jittered retry, one repair turn for bad JSON, then the fallback model (`client.ts`). |
| Structured output | zod schema, sent as `response_format: json_schema` (not strict), checked again in code. |
| Checks on generated text | Code checks for names, numbers, dates, grades, links, phone numbers, pronouns and reassurance (`generate.ts`, `teacher-text.ts`), a second-pass grounding check by a model, and a fixed template when either fails. |
| Untrusted text | `dataBlock` with a per-call nonce, a regex injection detector (English, Hinglish, Hindi), and no tools on any call, so injected text can change wording at most, never actions. |
| Documents | Workers AI `toMarkdown` for DOCX and text PDFs; photos and scans transcribed by a vision model; every field needs a quote found in the text (#102). |
| Caching and cost | D1 caches for insights and translations keyed by an evidence hash, `ai_runs` row per attempt with tokens and cost, a per-school daily cap on translation. |
| Evals | `pnpm eval` offline (inside `pnpm test`) and `pnpm eval --real` (about $0.11 a run). Golden sets: 69 intents, 16 briefs (with #102), 32 messages, 6 insights, translations, 5 teaching actions. |

## Fixed during this review

| PR | What it fixes |
|---|---|
| #95 (merged) | Insights always read as stale: the generator and Backend now share one evidence hash. |
| #99 | Generated messages could guess a child's gender or add "everything else is fine". Caught in code and by the second-pass check. |
| #101 | Audit trace summaries did not know the new document, brief, locale and translation actions. |
| #102 | Brief parser: photos and scans are transcribed instead of described, quotes get exact positions, unclear deadlines ("Friday" that is not a Friday, "agle Somvar", 03/04) become questions, bad scans say so. |
| #107 | Insights turn into reviewable drafts: a recap plan, a reply to the group, practice questions. |
| #109 | Refusals were repaired and retried on another model; cut-off replies went straight to the weaker model; gateway blocks and rate limits fell through to direct OpenRouter; cut-off attempts were logged at $0. All fixed. |
| #110 | Injection hidden by a zero-width space or a Cyrillic letter passed the detector; policy answers had no output filter. Both fixed. |

## Remaining gaps, ranked

Ranked by harm if left, then by effort. Owner is the seat that would make the change.

1. **The real eval never runs on its own.** High impact, small. There is no CI workflow, so prompt changes are only tested when someone remembers `pnpm eval --real`. Practice is to run it on every PR that touches prompts or eval sets, with a separate exit code for provider outages so an outage does not read as a regression ([OpenRouter: gate PRs on evals](https://openrouter.ai/blog/tutorials/how-to-gate-pull-requests-on-llm-evals-in-ci/)). Owner: DevOps (workflow) and AI (exit code). Needs the OpenRouter key as a repository secret.

2. **Spend cap covers translation only.** High, small. Chat routing, extraction, policy answers, digests and insights never check the school's daily cap, so one busy or abused school can spend without limit (rate limits allow about 28,800 routing calls a day per person). Practice is a dollar budget per tenant in front of every call ([Cloudflare AI Gateway spend limits](https://developers.cloudflare.com/ai-gateway/features/spend-limits/)). Fix: one `schoolSpendToday` check in `createHarness`, with the existing fallbacks (rules, templates, English) taking over past the cap. Owner: AI, with Backend passing the cap in.

3. **JSON schemas are hints, not enforced.** High, medium. We send `json_schema` without `strict: true` and without `provider.require_parameters`, so a provider may ignore it and we rely on the repair turn. Enforcing it needs a strict-compatible schema first: zod's output has `$schema`, length limits and optional fields that Anthropic's strict mode rejects with a 400 ([Claude structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs), [OpenRouter structured outputs](https://openrouter.ai/docs/features/structured-outputs)). Fix: a small schema converter in `client.ts`, limits kept in zod, optional fields as nullable, then turn strict on and compare repair rates in `ai_runs`. Owner: AI.

4. **The grounding check is measured only on what it catches.** High, small. The real eval runs the second-pass check on invented drafts but never on known-good ones, so false alarms are mixed with generation errors (drafts sent as written fell to 75% in v5). Practice is to report both catch rate and false-alarm rate for any model judge ([Anthropic: statistical approach to evals](https://www.anthropic.com/research/statistical-approach-to-model-evals)). Owner: AI.

5. **The judge is the same fast model as the writer.** Medium, small. Both the draft and the check run on Haiku with reasoning off; both #32 leaks got past it. Judges are weaker on their own family's output and better when they reason first ([arXiv 2504.03846](https://arxiv.org/html/2504.03846v3)). Fix: a `reason` field first in the verdict schema, or a `MODEL_VERIFY` from another family. Owner: AI, after gap 4 gives a baseline.

6. **Small eval slices, one run each.** Medium, medium. 9 unsafe and 4 Hindi intents; one flaky answer flips the gate. Practice is several runs per case and intervals on small sets ([Anthropic: demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). Fix: `--repeat=N`, and 15 to 20 rows per risky slice. Owner: AI.

7. **No provider prompt caching on chat routing.** Medium, small. Routing runs on every inbound message with a fixed system prompt and examples. Anthropic caching through OpenRouter reads at 0.1x cost for prefixes of 512 tokens or more ([OpenRouter prompt caching](https://openrouter.ai/docs/features/prompt-caching)). Fix: one `cache_control` field for Anthropic models, plus a cached-token column in `ai_runs` to see whether it pays. Owner: AI.

8. **Injection detection is regex only.** Medium, medium. Paraphrases and Kannada or Tamil phrasing are not covered. Prompt Guard 2 (86M, multilingual including Hindi) runs on the Workers AI binding we already have ([model card](https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M), [AI Gateway guardrails](https://developers.cloudflare.com/ai-gateway/features/guardrails/)). Fix: use it as a weak flag only, calibrated on the eval set first. Owner: AI.

9. **Voice notes go to Whisper with audio only.** Medium, small. No voice-activity filter, language or context prompt, so silence can come back as invented text ([Whisper on Workers AI](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)). Voice is not wired into the Worker yet, so this is cheap to fix before it is. Owner: AI.

10. **Smaller items.** Low. `assignment_insights.cost_usd` is never written. Workers AI calls (Whisper, embeddings, `toMarkdown`) do not go through the gateway. The exported harness `generate()` skips the grounding check (no caller today). Language slices are logged but not gated. Owner: AI.

## Checked and dropped

- **Datamarking long documents** ([Spotlighting](https://arxiv.org/abs/2403.14720)): would break the quote check, and no call has tools. Not worth it now.
- **Cutting documents at 60k characters**: briefs are short; revisit if long handbooks come in.
- **Vectorize namespaces per school**: the metadata filter is enough while policy Q&A is not wired in; worth doing before the first real index.

## Sources

- OWASP, [LLM01 Prompt Injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/) (2025)
- Microsoft MSRC, [How Microsoft defends against indirect prompt injection](https://www.microsoft.com/en-us/msrc/blog/2025/07/how-microsoft-defends-against-indirect-prompt-injection-attacks) (2025)
- Debenedetti et al., [Defeating Prompt Injections by Design (CaMeL)](https://arxiv.org/abs/2503.18813) (2025)
- Anthropic, [Reduce hallucinations](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-hallucinations) and [Citations](https://platform.claude.com/docs/en/build-with-claude/citations)
- OpenRouter, [PDF and image inputs](https://openrouter.ai/docs/features/multimodal/pdfs)
- Cloudflare, [AI Gateway caching](https://developers.cloudflare.com/ai-gateway/features/caching/), [DLP](https://developers.cloudflare.com/ai-gateway/features/dlp/), [Workers AI binding through the gateway](https://developers.cloudflare.com/ai-gateway/integrations/aig-workers-ai-binding/)
- Bedrock, [Contextual grounding check](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-contextual-grounding-check.html) (for judge thresholds)
- [HalluVerse-M3](https://arxiv.org/html/2602.06920v1) (hallucination detection is weakest in Hindi and for added sentences)
