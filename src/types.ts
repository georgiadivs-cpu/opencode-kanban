export const COLUMNS = ["todo", "in_progress", "test", "done"] as const

export type Column = (typeof COLUMNS)[number]

export type SummarySource = "none" | "agent" | "auto" | "manual" | "ai"

export interface SmartSummaryModel {
  providerID: string
  modelID: string
}

export type CardFinishedOutcome = "succeeded" | "failed" | "interrupted"

export interface CardFinishedEvent {
  sessionID: string
  title: string
  outcome: CardFinishedOutcome
  summary: string
  error: string | null
  eventID: string
}

export const META_KEY = "kanban"

export const COLUMN_TITLES: Record<Column, string> = {
  todo: "ToDo",
  in_progress: "In Progress",
  test: "Test",
  done: "Done",
}

export interface CardMeta {
  v: 1
  column: Column
  prompt: string
  summary: string
  summarySource: SummarySource
  parentCardID: string | null
  related: string[]
  startedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface CardView {
  sessionID: string
  title: string
  column: Column
  prompt: string
  summary: string
  summarySource: SummarySource
  parentCardID: string | null
  related: string[]
  startedAt: number | null
  createdAt: number
  updatedAt: number
  directory: string | null
  running: boolean
  outcome: string | null
  cost: number
}

export interface CardCompact {
  sessionID: string
  title: string
  column: Column
  running: boolean
  summary: string
  parentCardID: string | null
  directory: string | null
  updatedAt: number
}

export interface CreateCardInput {
  title: string
  prompt?: string
  column?: Column
  directory?: string | null
  parentCardID?: string | null
  related?: string[]
  start?: boolean
}

export interface UpdateCardInput {
  sessionID: string
  title?: string
  prompt?: string
  summary?: string
  summarySource?: SummarySource
  column?: Column
  parentCardID?: string | null
  related?: string[]
}

export function isColumn(value: unknown): value is Column {
  return typeof value === "string" && (COLUMNS as readonly string[]).includes(value)
}

export function isSummarySource(value: unknown): value is SummarySource {
  return value === "none" || value === "agent" || value === "auto" || value === "manual" || value === "ai"
}

export function truncate(text: string, max: number): string {
  const normalized = text.trim()
  if (normalized.length <= max) return normalized
  return normalized.slice(0, max - 1).trimEnd() + "…"
}

export function emptyMeta(input: {
  column?: Column
  prompt?: string
  parentCardID?: string | null
  related?: string[]
  now?: number
}): CardMeta {
  const now = input.now ?? Date.now()
  return {
    v: 1,
    column: input.column ?? "todo",
    prompt: input.prompt ?? "",
    summary: "",
    summarySource: "none",
    parentCardID: input.parentCardID ?? null,
    related: input.related ?? [],
    startedAt: null,
    createdAt: now,
    updatedAt: now,
  }
}
