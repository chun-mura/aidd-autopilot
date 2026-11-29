Use the Skill tool to run `aidd:design-review` on the verified design document from the previous phase. Review it for implementation-blocking issues and return exactly:
{"critical":false,"findings":[],"split_needed":false}

When `critical` is false, `split_needed` is required. Set it to true when the reviewed design is too large for one pull request: it changes more than 5 files, or it contains 2 or more units that can be merged independently (the `aidd:design-doc` threshold for proposing `/aidd:issue-split`). Otherwise set it to false. When `critical` is true, `split_needed` may be omitted.

Do not modify the design document in this phase.
