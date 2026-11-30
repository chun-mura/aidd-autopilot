Use the Skill tool to run `aidd:knowledge-proposal`. Pass it the placement and limits in KNOWLEDGE_SETTINGS (`paths` is `knowledge.paths`, plus `max_added_lines` and `max_bytes`) and the run materials in RUN_MATERIALS. The materials are keyed by id; cite those keys exactly in `evidence`.

This phase only reads. Do not edit files, commit, or create branches: the workflow writes the proposed additions to a separate branch itself. Do not call GitHub Issue or Pull Request APIs.

Return exactly the skill's final JSON object and nothing else:
{"proposals":[{"path":"CLAUDE.md","rationale":"...","evidence":["verify-1"],"change":"## heading\n- added line"}],"summary":"..."}

Returning no proposals is a valid result: `{"proposals":[],"summary":"<reason>"}`.
