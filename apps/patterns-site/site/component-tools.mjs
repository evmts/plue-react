// MCP tools for reusable components. Reads work without a session.
const object = (properties, required = []) => ({ type: "object", required, properties, additionalProperties: false })
const nodeIndex = { type: "integer", minimum: 1, description: "Component block index from get_studio_state." }
const values = {
  inputs: { type: "object", description: "Input key to an output key already in scope, such as input. Omit to bind the nearest compatible output.", additionalProperties: { type: "string" } },
  settings: { type: "object", description: "Setting key to value. These change this instance only." },
  slots: { type: "object", description: "Slot key to a list of blocks that replaces its contents.", additionalProperties: { type: ["array", "null"], items: { type: "object" } } }
}
const write = { readOnlyHint: false, destructiveHint: false }

export const componentReadTools = [{
  name: "list_components",
  description: "List reusable components with their typed inputs, outputs, settings and slots. A live session also lists the person's saved components.",
  inputSchema: object({ query: { type: "string", description: "Search names, purpose, pin types and checks." } }),
  annotations: { readOnlyHint: true, idempotentHint: true }
}]

export const componentSessionTools = position => [
  {
    name: "insert_component",
    description: "Add a component from list_components to the canvas and bind its inputs.",
    inputSchema: object({ componentId: { type: "string" }, name: { type: "string", maxLength: 80 }, ...values, ...position }, ["componentId"]),
    annotations: write
  },
  {
    name: "configure_component",
    description: "Change the settings, slots, inputs or version of one component instance. Set a setting or slot to null to restore its default.",
    inputSchema: object({ nodeIndex, name: { type: "string", maxLength: 80 }, componentId: { type: "string", description: "Another version to use for this instance." }, ...values }, ["nodeIndex"]),
    annotations: write
  },
  {
    name: "connect_component",
    description: "Connect a typed output to a later block. Name the output for a component source and the input for a component target. Incompatible types are rejected.",
    inputSchema: object({
      sourceNodeIndex: { type: "integer", minimum: 0 }, output: { type: "string" },
      targetNodeIndex: { type: "integer", minimum: 1 }, input: { type: "string" }
    }, ["sourceNodeIndex", "targetNodeIndex"]),
    annotations: write
  },
  {
    name: "create_component",
    description: "Save a reusable component in the person's library. Give firstNodeIndex and lastNodeIndex to replace adjacent canvas blocks with it, or give a definition to build one from scratch.",
    inputSchema: object({
      name: { type: "string", minLength: 1, maxLength: 80 }, description: { type: "string", maxLength: 240 },
      firstNodeIndex: { type: "integer", minimum: 1 }, lastNodeIndex: { type: "integer", minimum: 1 },
      definition: object({
        inputs: { type: "array", items: { type: "object" }, description: "{ key, label, type }. Quote one in a step as {{key}}." },
        steps: { type: "array", items: { type: "object" }, description: "Blocks as in add_block. Give each exposed step a key. A slot is a tool block with role 'Component slot' whose text and key are the slot key." },
        outputs: { type: "array", items: { type: "object" }, description: "{ key, label, type, from: step key on the main path }." },
        settings: { type: "array", items: { type: "object" }, description: "{ key, label, type, default, options?, min?, max?, binds: [{ step, field, template? } | { step, paths: true } | { step, when: { value: 'keep' | 'drop' | path index } }] }." },
        slots: { type: "array", items: { type: "object" }, description: "{ key, label, accepts: [block kinds], max?, together?, steps }." }
      }, ["steps"])
    }, ["name"]),
    annotations: write
  },
  {
    name: "fork_component",
    description: "Copy the component used by one block into the person's library and point that block at the copy.",
    inputSchema: object({ nodeIndex, name: { type: "string", minLength: 1, maxLength: 80 } }, ["nodeIndex"]),
    annotations: write
  }
]
