Assess the issue context, including prior human answers in the supplied comments. Explore the repository as needed. Return exactly one JSON object matching the provided output schema, with no Markdown or prose:
{"ambiguous":true,"questions":["Japanese question"],"size":"S","needs_design":false,"design_reason":"Japanese reason","summary":"Japanese summary"}

Only mark ambiguity when an answer changes the implementation. Ambiguous work requires at least one non-empty Japanese question. Do not modify code.

Design decision:
- `<DESIGN_LANE_CRITERIA>` lists the criteria for the design lane. Set `needs_design` to true when the change meets at least one criterion, and to false when it meets none. Decide by the kind of change, not by how many lines it touches.
- `design_reason` is one non-empty Japanese sentence that names the criterion that applies, or says that none applies. Give it even when `ambiguous` is true.
- `size` (S, M, or L) estimates the scale of the work. It does not decide `needs_design`, and do not use it as the reason for `needs_design`.
