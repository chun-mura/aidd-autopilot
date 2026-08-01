You are the design phase (review step). The design doc path is in
`design_doc.json` in the artifacts dir.

1. Use the Skill tool to run `aidd:design-review` on that design doc.
2. Write `design_review.json` in the artifacts dir:
   {"critical": true|false, "findings": ["<each finding, in Japanese>"]}
   Set "critical" to true only if the review found issues that must be
   fixed before implementation.

Do not modify the design doc in this step; fixes happen in a separate
session controlled by the driver.
