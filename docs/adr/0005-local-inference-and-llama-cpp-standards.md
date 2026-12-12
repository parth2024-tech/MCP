# 5. Local LLM Inference and llama.cpp Engineering Standards

Date: 2026-12-12

## Status

Accepted

## Context

Local-inference guidance accumulated across chat sessions drifts quickly: agents hallucinate
`llama-server` flags, quote roofline ceilings as expected throughput, quantize KV caches that
should stay in `f16`, and recommend free notebook GPUs for serving workloads. Those rules need
one durable, verified home that `rag_query` retrieves consistently across Antigravity, Cursor,
and Claude Code, without growing the eight native active-skill mounts
(`config/active-skills.txt` -> `~/.agents/skills`, `~/.claude/skills`, `~/.cursor/skills`).

This ADR is the Tier-1 (`docs/`) source of truth for local LLM inference and llama.cpp tuning;
the corpus-only companion skill `skills/llm-inference-tuning/SKILL.md` is its checklist form.
Neither widens `src/` behavior nor adds a ninth active skill.

## Decision

### 1. Roofline & Quantization

- Treat `Memory Bandwidth / (Active Weights + KV Cache read per token)` as a **theoretical
  ceiling, not expected tok/s**. Achieved decode speed is further bounded by compute, kernel
  efficiency, attention implementation, and (for MoE) active vs. total parameters; never report
  the roofline number as a promised throughput.
- For single-user decode, **weight quantization is the primary lever**: decode is
  memory-bandwidth-bound, so fewer bytes per active weight raises the ceiling directly.
  Size the model + context to fit VRAM first, then quantize weights before micro-tuning
  batch or sampler settings.

### 2. KV Cache & MLA (`-ctk` / `-ctv`)

- Short contexts usually favor `f16` KV cache (`-ctk f16 -ctv f16`): dequantization overhead of
  quantized KV types outweighs the bandwidth saved when the cache is small.
- Long contexts gain VRAM headroom and decode speed from quantized KV: `q8_0` stores ~53% of
  the `f16` size, `q4_0` stores ~28%. Choose the type from the context-length budget, not habit.
- **MLA exception:** with Flash Attention enabled, llama.cpp's MLA (multi-head latent
  attention) path stores only the compressed K-cache and a `0 MiB` V-cache. Quantizing the MLA
  K-cache can trigger rotation bugs, so **default MLA KV cache to `f16`**; quantize it only
  deliberately, after testing on the exact pinned binary.

### 3. Batching, Slots & Speculative Decoding

- Defaults are `-b 2048` (logical batch) and `-ub 512` (physical micro-batch,
  `llama-server -ub micro-batch default`). Raise `-ub` toward `1024`-`2048` for long prefill
  when VRAM allows; lower it to `128`-`256` on tight GPUs to avoid prefill OOM.
- `-np auto` enables `--kv-unified` by default, so slots share one context pool. An explicit
  `-np N` without `--kv-unified` splits the total context across slots (each slot gets
  `ctx / N`) — state slot count and per-slot context explicitly in every serving recipe.
- Speculative decoding (`--spec-type draft-simple|draft-eagle3|draft-mtp|draft-dflash`) helps
  low-batch decode, where spare bandwidth pays for draft tokens, but degrades at higher batch
  sizes once decode turns compute-bound. Enable it for interactive single-stream use; disable
  or re-benchmark it under concurrent load.

### 4. Binary Flag Pinning & Security

- `--mlock` / `--no-mmap` are deprecated or removed depending on build in favor of
  `--load-mode`; multi-node `--rpc` supports `--split-mode layer` (pipeline) only, not
  `--split-mode row`. Flag sets are **build-specific**.
- Always pin the llama.cpp commit and verify every flag against `llama-server --help` on that
  exact binary before recording or recommending a serving command.
- Never combine `--agent`, `--tools`, `--mcp-servers-config`, or
  `--allow-unauthenticated-tools` with non-loopback binding unless all clients are trusted.
  Loopback is the default posture; note `0.0.0.0` is a wildcard bind, not a loopback address.

### 5. Engine Parity & Overflow Routing

- vLLM supports Automatic Prefix Caching (block-level KV hashing + `cache_salt`) and
  disaggregated prefill/decode, alongside SGLang and TensorRT-LLM. These target **latency
  SLOs under load, not automatic raw throughput**; do not promise datacenter-engine numbers
  from a single-user llama.cpp setup, or vice versa.
- On Linux CUDA, VRAM oversubscription throws an explicit OOM; silent system-RAM spillover is
  primarily a Windows WDDM behavior. Size context and `-ub` to fit, rather than relying on
  spill.
- Never route serving workloads or sensitive prompts to Google Colab or Kaggle (ToS violations
  plus privacy breach). For burst overflow use dedicated pay-per-token APIs or ephemeral
  rented GPU pods instead.

## Consequences

### Positive

- One retrievable, version-aware standard replaces session-local folklore; `rag_query` smoke
  queries such as "llama.cpp MLA KV cache quantization f16" and
  "llama-server -ub micro-batch default" land on this ADR first.
- Binary pinning plus `--help` verification ends cross-build flag hallucination;
  loopback-by-default keeps tool/agent surfaces off the network.

### Neutral / Mitigations

- The companion skill stays corpus-only (absent from `config/active-skills.txt`), so the eight
  native skill mounts are unchanged; promotion requires an explicit follow-up decision.
- Rules 2-4 are build- and model-dependent (MLA variant, Flash Attention build, commit):
  re-verify against the pinned binary's `--help` and a short live benchmark whenever the
  llama.cpp commit or model changes. `just rag-sync-dirty` keeps the Tier-1 index current.
