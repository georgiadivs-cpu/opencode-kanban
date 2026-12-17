import { Rpc } from "@opencode/plugin/rpc"

const nullableString = { anyOf: [{ type: "string" }, { type: "null" }] } as const
const nullableNumber = { anyOf: [{ type: "number" }, { type: "null" }] } as const
const summarySourceSchema = {
  type: "string",
  enum: ["none", "agent", "auto", "manual", "ai"],
} as const
const smartSummaryModelSchema = {
  anyOf: [
    {
      type: "object",
      properties: {
        providerID: { type: "string" },
        modelID: { type: "string" },
      },
      required: ["providerID", "modelID"],
      additionalProperties: false,
    },
    { type: "null" },
  ],
} as const

const checklistItemSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    text: { type: "string" },
    done: { type: "boolean" },
  },
  required: ["id", "text", "done"],
  additionalProperties: false,
} as const

const cardSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    title: { type: "string" },
    column: { type: "string" },
    prompt: { type: "string" },
    summary: { type: "string" },
    summarySource: summarySourceSchema,
    parentCardID: nullableString,
    related: { type: "array", items: { type: "string" } },
    checklist: { type: "array", items: checklistItemSchema },
    prefix: nullableString,
    number: nullableNumber,
    key: nullableString,
    worktree: { type: "boolean" },
    worktreeDirectory: nullableString,
    startedAt: nullableNumber,
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    directory: nullableString,
    running: { type: "boolean" },
    outcome: nullableString,
    cost: { type: "number" },
  },
  required: [
    "sessionID",
    "title",
    "column",
    "prompt",
    "summary",
    "summarySource",
    "parentCardID",
    "related",
    "checklist",
    "prefix",
    "number",
    "key",
    "worktree",
    "worktreeDirectory",
    "startedAt",
    "createdAt",
    "updatedAt",
    "directory",
    "running",
    "outcome",
    "cost",
  ],
} as const

const empty = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

const cardFinishedSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    title: { type: "string" },
    outcome: { type: "string", enum: ["succeeded", "failed", "interrupted"] },
    summary: { type: "string" },
    error: nullableString,
    eventID: { type: "string" },
  },
  required: ["sessionID", "title", "outcome", "summary", "error", "eventID"],
  additionalProperties: false,
} as const

export const KanbanRpc = Rpc.define({
  id: "kanban",
  methods: {
    list: {
      input: {
        type: "object",
        properties: {
          column: { type: "string" },
        },
      },
      output: {
        type: "object",
        properties: {
          cards: { type: "array", items: cardSchema },
        },
        required: ["cards"],
      },
    },
    create: {
      input: {
        type: "object",
        properties: {
          title: { type: "string" },
          prompt: { type: "string" },
          column: { type: "string" },
          directory: nullableString,
          parentCardID: nullableString,
          related: { type: "array", items: { type: "string" } },
          checklist: { type: "array", items: checklistItemSchema },
          worktree: { type: "boolean" },
          start: { type: "boolean" },
        },
        required: ["title"],
      },
      output: {
        type: "object",
        properties: { card: cardSchema },
        required: ["card"],
      },
    },
    update: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          title: { type: "string" },
          prompt: { type: "string" },
          summary: { type: "string" },
          summarySource: summarySourceSchema,
          column: { type: "string" },
          parentCardID: nullableString,
          related: { type: "array", items: { type: "string" } },
          checklist: { type: "array", items: checklistItemSchema },
          worktree: { type: "boolean" },
        },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: { card: cardSchema },
        required: ["card"],
      },
    },
    start: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: { card: cardSchema },
        required: ["card"],
      },
    },
    refreshSummary: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: { card: cardSchema },
        required: ["card"],
      },
    },
    smartSummary: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: { card: cardSchema },
        required: ["card"],
      },
    },
    getSettings: {
      input: empty,
      output: {
        type: "object",
        properties: { smartSummaryModel: smartSummaryModelSchema },
        required: ["smartSummaryModel"],
      },
    },
    saveSettings: {
      input: {
        type: "object",
        properties: { smartSummaryModel: smartSummaryModelSchema },
        required: ["smartSummaryModel"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { smartSummaryModel: smartSummaryModelSchema },
        required: ["smartSummaryModel"],
      },
    },
    remove: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
  },
  events: {
    cardFinished: {
      schema: cardFinishedSchema,
    },
  },
})

export { empty as emptySchema }
