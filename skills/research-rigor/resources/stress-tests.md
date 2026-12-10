# Stress Tests & Citation Ledger Reference

## 1. 2×2 Failure Matrix
Before concluding a factor or strategy drives an outcome, populate all four cells:

|  | Outcome: Success | Outcome: Failure |
|---|---|---|
| **Strategy / Factor Present** | Hit (true positive) | Costly miss (false positive) |
| **Strategy / Factor Absent** | Alternative path worked | Baseline failure |

Check base rates: a factor common among both successes and failures is not a differentiator.

## 2. Alternative Explanations & Switching Values
- **Confounders:** Test selection bias, survivorship bias, sample size, and period boundaries against an alternative hypothesis with equal rigor.
- **Switching Value:** For each load-bearing assumption $A$, identify the threshold $A^*$ where the recommended decision flips to the runner-up option, and state how plausible $A \to A^*$ is.

## 3. Citation Recall & Precision Ledger Schema (`citation_check.py`)
Generate a template with `python3 skills/research-rigor/scripts/citation_check.py example`.

- **Citation Recall:** Fraction of claims with at least one `supports` (or `partial`) citation.
- **Citation Precision:** Fraction of attached citations rated `supports` (not `topic_only` or `contradicts`).
- **Critical Claim Rules (`--strict`):**
  - `FAIL`: zero `supports` citations, any `contradicts` citation, or `verified_original: false`.
  - `WARN`: all `supports` share one `origin`, no `primary` source among `supports`, or any supporting source has `lateral_read: false`.
