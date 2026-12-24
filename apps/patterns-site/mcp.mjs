// Streamable HTTP MCP 2025-11-25 JSON-RPC 2.0 handler for patterns.smithers.sh.
// Works both headlessly (catalog + workflow creation/export + live session minting)
// and bound to a live Flows browser session (full UI control + live editing).
import { exportTypeScript, flowManifest, installPrompt } from "./site/codegen.mjs"
import { projectEval } from "./site/project-evals.mjs"
import { matchesTask } from "./site/search.mjs"
import { catalog } from "./catalog-data.mjs"
import { readDraft, types, isTrigger } from "./site/flow.mjs"
import { patternFlow } from "./site/patterns.mjs"
import {
  buildWorkflow,
  exportWorkflowSkill,
  findPatternCard,
  listBlockTypes,
  listTemplates,
  normalizeFlow,
  summarizeFlow,
  validateWorkflow
} from "./site/workflow-ops.mjs"

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
export const LATEST_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0]

export const SERVER_INFO = {
  name: "smithers-patterns", // Stable MCP identifier for existing clients.
  title: "Smithers Flows",
  version: "1.0.0"
}

export const JSON_RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603
}

const isRecord = value => typeof value === "object" && value !== null && !Array.isArray(value)
const isId = value => value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))

const allCards = catalog.sections.flatMap(section =>
  section.items.map(item => ({ section: section.key, sectionTitle: section.title, ...item }))
)

const BLOCK_KINDS = Object.keys(types).filter(kind => !isTrigger(kind))
const TRIGGER_KINDS = ["manual", "schedule", "pull", "push"]

const POSITION_PROPS = {
  afterNodeIndex: {
    type: "integer",
    minimum: 0,
    description: "Insert immediately after this block index (0 = right after the trigger)."
  },
  parentNodeIndex: {
    type: "integer",
    minimum: 1,
    description: "Insert inside a branch, parallel, fanout, gather or repeat block at this index."
  },
  laneIndex: {
    type: "integer",
    minimum: 0,
    description: "0-based lane index inside parentNodeIndex (defaults to 0)."
  },
  index: {
    type: "integer",
    minimum: 0,
    description: "0-based position inside the target list (defaults to end of list)."
  }
}

