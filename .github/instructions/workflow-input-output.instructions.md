---
applyTo: ".github/workflows/*.{yml,yaml}"
---

# ワークフローの入出力

* `workflow_call`や`workflow_dispatch`の入力、および`workflow_call`の出力には`description`を記述する。
* ジョブの出力は`description`を設定できないため、直前のYAMLコメントに用途を記述する。
