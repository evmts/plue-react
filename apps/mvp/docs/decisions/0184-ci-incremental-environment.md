# Track environment dependencies per CI step

A runner can change its run number without changing what a test checks.
Keep reuse incremental. Use TypeScript analysis to identify the environment
variables a step reads. A project must declare dependencies the analysis
cannot identify, such as a name assembled at runtime. A change to a variable
used by one step should leave unrelated steps reusable.

Treat absence as a distinct value. Keep values out of diagnostic output.
Document the limit of this contract. A dynamic read the project leaves
undeclared can still let a previous success hide a failure.