const HEADLESS_TOOLS = [
  {
    name: "project_eval",
    description: "Prepare a native Smithers eval in a trusted local project or inspect supplied results. Call empty for discovery, then provide the eval list JSON (names only) and selected suite for a local command. Verify locally and run only with permission. Supply the saved run or compare JSON to see cases and verdict. Only send data approved for sharing. Never executes code or writes baselines.",
    inputSchema: {
      type: "object",
      properties: {
        artifact: { type: "object", description: "Use {suites: [{name}]} or a saved smthrs eval run or compare artifact." },
        suite: { type: "string", description: "Exact name from the supplied listing." },
        showInStudio: { type: "boolean", description: "Open Project evals with these data in the connected tab." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "author_flow",
    description: "Compose a new Smithers workflow in isolated JavaScript. Return flow(name, steps, trigger?) using block(kind, name, fields?). Use list_block_types for fields. Nested branch, parallel, fanout, gather and repeat blocks take lists of steps in fields.lists. Example: return flow('Triage', ['Risk', 'Effort'].map(name => block('agent', name, {text: 'Estimate ' + name}))) . No imports, network or host calls. Returns the editable draft and Smithers TypeScript without running it. Set applyToStudio to true to replace the connected canvas.",
    inputSchema: {
      type: "object",
      required: ["code"],
      properties: {
        code: { type: "string", minLength: 1, maxLength: 16384 },
        applyToStudio: { type: "boolean", default: false }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "list_patterns",
    description: `Browse or search the ${allCards.length} orchestration patterns in Smithers Flows (primitives, composites, and use-case recipes).`,
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["all", "primitive", "composite", "recipe"],
          description: "Filter by catalog category."
        },
        query: {
          type: "string",
          description: "Search pattern titles, descriptions and common task phrases."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum patterns to return (default 50)."
        }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: "get_pattern",
    description: "Inspect a single pattern by name, returning its description, repository sources, and full editable workflow draft.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Pattern name from list_patterns (e.g. 'Review / revise loop', 'Friday update bot')." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: "list_block_types",
    description: "List all Patterns block kinds (triggers, actions, logic controls, and outputs) with their editable fields and defaults.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: "list_templates",
    description: "List the built-in starter workflow templates (review, research, digest, blank).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: "create_workflow",
    description: "Create a validated Smithers workflow from a natural-language description, a catalog pattern name, a starter template, or an explicit flow object. In a live studio session this replaces the canvas flow as one undoable step unless applyToStudio is false.",
    inputSchema: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description: "Plain-English workflow description, e.g. 'Every Friday at 9am UTC, review issues and commits in parallel, then ask for approval, then post to Slack.'"
        },
        pattern: {
          type: "string",
          description: `Name of any of the ${allCards.length} catalog patterns to instantiate.`
        },
        template: {
          type: "string",
          enum: ["review", "research", "digest", "blank"],
          description: "Built-in starter template id."
        },
        flow: {
          type: "object",
          description: "Explicit workflow object { name, trigger, steps }."
        },
        applyToStudio: {
          type: "boolean",
          description: "When connected to a studio session, load the created workflow onto the live canvas (default true)."
        }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "validate_workflow",
    description: "Validate a workflow draft (or the current live studio workflow when connected) and report any missing fields, empty paths, or out-of-scope {{key}} references.",
    inputSchema: {
      type: "object",
      properties: {
        flow: { type: "object", description: "Optional workflow draft JSON. Omit inside a live session to validate the current studio flow." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: "export_skill",
    description: "Return skill, project prompt, dependency manifest or TypeScript privately. Show project handoffs with ui_control open_dialog prompt. No install or run.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["skill", "prompt", "typescript", "manifest"] },
        flow: { type: "object", description: "Optional workflow draft JSON. Omit inside a live session to export the current studio flow." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, idempotentHint: true }
  }
]

const CREATE_SESSION_TOOL = {
  name: "create_studio_session",
  description: "Create a live Flows session and return a browser studioUrl plus MCP session credentials so a person can open the canvas and watch your agent build and control the UI live.",
  inputSchema: {
    type: "object",
    properties: {
      description: { type: "string", description: "Optional workflow description to preload into the new studio session." },
      pattern: { type: "string", description: "Optional catalog pattern name to preload." },
      template: { type: "string", enum: ["review", "research", "digest", "blank"], description: "Optional template to preload (default 'review')." },
      flow: { type: "object", description: "Optional explicit flow draft to preload." }
    },
    additionalProperties: false
  },
  annotations: { readOnlyHint: false, destructiveHint: false }
}

const SESSION_TOOLS = [
  {
    name: "guide_workflow",
    description: "Start the guided creator in the live browser with the person's request. Include relevant, shareable local skill or project drafts if available. Inspect ui.creator in get_studio_state for progress. When a draft is built, edit it with ordinary block tools and review each revision with review_draft.",
    inputSchema: { type: "object", required: ["request"], additionalProperties: false, properties: {
      request: { type: "string", minLength: 1, maxLength: 2000 },
      flow: { type: "object", description: "Optional proposed new graph" },
      references: { type: "array", maxItems: 8, items: {
        type: "object", required: ["kind", "flow"], additionalProperties: false, properties: {
          kind: { enum: ["project", "skill"] }, flow: { type: "object" },
          summary: { type: "string", maxLength: 400 }
        }
      } }
    } },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "present_decision",
    description: "Offer two to five genuinely viable approaches to a design question. This is advisory only, never an approval or a tool execution. Auto-next picks the recommended option after five seconds. Read ui.decision in get_studio_state for the answer.",
    inputSchema: { type: "object", required: ["question", "options", "recommended"], additionalProperties: false, properties: {
      question: { type: "string", minLength: 1, maxLength: 220 },
      options: { type: "array", minItems: 2, maxItems: 5, uniqueItems: true, items: { type: "string", maxLength: 120 } },
      recommended: { type: "integer", minimum: 0, description: "Zero-based index of the default" }
    } },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "review_draft",
    description: "Report the connected agent's review of the exact draft shown in ui.creator. Re-read and review after every change.",
    inputSchema: { type: "object", required: ["runId", "revision", "passed", "notes"], additionalProperties: false, properties: {
      runId: { type: "string" }, revision: { type: "integer", minimum: 1 },
      passed: { type: "boolean" }, notes: { type: "string", maxLength: 500 }
    } },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "get_studio_state",
    description: "Inspect flow, indexed blocks, selection, guide results, agent control, variants and playback. Index 0 is the trigger.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: "set_workflow",
    description: "Replace the live studio workflow with an explicit { name, trigger, steps } draft as one undoable checkpoint.",
    inputSchema: {
      type: "object",
      required: ["flow"],
      properties: {
        flow: { type: "object", description: "Complete workflow draft { name, trigger, steps }." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "rename_workflow",
    description: "Rename the workflow currently open in the studio.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 80, description: "New single-line flow name." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "set_trigger",
    description: "Change or configure the trigger block (nodeIndex 0): manual, schedule (UTC time + days), pull (GitHub PR event + branch), or push (branch).",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: TRIGGER_KINDS, description: "Trigger kind." },
        name: { type: "string", description: "Trigger display name." },
        text: { type: "string", description: "Expected input, scheduled request, or branch/glob." },
        time: { type: "string", description: "UTC time HH:MM (schedule trigger)." },
        days: { type: "string", description: "Schedule days: '*', '1-5', or '0'..'6' (Sunday..Saturday)." },
        event: { type: "string", enum: ["opened", "synchronize", "reopened", "closed"], description: "GitHub pull request activity (pull trigger)." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "add_block",
    description: "Add a new block (see list_block_types) to the workflow, optionally with nested child lists for control blocks, and select it on the canvas.",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: { type: "string", enum: BLOCK_KINDS, description: "Block kind to add." },
        name: { type: "string", description: "Block title." },
        text: { type: "string", description: "Instructions, condition, stop criterion, approval request, or output format." },
        role: { type: "string", description: "Agent role (for agent) or tool name (for tool)." },
        threshold: { type: "string", description: "Passing score from 0 to 100 (eval)." },
        limit: { type: "string", description: "Maximum iterations 1..20 (for repeat)." },
        labels: { type: "array", items: { type: "string" }, description: "2 to 6 custom lane labels (for branch, parallel, fanout or gather)." },
        lists: { type: "array", items: { type: "array", items: { type: "object" } }, description: "Optional nested step arrays matching the block's lanes." },
        ...POSITION_PROPS
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "insert_pattern",
    description: `Insert all steps from any of the ${allCards.length} catalog patterns into the current workflow at a target slot, keeping the current name and trigger.`,
    inputSchema: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "Pattern name from list_patterns." },
        ...POSITION_PROPS
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "update_block",
    description: "Edit fields of an existing block by its nodeIndex (from get_studio_state).",
    inputSchema: {
      type: "object",
      required: ["nodeIndex"],
      properties: {
        nodeIndex: { type: "integer", minimum: 0, description: "0 for trigger, 1..N for step blocks." },
        name: { type: "string" },
        text: { type: "string" },
        role: { type: "string" },
        threshold: { type: "string", description: "Passing score from 0 to 100 (eval)." },
        limit: { type: "string" },
        time: { type: "string" },
        days: { type: "string" },
        event: { type: "string", enum: ["opened", "synchronize", "reopened", "closed"] },
        laneLabels: { type: "array", items: { type: "string" }, description: "Replacement labels for every lane of a branch, parallel, fanout or gather block." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "move_block",
    description: "Move an existing step block (and its nested children) to a new position in the workflow.",
    inputSchema: {
      type: "object",
      required: ["nodeIndex"],
      properties: {
        nodeIndex: { type: "integer", minimum: 1, description: "Block index to move." },
        ...POSITION_PROPS
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "duplicate_block",
    description: "Duplicate a step block (remapping any internal {{key}} output references safely) immediately after the original.",
    inputSchema: {
      type: "object",
      required: ["nodeIndex"],
      properties: {
        nodeIndex: { type: "integer", minimum: 1, description: "Block index to duplicate." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "delete_block",
    description: "Delete a step block (and any children inside it) from the workflow. Undoable.",
    inputSchema: {
      type: "object",
      required: ["nodeIndex"],
      properties: {
        nodeIndex: { type: "integer", minimum: 1, description: "Block index to delete." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true }
  },
  {
    name: "manage_lanes",
    description: "Add, rename, or remove a path/lane on a branch, parallel, fanout or gather block (2 to 6 lanes).",
    inputSchema: {
      type: "object",
      required: ["nodeIndex", "action"],
      properties: {
        nodeIndex: { type: "integer", minimum: 1, description: "Index of the branch, parallel, fanout or gather block." },
        action: { type: "string", enum: ["add", "rename", "remove"] },
        laneIndex: { type: "integer", minimum: 0, description: "0-based lane index (required for rename and remove)." },
        label: { type: "string", description: "Lane label (required for rename, optional for add)." },
        force: { type: "boolean", description: "Allow removing a non-empty lane (default false)." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "connect_output",
    description: "Wire an upstream block's output ({{input}} or {{key}}) into a downstream block's prompt text so data flows explicitly between blocks.",
    inputSchema: {
      type: "object",
      required: ["sourceNodeIndex", "targetNodeIndex"],
      properties: {
        sourceNodeIndex: { type: "integer", minimum: 0, description: "Upstream block index (0 = trigger {{input}})." },
        targetNodeIndex: { type: "integer", minimum: 1, description: "Downstream block index that receives the reference." },
        position: { type: "string", enum: ["append", "prepend", "replace"], description: "Where to insert the {{key}} reference in target.text (default 'append')." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  {
    name: "ui_control",
    description: "Switch views with show_code or show_canvas. Explain with point_at (keeps selection). Show recommendations with open_dialog guide and search. Respect takeover.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "point_at",
            "show_code",
            "show_canvas",
            "save_current",
            "save_variant",
            "open_variant",
            "select_block",
            "undo",
            "redo",
            "zoom",
            "pan",
            "open_dialog",
            "close_dialog",
            "search_library",
            "notify",
            "run_workflow",
            "stop_run",
            "answer_run_prompt"
          ],
          description: "UI action to perform."
        },
        nodeIndex: { type: ["integer", "null"], description: "For point_at or select_block: block index (0..N) or null to deselect." },
        variantName: { type: "string", minLength: 1, maxLength: 80, description: "Required for save_variant to fork a named local copy. Optional for save_current to update or name the current variant. Built-ins are never overwritten." },
        variantId: { type: "string", description: "For open_variant: an ID from ui.variants.items in the current workflow family." },
        mode: { type: "string", enum: ["in", "out", "reset", "fit", "set"], description: "For zoom." },
        scale: { type: "number", minimum: 0.25, maximum: 2, description: "For zoom mode 'set'." },
        dx: { type: "number", description: "For pan: horizontal delta in pixels." },
        dy: { type: "number", description: "For pan: vertical delta in pixels." },
        tx: { type: "number", description: "For pan: absolute canvas translateX." },
        ty: { type: "number", description: "For pan: absolute canvas translateY." },
        dialog: {
          type: "string",
          enum: ["guide", "templates", "composer", "prompt", "preview", "install", "typescript", "trigger", "playback", "none"],
          description: "preview = installable skill instructions (SKILL.md), install = commands, prompt = project handoff."
        },
        search: { type: "string", description: "For open_dialog 'guide': prefill the pattern search box." },
        category: { type: "string", enum: ["all", "primitive", "composite", "recipe"], description: "For open_dialog 'guide': activate a category filter." },
        description: { type: "string", description: "For open_dialog 'composer': prefill the flow description. The person can then choose a saved Smithers agent, review the request and approve sending the plan back." },
        query: { type: "string", description: "For search_library: filter query for the left block library." },
        message: { type: "string", description: "Optional short explanation for point_at, or status toast for notify." },
        input: { type: "string", description: "For run_workflow: trigger text. Optional when the trigger declares named inputs." },
        inputs: {
          type: "object",
          description: "For run_workflow: supply every flow.trigger.inputs key with a nonblank single-line value. No other keys are accepted.",
          additionalProperties: { type: "string", minLength: 1, maxLength: 12000 }
        },
        manualPaths: { type: "boolean", description: "For run_workflow: pause for manual branch/repeat choices (default true)." },
        value: { type: "string", description: "For answer_run_prompt: text result to submit for a paused tool prompt." },
        choice: { type: ["string", "integer"], description: "For answer_run_prompt: a unique button label or zero-based index is required for path choices. Only a person in the run panel can answer prompts marked requiresHuman." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false }
  }
]

// Every tool that can change the studio flow accepts an optional revision pin.
for (const tool of [...SESSION_TOOLS, ...HEADLESS_TOOLS]) {
  if (tool.annotations.readOnlyHint) continue
  tool.inputSchema.properties.expectedRevision = {
    type: "string",
    description: "Optional revision from the latest studio state. The studio rejects the change with stale_flow if its flow has a different revision."
  }
}

const SESSION_ONLY_TOOL_NAMES = new Set(SESSION_TOOLS.map(tool => tool.name))

export function listTools(hasSession) {
  return hasSession
    ? [...SESSION_TOOLS, ...HEADLESS_TOOLS]
    : [...HEADLESS_TOOLS, CREATE_SESSION_TOOL]
}

export function listResources(hasSession) {
  const base = [
    {
      uri: "patterns://catalog",
      name: "Patterns catalog",
      description: `All ${allCards.length} Smithers workflow patterns across primitives, composites, and use-case recipes.`,
      mimeType: "application/json"
    },
    {
      uri: "patterns://block-types",
      name: "Block types",
      description: "Editable block kinds, fields, and defaults for Patterns workflows.",
      mimeType: "application/json"
    }
  ]
  if (hasSession) {
    base.push(
      {
        uri: "patterns://session/state",
        name: "Live studio state",
        description: "Current live Flows state including flow, nodes, selection, dialog, and camera.",
        mimeType: "application/json"
      },
      {
        uri: "patterns://session/flow",
        name: "Current workflow draft",
        description: "The editable Smithers workflow draft JSON currently loaded in the studio.",
        mimeType: "application/json"
      },
      {
        uri: "patterns://session/skill",
        name: "Exported SKILL.md",
        description: "Compiled Smithers SKILL.md for the workflow currently loaded in the studio.",
        mimeType: "text/markdown"
      }
    )
  }
  return base
}

export function negotiateVersion(requested) {
  return PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION
}

function instructions(hasSession) {
  if (hasSession) {
    return "Shared canvas. Inspect get_studio_state. Explain with point_at. Show recommendations in the guide. Respect takeover and approvals. If ui.creator is open, call guide_workflow for the requested draft. Follow ui.creator with get_studio_state, review the built graph with review_draft after each edit and use present_decision only for real alternatives. Never take a timed choice as authorization."
  }
  return "Smithers Flows MCP server. " +
    `Browse the ${allCards.length}-pattern catalog (list_patterns, get_pattern), author and validate workflows (author_flow for JavaScript, create_workflow, validate_workflow), ` +
    "and export runnable SKILL.md files (export_skill). Call create_studio_session to mint a live browser canvas URL you can control in real time, " +
    "or click Connect in Smithers Flows to attach to an existing browser tab."
}

function okResult(payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2)
  return {
    content: [{ type: "text", text }],
    ...(isRecord(payload) ? { structuredContent: payload } : {})
  }
}

function errResult(code, message, extra = {}) {
  const body = { code, message, ...extra }
  return {
    content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
    isError: true
  }
}

function handleCatalogTool(name, args) {
  if (name === "list_patterns") {
    const category = args.category ?? "all"
    if (!["all", "primitive", "composite", "recipe"].includes(category)) {
      throw new Error("category must be one of: all, primitive, composite, recipe.")
    }
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : ""
    const limit = args.limit === undefined ? 50 : Math.min(200, Math.max(1, Number(args.limit)))
    const matches = allCards.filter(card => {
      if (category !== "all" && card.section !== category) return false
      if (query && !matchesTask(card, query, (card.name + " " + card.description).toLowerCase())) return false
      return true
    })
    return {
      totalCatalog: allCards.length,
      totalMatches: matches.length,
      returned: Math.min(matches.length, limit),
      patterns: matches.slice(0, limit).map(card => ({
        name: card.name,
        category: card.section,
        description: card.description
      }))
    }
  }
  if (name === "get_pattern") {
    const card = findPatternCard(allCards, args.name)
    const flow = readDraft(JSON.stringify(patternFlow(card)))
    return {
      name: card.name,
      category: card.section,
      description: card.description,
      sources: card.sources,
      ...summarizeFlow(flow, null)
    }
  }
  if (name === "list_block_types") {
    return { blockTypes: listBlockTypes() }
  }
  if (name === "list_templates") {
    return { templates: listTemplates() }
  }
  return undefined
}

async function callTool(name, rawArgs, deps) {
  const args = rawArgs === undefined ? {} : rawArgs
  if (!isRecord(args)) {
    return errResult("invalid_arguments", "Tool arguments must be a JSON object.")
  }

  try {
    const catalogAnswer = handleCatalogTool(name, args)
    if (catalogAnswer !== undefined) return okResult(catalogAnswer)

    if (name === "project_eval") {
      if (Object.keys(args).some(key => !["artifact", "suite", "showInStudio"].includes(key)) ||
          (args.showInStudio !== undefined && typeof args.showInStudio !== "boolean")) {
        return errResult("invalid_arguments", "Only artifact, suite and showInStudio are supported.")
      }
      if (!args.showInStudio) return okResult(projectEval(args))
      if (!deps.hasSession) return errResult("missing_session", "Connect to a studio to show project evals.")
      return okResult(await deps.callSession(name, args))
    }

    if (name === "create_studio_session") {
      if (deps.hasSession) {
        return errResult("already_in_session", "This MCP connection is already bound to a live studio session. Call get_studio_state to inspect it.")
      }
      if (!deps.createSession) {
        return errResult("sessions_unavailable", "Live studio sessions are not configured on this host.")
      }
      const hasSeed = ["description", "pattern", "template", "flow"].some(k => args[k] !== undefined)
      const initialFlow = hasSeed ? buildWorkflow(args, allCards) : undefined
      const created = await deps.createSession(initialFlow)
      return okResult(created)
    }

    if (name === "author_flow") {
      if (args.applyToStudio === true && !deps.hasSession) {
        return errResult("missing_session", "Connect to a studio before applying a draft.")
      }
      const { author } = await import("./code-mode.mjs")
      const flow = await author(args.code)
      const typescript = exportTypeScript(flow)
      const apply = args.applyToStudio === true
      if (apply) await deps.callSession("set_workflow", { flow, expectedRevision: args.expectedRevision })
      return okResult({ appliedToStudio: apply, flow, typescript })
    }

    if (name === "create_workflow") {
      const flow = buildWorkflow(args, allCards)
      const apply = deps.hasSession && args.applyToStudio !== false
      let sessionState
      if (apply) {
        sessionState = await deps.callSession("set_workflow", { flow, expectedRevision: args.expectedRevision })
      }
      const validation = validateWorkflow(flow)
      let skill = null
      if (validation.valid) {
        try { skill = exportWorkflowSkill(flow) } catch {}
      }
      return okResult({
        appliedToStudio: apply,
        ...summarizeFlow(flow, sessionState?.selectedNodeIndex ?? null),
        ...(sessionState ? { studio: sessionState } : {}),
        ...(skill ? { skill } : {})
      })
    }

    if (name === "validate_workflow") {
      if (args.flow !== undefined) {
        const flow = normalizeFlow(args.flow)
        return okResult(validateWorkflow(flow))
      }
      if (!deps.hasSession) {
        return errResult("missing_flow", "Provide a flow argument in headless mode, or connect to a live studio session.")
      }
      // Derived answers do not show the agent the flow, so they are not reads.
      const state = await deps.callSession("get_studio_state", { peek: true })
      return okResult(validateWorkflow(state.flow))
    }

    if (name === "export_skill") {
      const render = flow => {
        if (args.format === "prompt") return { prompt: installPrompt(flow) }
        if (args.format === "typescript") return { typescript: exportTypeScript(flow) }
        if (args.format === "manifest") return { manifest: flowManifest(flow) }
        return exportWorkflowSkill(flow)
      }
      if (args.flow !== undefined) {
        const flow = normalizeFlow(args.flow)
        return okResult(render(flow))
      }
      if (!deps.hasSession) {
        return errResult("missing_flow", "Provide a flow argument in headless mode, or connect to a live studio session.")
      }
      const state = await deps.callSession("get_studio_state", { peek: true })
      return okResult(render(state.flow))
    }

    if (SESSION_ONLY_TOOL_NAMES.has(name)) {
      if (!deps.hasSession) {
        return errResult(
          "session_required",
          `Tool "${name}" requires a live studio session. Click Connect in Smithers Flows or call create_studio_session first.`
        )
      }
      const response = await deps.callSession(name, args)
      return okResult(response)
    }

    return errResult("unknown_tool", `Unknown tool "${name}".`)
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "tool_error"
    const message = error instanceof Error ? error.message : String(error)
    const extra = isRecord(error?.extra) ? error.extra : {}
    return errResult(code, message, extra)
  }
}

async function readResource(uri, deps) {
  if (uri === "patterns://catalog") {
    return {
      contents: [{
        uri,
        mimeType: "application/json",
        text: JSON.stringify(catalog, null, 2)
      }]
    }
  }
  if (uri === "patterns://block-types") {
    return {
      contents: [{
        uri,
        mimeType: "application/json",
        text: JSON.stringify(listBlockTypes(), null, 2)
      }]
    }
  }
  if (["patterns://session/state", "patterns://session/flow", "patterns://session/skill"].includes(uri)) {
    if (!deps.hasSession) {
      const error = new Error("Session resources require a live studio session.")
      error.rpcCode = JSON_RPC.invalidParams
      throw error
    }
    const state = await deps.callSession("get_studio_state", { peek: uri === "patterns://session/skill" })
    if (uri === "patterns://session/state") {
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(state, null, 2) }] }
    }
    if (uri === "patterns://session/flow") {
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(state.flow, null, 2) }] }
    }
    if (uri === "patterns://session/skill") {
      const skill = exportWorkflowSkill(state.flow)
      return { contents: [{ uri, mimeType: "text/markdown", text: skill.markdown }] }
    }
  }
  const error = new Error(`Unknown resource URI: ${uri}`)
  error.rpcCode = JSON_RPC.invalidParams
  throw error
}

async function handleOneMessage(msg, deps) {
  if (!isRecord(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: isRecord(msg) && isId(msg.id) ? msg.id : null,
      error: { code: JSON_RPC.invalidRequest, message: "Invalid JSON-RPC 2.0 request." }
    }
  }

  // Notifications carry no id and receive 202 Accepted with no body.
  if (!Object.hasOwn(msg, "id") || msg.id === undefined) {
    return null
  }
  if (!isId(msg.id)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: JSON_RPC.invalidRequest, message: "Request id must be a string, finite number, or null." }
    }
  }

  const { id, method, params } = msg
  switch (method) {
    case "initialize": {
      const requested = isRecord(params) ? params.protocolVersion : undefined
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateVersion(requested),
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false }
          },
          serverInfo: SERVER_INFO,
          instructions: instructions(deps.hasSession)
        }
      }
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} }
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: listTools(deps.hasSession) } }
    case "tools/call": {
      if (!isRecord(params) || typeof params.name !== "string") {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: JSON_RPC.invalidParams, message: "tools/call requires params.name." }
        }
      }
      const outcome = await callTool(params.name, params.arguments, deps)
      return { jsonrpc: "2.0", id, result: outcome }
    }
    case "resources/list":
      return { jsonrpc: "2.0", id, result: { resources: listResources(deps.hasSession) } }
    case "resources/read": {
      if (!isRecord(params) || typeof params.uri !== "string") {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: JSON_RPC.invalidParams, message: "resources/read requires params.uri." }
        }
      }
      try {
        const result = await readResource(params.uri, deps)
        return { jsonrpc: "2.0", id, result }
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: error?.rpcCode ?? JSON_RPC.internalError,
            message: error instanceof Error ? error.message : String(error)
          }
        }
      }
    }
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: JSON_RPC.methodNotFound, message: `Unknown method "${method}".` }
      }
  }
}

/**
 * Handle one Streamable HTTP MCP POST body.
 * Returns `{ status, body }` where `body === null` means 202 Accepted (notification).
 */
export async function handleMcpBody(rawBody, deps = { hasSession: false }) {
  let parsed
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: null,
        error: { code: JSON_RPC.parseError, message: "Parse error: body must be valid JSON." }
      }
    }
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0 || parsed.length > 32) {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: null,
          error: { code: JSON_RPC.invalidRequest, message: "Batch must contain 1 to 32 JSON-RPC messages." }
        }
      }
    }
    const responses = []
    for (const item of parsed) {
      const answer = await handleOneMessage(item, deps)
      if (answer !== null) responses.push(answer)
    }
    if (responses.length === 0) return { status: 202, body: null }
    return { status: 200, body: responses }
  }

  const answer = await handleOneMessage(parsed, deps)
  if (answer === null) return { status: 202, body: null }
  return { status: 200, body: answer }
}
