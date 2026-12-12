---
name: llm-inference-tuning
description: Applies verified local LLM inference and llama.cpp sizing, KV-cache, batching, and flag-pinning rules. Use when tuning llama.cpp, llama-server, vLLM, SGLang, or local serving performance.
---

# Local LLM Inference Tuning (llama.cpp / vLLM / SGLang)

Corpus-only checklist companion to `docs/adr/0005-local-inference-and-llama-cpp-standards.md`.
This skill is intentionally **not** listed in `config/active-skills.txt`: it must not be
symlinked into `~/.agents/skills`, `~/.claude/skills`, or `~/.cursor/skills` (native mounts
stay at eight). Retrieve it via `rag_query`, not native skill loading.

## Rule 0 — Pin and Verify the Binary First

1. Record the exact llama.cpp commit/build (`llama-server --version`).
2. Run `llama-server --help` on that exact binary and confirm every flag below exists there.
   Flag sets are build-specific: `--mlock` / `--no-mmap` are deprecated or removed depending
   on build in favor of `--load-mode`; multi-node `--rpc` supports `--split-mode layer`
   (pipeline) only, not `--split-mode row`. Never recommend a flag from memory or docs alone.

## Rule 1 — Roofline Sizing (Ceiling, Not a Promise)

- Theoretical decode ceiling = `Memory Bandwidth / (Active Weights + KV Cache read per token)`.
  Report it as an upper bound, never as expected tok/s; compute and kernel efficiency bind
  below it.
- Single-user decode is memory-bound, so **weight quantization is the primary lever**: pick the
  smallest quantization that preserves quality and fits VRAM (weights + KV + compute buffers),
  before tuning batch sizes or samplers.

## Rule 2 — KV Cache and MLA (`-ctk` / `-ctv`)

| Context | Default KV type | Why |
|---|---|---|
| Short | `f16` | Quantized-KV dequantization overhead outweighs bandwidth saved |
| Long | `q8_0` (~53% of `f16`) or `q4_0` (~28%) | VRAM headroom + faster decode reads |
| MLA (Flash Attention on) | `f16` | Only compressed K-cache is stored (0 MiB V-cache); quantizing K can trigger rotation bugs |

- With Flash Attention enabled, llama.cpp's MLA path stores only the compressed K-cache
  (0 MiB V-cache). Default `-ctk f16 -ctv f16` for MLA models; quantize only after live testing.

## Rule 3 — Batching, Slots, Speculative Decoding

- Defaults: `-b 2048` (logical batch), `-ub 512` (physical micro-batch; the
  `llama-server -ub micro-batch default`).
- Long prefill with VRAM headroom: raise `-ub` toward `1024`-`2048`. Tight GPU / OOM on
  prefill: lower `-ub` to `128`-`256`.
- `-np auto` enables `--kv-unified` by default (slots share one pool). Explicit `-np N`
  without `--kv-unified` splits total context across slots (`ctx / N` each) — always state
  slot count and per-slot context in a serving recipe.
- Speculative decoding (`--spec-type draft-simple|draft-eagle3|draft-mtp|draft-dflash`):
  enable for low-batch interactive decode; expect degradation at higher batch sizes once
  decode turns compute-bound. Re-benchmark before enabling under concurrency.

## Rule 4 — Security Posture

- Bind loopback by default. Never combine `--agent`, `--tools`, `--mcp-servers-config`, or
  `--allow-unauthenticated-tools` with non-loopback binding unless all clients are trusted.
  `0.0.0.0` is a wildcard bind, not a loopback address — do not allowlist it as one.
- Never route serving workloads or sensitive prompts to Google Colab or Kaggle (terms-of-service
  violations plus privacy breach). Burst overflow: pay-per-token APIs or ephemeral rented GPU pods.

## Rule 5 — Engine Parity and Overflow

- vLLM Automatic Prefix Caching uses block-level KV hashing plus `cache_salt`; vLLM also
  supports disaggregated prefill/decode. SGLang and TensorRT-LLM likewise target latency SLOs
  under load, not automatic raw throughput — do not transfer their numbers to single-user
  llama.cpp (or the reverse).
- Linux CUDA throws explicit OOM on VRAM oversubscription; silent system-RAM spillover is
  primarily Windows WDDM. Fit weights + KV + `-ub` buffers to real VRAM.

## Checklist Before Reporting a Serving Recipe

- [ ] llama.cpp commit pinned; every flag confirmed in that binary's `llama-server --help`
- [ ] Roofline quoted as a ceiling; expected tok/s measured, not derived
- [ ] `-ctk`/`-ctv` chosen by context length; MLA models left at `f16`
- [ ] `-b`/`-ub` sized to VRAM and prefill length; `-np` mode (auto/unified vs split) stated
- [ ] Speculative decoding justified by batch size, or explicitly disabled
- [ ] Loopback bind unless every client is trusted; no agent/tool flags on public binds
- [ ] No Colab/Kaggle routing for serving or sensitive prompts
