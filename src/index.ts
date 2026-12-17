import { Plugin } from "@opencode/plugin"
import { KanbanRpc } from "./rpc"
import {
  COLUMNS,
  META_KEY,
  cardKey,
  emptyMeta,
  isColumn,
  isSummarySource,
  normalizeChecklist,
  truncate,
  type CardCompact,
  type CardFinishedOutcome,
  type CardMeta,
  type CardView,
  type Column,
  type CreateCardInput,
  type SmartSummaryModel,
  type UpdateCardInput,
} from "./types"

type ServerCtx = Parameters<NonNullable<Parameters<typeof Plugin.define>[0]["setup"]>>[0]
type SessionInfo = Awaited<ReturnType<ServerCtx["session"]["get"]>>

const AUTO_SUMMARY_LIMIT = 1500
const TOOL_CONTEXT_LIMIT = 4000
const SMART_SUMMARY_LIMIT = 600
const SMART_SUMMARY_REPLY_LIMIT = 4000
const SMART_SUMMARY_PROMPT_LIMIT = 2000
const SETTINGS_KEY = "kanban.settings"

interface PluginSettings {
  smartSummaryModel: SmartSummaryModel | null
}

const DEFAULT_SETTINGS: PluginSettings = { smartSummaryModel: null }

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  const text = eventErrorText(error)
  return text ?? "Unknown error"
}

function parseSmartSummaryModel(value: unknown): SmartSummaryModel | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (typeof record.providerID !== "string" || typeof record.modelID !== "string") return null
  const providerID = record.providerID.trim()
  const modelID = record.modelID.trim()
  if (!providerID || !modelID) return null
  return { providerID, modelID }
}

async function loadSettings(ctx: ServerCtx): Promise<PluginSettings> {
  try {
    const raw = await ctx.storage.get(SETTINGS_KEY)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_SETTINGS }
    const record = raw as Record<string, unknown>
    return { smartSummaryModel: parseSmartSummaryModel(record.smartSummaryModel) }
  } catch (error) {
    console.error("[kanban] failed to load settings", error)
    return { ...DEFAULT_SETTINGS }
  }
}

async function savePluginSettings(ctx: ServerCtx, settings: PluginSettings): Promise<void> {
  await ctx.storage.set(SETTINGS_KEY, {
    smartSummaryModel: settings.smartSummaryModel
      ? {
          providerID: settings.smartSummaryModel.providerID,
          modelID: settings.smartSummaryModel.modelID,
        }
      : null,
  })
}

function eventErrorText(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim()
    return text || null
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim()
    if (typeof record.type === "string" && record.type.trim()) return record.type.trim()
    try {
      const json = JSON.stringify(value)
      if (json && json !== "{}") return json
    } catch {}
  }
  return null
}

function eventErrorFromData(data: unknown): string | null {
  if (!data || typeof data !== "object") return null
  const record = data as Record<string, unknown>
  return (
    eventErrorText(record.error) ??
    (typeof record.message === "string" && record.message.trim() ? record.message.trim() : null)
  )
}

function readMeta(session: SessionInfo): CardMeta | null {
  const metadata = session.metadata as Record<string, unknown> | undefined
  const raw = metadata?.[META_KEY]
  if (!raw || typeof raw !== "object") return null
  const value = raw as Record<string, unknown>
  const now = session.time?.created ?? Date.now()
  return {
    v: 1,
    column: isColumn(value.column) ? value.column : "todo",
    prompt: typeof value.prompt === "string" ? value.prompt : "",
    summary: typeof value.summary === "string" ? value.summary : "",
    summarySource: isSummarySource(value.summarySource) ? value.summarySource : "none",
    parentCardID: typeof value.parentCardID === "string" ? value.parentCardID : null,
    related: Array.isArray(value.related) ? value.related.filter((item): item is string => typeof item === "string") : [],
    checklist: normalizeChecklist(value.checklist),
    prefix: typeof value.prefix === "string" && value.prefix.trim() ? value.prefix.trim().toUpperCase() : null,
    number:
      typeof value.number === "number" && Number.isInteger(value.number) && value.number > 0 ? value.number : null,
    worktree: value.worktree === true,
    worktreeDirectory:
      typeof value.worktreeDirectory === "string" && value.worktreeDirectory.trim()
        ? value.worktreeDirectory.trim()
        : null,
    startedAt: typeof value.startedAt === "number" ? value.startedAt : null,
    createdAt: typeof value.createdAt === "number" ? value.createdAt : now,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : now,
  }
}

function toCardView(session: SessionInfo, meta: CardMeta, running: ReadonlySet<string>): CardView {
  return {
    sessionID: session.id,
    title: session.title?.trim() || "Untitled",
    column: meta.column,
    prompt: meta.prompt,
    summary: meta.summary,
    summarySource: meta.summarySource,
    parentCardID: meta.parentCardID,
    related: meta.related,
    checklist: meta.checklist,
    prefix: meta.prefix,
    number: meta.number,
    key: cardKey(meta.prefix, meta.number),
    worktree: meta.worktree,
    worktreeDirectory: meta.worktreeDirectory,
    startedAt: meta.startedAt,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    directory: session.location?.directory ?? null,
    running: running.has(session.id),
    outcome: session.outcome ?? null,
    cost: typeof session.cost === "number" ? session.cost : 0,
  }
}

function toCompact(card: CardView): CardCompact {
  return {
    sessionID: card.sessionID,
    title: card.title,
    column: card.column,
    running: card.running,
    summary: truncate(card.summary, 500),
    parentCardID: card.parentCardID,
    directory: card.directory,
    worktree: card.worktree,
    worktreeDirectory: card.worktreeDirectory,
    key: card.key,
    updatedAt: card.updatedAt,
  }
}

const PROJECT_COUNTERS_KEY = "kanban.projectCounters"
let identityQueue: Promise<unknown> = Promise.resolve()
const identityInitialized = new WeakSet<object>()

function withIdentityLock<T>(task: () => Promise<T>): Promise<T> {
  const run = identityQueue.then(task, task)
  identityQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function directoryBaseName(directory: string): string {
  const parts = directory.replace(/\\/g, "/").split("/").filter(Boolean)
  return parts[parts.length - 1] ?? ""
}

function projectPrefixTokens(directory: string): string[] {
  const base = directoryBaseName(directory)
  return base.split(/[^A-Za-z0-9]+/).filter(Boolean)
}

function sanitizePrefixPart(part: string): string {
  return part.replace(/[^A-Za-z0-9]/g, "").toUpperCase()
}

function deriveBasePrefix(directory: string): string {
  const tokens = projectPrefixTokens(directory)
  const first = tokens[0] ? sanitizePrefixPart(tokens[0]) : ""
  if (first) return first.slice(0, 12)
  const collapsed = sanitizePrefixPart(directoryBaseName(directory))
  return collapsed.slice(0, 8) || "TASK"
}

function prefixCandidates(directory: string): string[] {
  const tokens = projectPrefixTokens(directory)
  const base = deriveBasePrefix(directory)
  const candidates: string[] = [base]
  const rest = tokens.slice(1).map(sanitizePrefixPart).filter(Boolean)
  let suffix = ""
  for (const part of rest) {
    suffix += part[0] ?? ""
    const candidate = `${base}${suffix}`.slice(0, 16)
    if (!candidates.includes(candidate)) candidates.push(candidate)
  }
  for (let index = 2; index <= 99; index++) {
    const candidate = `${base}${index}`.slice(0, 16)
    if (!candidates.includes(candidate)) candidates.push(candidate)
  }
  return candidates
}

function chooseProjectPrefix(directory: string, prefixToDirectory: Map<string, string>): string {
  for (const candidate of prefixCandidates(directory)) {
    const owner = prefixToDirectory.get(candidate)
    if (!owner || owner === directory) return candidate
  }
  const base = deriveBasePrefix(directory)
  let index = 2
  while (prefixToDirectory.has(`${base}${index}`)) index++
  return `${base}${index}`.slice(0, 16)
}

async function readProjectCounters(ctx: ServerCtx): Promise<Record<string, number>> {
  try {
    const raw = await ctx.storage.get(PROJECT_COUNTERS_KEY)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
    const result: Record<string, number> = {}
    for (const [directory, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        result[directory] = Math.floor(value)
      }
    }
    return result
  } catch (error) {
    console.error("[kanban] failed to read project counters", error)
    return {}
  }
}

async function writeProjectCounters(ctx: ServerCtx, counters: Record<string, number>): Promise<void> {
  await ctx.storage.set(PROJECT_COUNTERS_KEY, counters)
}

async function ensureCardIdentities(ctx: ServerCtx): Promise<void> {
  if (identityInitialized.has(ctx)) return
  await withIdentityLock(async () => {
    if (identityInitialized.has(ctx)) return
    const sessions = await listAllSessions(ctx)
    const counters = await readProjectCounters(ctx)
    let countersChanged = false
    const entries: Array<{ session: SessionInfo; meta: CardMeta; directory: string }> = []
    for (const session of sessions) {
      const meta = readMeta(session)
      if (!meta) continue
      entries.push({ session, meta, directory: session.location?.directory ?? "" })
    }

    const directoryPrefix = new Map<string, string>()
    const prefixDirectory = new Map<string, string>()
    for (const entry of entries) {
      if (!entry.meta.prefix) continue
      if (!directoryPrefix.has(entry.directory)) {
        directoryPrefix.set(entry.directory, entry.meta.prefix)
      }
      if (!prefixDirectory.has(entry.meta.prefix)) {
        prefixDirectory.set(entry.meta.prefix, entry.directory)
      }
    }
    for (const entry of entries) {
      if (directoryPrefix.has(entry.directory)) continue
      const prefix = chooseProjectPrefix(entry.directory, prefixDirectory)
      directoryPrefix.set(entry.directory, prefix)
      if (!prefixDirectory.has(prefix)) prefixDirectory.set(prefix, entry.directory)
    }

    const desired = new Map<string, { prefix: string; number: number | null }>()
    const unnumbered = entries
      .filter((entry) => !entry.meta.number)
      .sort((a, b) => a.meta.createdAt - b.meta.createdAt || a.session.id.localeCompare(b.session.id))
    for (const entry of entries) {
      const prefix = directoryPrefix.get(entry.directory) ?? deriveBasePrefix(entry.directory)
      if (entry.meta.number) {
        if (!counters[entry.directory] || counters[entry.directory] < entry.meta.number) {
          counters[entry.directory] = entry.meta.number
          countersChanged = true
        }
        desired.set(entry.session.id, { prefix, number: entry.meta.number })
      } else {
        desired.set(entry.session.id, { prefix, number: null })
      }
    }
    for (const entry of unnumbered) {
      const prefix = directoryPrefix.get(entry.directory) ?? deriveBasePrefix(entry.directory)
      const next = (counters[entry.directory] ?? 0) + 1
      counters[entry.directory] = next
      countersChanged = true
      desired.set(entry.session.id, { prefix, number: next })
    }
    for (const entry of entries) {
      const target = desired.get(entry.session.id)
      if (!target) continue
      if (entry.meta.prefix === target.prefix && entry.meta.number === target.number) continue
      const fresh = await ctx.session.get({ sessionID: entry.session.id as never })
      const freshMeta = readMeta(fresh)
      if (!freshMeta) continue
      const nextMeta: CardMeta = {
        ...freshMeta,
        prefix: target.prefix,
        number: freshMeta.number ?? target.number,
      }
      if (nextMeta.prefix === freshMeta.prefix && nextMeta.number === freshMeta.number) continue
      await saveMeta(ctx, fresh, nextMeta)
    }
    if (countersChanged) await writeProjectCounters(ctx, counters)
    identityInitialized.add(ctx)
  })
}

async function allocateCardIdentity(
  ctx: ServerCtx,
  directory: string,
): Promise<{ prefix: string; number: number }> {
  await ensureCardIdentities(ctx)
  return withIdentityLock(async () => {
    const sessions = await listAllSessions(ctx)
    const counters = await readProjectCounters(ctx)
    const directoryPrefix = new Map<string, string>()
    const prefixDirectory = new Map<string, string>()
    let maxExisting = 0
    for (const session of sessions) {
      const meta = readMeta(session)
      if (!meta) continue
      const dir = session.location?.directory ?? ""
      if (meta.prefix) {
        if (!directoryPrefix.has(dir)) directoryPrefix.set(dir, meta.prefix)
        if (!prefixDirectory.has(meta.prefix)) prefixDirectory.set(meta.prefix, dir)
      }
      if (dir === directory && meta.number && meta.number > maxExisting) maxExisting = meta.number
    }
    let prefix = directoryPrefix.get(directory)
    if (!prefix) {
      prefix = chooseProjectPrefix(directory, prefixDirectory)
      directoryPrefix.set(directory, prefix)
      if (!prefixDirectory.has(prefix)) prefixDirectory.set(prefix, directory)
    }
    const next = Math.max(counters[directory] ?? 0, maxExisting) + 1
    counters[directory] = next
    await writeProjectCounters(ctx, counters)
    return { prefix, number: next }
  })
}

async function listAllSessions(ctx: ServerCtx): Promise<SessionInfo[]> {
  const all: SessionInfo[] = []
  let cursor: string | undefined
  for (let page = 0; page < 100; page++) {
    const response = await ctx.session.list(cursor ? { limit: 200, cursor: cursor as never } : { limit: 200 })
    all.push(...response.data)
    if (!response.cursor?.next) break
    cursor = response.cursor.next as unknown as string
  }
  return all
}

async function listCards(
  ctx: ServerCtx,
  running: ReadonlySet<string>,
  filter?: { column?: string },
): Promise<CardView[]> {
  await ensureCardIdentities(ctx)
  const sessions = await listAllSessions(ctx)
  const cards: CardView[] = []
  for (const session of sessions) {
    if (session.time?.archived) continue
    const meta = readMeta(session)
    if (!meta) continue
    if (filter?.column && meta.column !== filter.column) continue
    cards.push(toCardView(session, meta, running))
  }
  cards.sort((a, b) => b.updatedAt - a.updatedAt)
  return cards
}

async function getCard(ctx: ServerCtx, running: ReadonlySet<string>, sessionID: string): Promise<CardView> {
  const session = await ctx.session.get({ sessionID: sessionID as never })
  const meta = readMeta(session)
  if (!meta) throw new Error(`Kanban card not found for session ${sessionID}`)
  return toCardView(session, meta, running)
}

async function saveMeta(ctx: ServerCtx, session: SessionInfo, meta: CardMeta, title?: string): Promise<void> {
  const metadata = {
    ...((session.metadata as Record<string, unknown> | undefined) ?? {}),
    [META_KEY]: meta,
  }
  await ctx.session.update({
    sessionID: session.id,
    ...(title !== undefined ? { title } : {}),
    metadata: metadata as never,
  })
}

async function createCard(
  ctx: ServerCtx,
  running: Set<string>,
  input: CreateCardInput,
  fallbackDirectory: string,
): Promise<CardView> {
  const title = input.title.trim()
  if (!title) throw new Error("Card title must not be empty")

  let parentDirectory: string | null = null
  if (input.parentCardID) {
    const parent = await ctx.session.get({ sessionID: input.parentCardID as never })
    const parentMeta = readMeta(parent)
    if (!parentMeta) throw new Error(`Parent card not found: ${input.parentCardID}`)
    parentDirectory = parent.location?.directory ?? null
  }

  const column: Column = isColumn(input.column) ? input.column : "todo"
  const directory = input.directory?.trim() || parentDirectory || fallbackDirectory || ctx.location.directory
  const identity = await allocateCardIdentity(ctx, directory)
  const meta: CardMeta = {
    ...emptyMeta({
      column,
      prompt: input.prompt ?? "",
      parentCardID: input.parentCardID ?? null,
      related: Array.isArray(input.related) ? [...new Set(input.related.filter((item) => typeof item === "string"))] : [],
      checklist: input.checklist,
      worktree: input.worktree === true,
    }),
    prefix: identity.prefix,
    number: identity.number,
  }

  const created = await ctx.session.create({
    title,
    metadata: { [META_KEY]: meta } as never,
    location: { directory } as never,
  })

  if (input.start) {
    return startCard(ctx, running, created.id)
  }

  return getCard(ctx, running, created.id)
}

async function updateCard(
  ctx: ServerCtx,
  running: ReadonlySet<string>,
  input: UpdateCardInput,
): Promise<CardView> {
  const session = await ctx.session.get({ sessionID: input.sessionID as never })
  const meta = readMeta(session)
  if (!meta) throw new Error(`Kanban card not found for session ${input.sessionID}`)

  let nextTitle: string | undefined
  if (input.title !== undefined) {
    const title = input.title.trim()
    if (!title) throw new Error("Card title must not be empty")
    nextTitle = title
  }

  const next: CardMeta = { ...meta }

  if (input.prompt !== undefined) next.prompt = input.prompt

  if (input.summary !== undefined) {
    next.summary = input.summary
    next.summarySource = input.summarySource && isSummarySource(input.summarySource) ? input.summarySource : "manual"
  } else if (input.summarySource !== undefined && isSummarySource(input.summarySource)) {
    next.summarySource = input.summarySource
  }

  if (input.column !== undefined) {
    if (!isColumn(input.column)) throw new Error(`Unknown column: ${String(input.column)}`)
    next.column = input.column
  }

  if (input.parentCardID !== undefined) {
    if (input.parentCardID === null || input.parentCardID === "") {
      next.parentCardID = null
    } else {
      if (input.parentCardID === input.sessionID) throw new Error("A card cannot be its own parent")
      const parent = await ctx.session.get({ sessionID: input.parentCardID as never })
      if (!readMeta(parent)) throw new Error(`Parent card not found: ${input.parentCardID}`)
      next.parentCardID = input.parentCardID
    }
  }

  if (input.related !== undefined) {
    next.related = [...new Set(input.related.filter((item) => typeof item === "string" && item && item !== input.sessionID))]
  }

  if (input.checklist !== undefined) {
    next.checklist = normalizeChecklist(input.checklist)
  }

  if (input.worktree !== undefined) {
    if (typeof input.worktree !== "boolean") throw new Error("worktree must be a boolean")
    if (meta.worktreeDirectory && input.worktree === false) {
      throw new Error("Cannot disable worktree for a card that already has a worktree directory")
    }
    if (meta.startedAt && input.worktree !== meta.worktree) {
      throw new Error("Cannot change worktree setting after the card has started")
    }
    next.worktree = input.worktree
  }

  next.updatedAt = Date.now()
  await saveMeta(ctx, session, next, nextTitle)
  return getCard(ctx, running, input.sessionID)
}

function worktreeName(meta: CardMeta, sessionID: string): string {
  const key = cardKey(meta.prefix, meta.number)
  const base = key ? key.toLowerCase() : `card-${sessionID.slice(0, 8)}`
  const slug = base.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")
  return slug || `card-${sessionID.slice(0, 8)}`
}

async function startCard(ctx: ServerCtx, running: Set<string>, sessionID: string): Promise<CardView> {
  const session = await ctx.session.get({ sessionID: sessionID as never })
  const meta = readMeta(session)
  if (!meta) throw new Error(`Kanban card not found for session ${sessionID}`)
  const prompt = meta.prompt.trim()
  if (!prompt) throw new Error("Card has no prompt to start")

  const originalDirectory = session.location?.directory ?? null
  let worktreeDirectory = meta.worktreeDirectory
  let createdWorktree: string | null = null

  if (meta.worktree && !worktreeDirectory) {
    let created: { directory?: string } | undefined
    try {
      created = await ctx.worktree.create({
        projectID: session.projectID as never,
        name: worktreeName(meta, sessionID),
      })
    } catch (error) {
      throw new Error(`Failed to create worktree: ${errorMessage(error)}`)
    }
    const directory = typeof created?.directory === "string" ? created.directory.trim() : ""
    if (!directory) throw new Error("Worktree creation returned no directory")
    worktreeDirectory = directory
    createdWorktree = directory
    try {
      await ctx.session.move({ sessionID: sessionID as never, directory } as never)
    } catch (error) {
      try {
        await ctx.worktree.remove({ projectID: session.projectID as never, directory, force: true })
      } catch (removeError) {
        console.error("[kanban] failed to remove worktree after move failure", removeError)
      }
      throw new Error(`Failed to move session to worktree: ${errorMessage(error)}`)
    }
  }

  const now = Date.now()
  const next: CardMeta = {
    ...meta,
    worktreeDirectory,
    column: meta.startedAt ? meta.column : "in_progress",
    startedAt: meta.startedAt ?? now,
    updatedAt: now,
  }

  const rollback = async () => {
    let restoredMeta = meta
    if (createdWorktree) {
      let movedBack = false
      if (originalDirectory && originalDirectory !== createdWorktree) {
        try {
          await ctx.session.move({ sessionID: sessionID as never, directory: originalDirectory } as never)
          movedBack = true
        } catch (moveError) {
          console.error("[kanban] failed to move session back after start failure", moveError)
        }
      }
      if (movedBack) {
        try {
          await ctx.worktree.remove({ projectID: session.projectID as never, directory: createdWorktree, force: false })
        } catch (removeError) {
          console.error("[kanban] failed to remove worktree after start failure", removeError)
        }
      } else {
        restoredMeta = { ...meta, worktreeDirectory: createdWorktree }
      }
    }
    try {
      await saveMeta(ctx, session, restoredMeta)
    } catch (restoreError) {
      console.error("[kanban] failed to restore card metadata after start failure", restoreError)
    }
  }

  try {
    await saveMeta(ctx, session, next)
    await ctx.session.prompt({ sessionID: sessionID as never, text: prompt })
  } catch (error) {
    await rollback()
    throw error
  }
  running.add(sessionID)
  return getCard(ctx, running, sessionID)
}

async function extractLastReply(ctx: ServerCtx, sessionID: string): Promise<string> {
  const messages = await ctx.session.context({ sessionID: sessionID as never })
  let compactionSummary = ""
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as any
    if (message.type === "assistant" && Array.isArray(message.content)) {
      const text = message.content
        .filter((part: any) => part.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n\n")
        .trim()
      if (text) return text
    }
    if (
      !compactionSummary &&
      message.type === "compaction" &&
      message.status === "completed" &&
      typeof message.summary === "string" &&
      message.summary.trim()
    ) {
      compactionSummary = message.summary.trim()
    }
  }
  return compactionSummary
}

async function extractSummaryContext(
  ctx: ServerCtx,
  sessionID: string,
): Promise<{ reply: string; compaction: string }> {
  const messages = await ctx.session.context({ sessionID: sessionID as never })
  let reply = ""
  let compaction = ""
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as any
    if (!reply && message.type === "assistant" && Array.isArray(message.content)) {
      const text = message.content
        .filter((part: any) => part.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n\n")
        .trim()
      if (text) reply = text
    }
    if (
      !compaction &&
      message.type === "compaction" &&
      message.status === "completed" &&
      typeof message.summary === "string" &&
      message.summary.trim()
    ) {
      compaction = message.summary.trim()
    }
    if (reply && compaction) break
  }
  return { reply, compaction }
}

async function resolveSmartSummaryModel(
  ctx: ServerCtx,
  session: SessionInfo,
  settings: PluginSettings,
): Promise<SmartSummaryModel> {
  if (settings.smartSummaryModel) {
    return { ...settings.smartSummaryModel }
  }
  const sessionModel = session.model
  if (
    sessionModel &&
    typeof sessionModel.providerID === "string" &&
    typeof sessionModel.id === "string" &&
    sessionModel.providerID &&
    sessionModel.id
  ) {
    return { providerID: sessionModel.providerID, modelID: sessionModel.id }
  }
  const directory = session.location?.directory ?? ctx.location.directory
  const locationInput = directory ? { location: { directory } } : undefined
  try {
    const fallback = await ctx.model.default(locationInput)
    const model = fallback?.data
    if (model && typeof model.providerID === "string" && typeof model.id === "string") {
      return { providerID: model.providerID, modelID: model.id }
    }
  } catch (error) {
    console.error("[kanban] model.default failed", error)
  }
  try {
    const list = await ctx.model.list(locationInput)
    const first = (list?.data ?? []).find((model) => !model.type || model.type === "chat")
    if (first) return { providerID: first.providerID, modelID: first.id }
  } catch (error) {
    console.error("[kanban] model.list failed", error)
  }
  throw new Error("No model available for smart summary")
}

function buildSmartSummaryPrompt(
  session: SessionInfo,
  meta: CardMeta,
  reply: string,
  compaction: string,
): string {
  const lines = [
    "Ты формируешь краткое кэш-саммари карточки канбана для других агентов.",
    "Верни только текст саммари, без вступлений и без Markdown-заголовков.",
    "Требования:",
    "- 3–5 коротких пунктов, всего не более 600 символов.",
    "- Структура по разделам: «Что сделано», «Файлы», «Проверки», «Риски». Пустые разделы опускай.",
    "- Язык — русский (как интерфейс) либо язык промпта карточки, если он не русский.",
    "- Опирайся только на факты из данных ниже, ничего не выдумывай.",
    "",
    `Название карточки: ${truncate(session.title?.trim() || "Untitled", 300)}`,
  ]
  if (meta.prompt.trim()) {
    lines.push(`Промпт карточки:\n${truncate(meta.prompt, SMART_SUMMARY_PROMPT_LIMIT)}`)
  }
  if (reply) {
    lines.push(`Последний ответ ассистента:\n${truncate(reply, SMART_SUMMARY_REPLY_LIMIT)}`)
  }
  if (compaction) {
    lines.push(`Compaction summary:\n${truncate(compaction, SMART_SUMMARY_REPLY_LIMIT)}`)
  }
  return lines.join("\n\n")
}

function normalizeSmartSummary(text: string): string {
  let value = text.trim()
  const fenced = value.match(/^```[^\n]*\n([\s\S]*?)\n?```$/)
  if (fenced) value = fenced[1].trim()
  return truncate(value, SMART_SUMMARY_LIMIT)
}

async function generateSmartSummary(
  ctx: ServerCtx,
  running: ReadonlySet<string>,
  sessionID: string,
  options: { force: boolean },
): Promise<{ card: CardView; saved: boolean }> {
  const session = await ctx.session.get({ sessionID: sessionID as never })
  const meta = readMeta(session)
  if (!meta) throw new Error(`Kanban card not found for session ${sessionID}`)
  if (!options.force && (meta.summarySource === "manual" || meta.summarySource === "agent")) {
    return { card: toCardView(session, meta, running), saved: false }
  }

  const { reply, compaction } = await extractSummaryContext(ctx, sessionID)
  if (!reply && !compaction) throw new Error("No assistant reply found in session yet")

  const settings = await loadSettings(ctx)
  const model = await resolveSmartSummaryModel(ctx, session, settings)
  const prompt = buildSmartSummaryPrompt(session, meta, reply, compaction)
  let result: { text?: string }
  try {
    result = await ctx.experimental.generate.text({
      model: { providerID: model.providerID, id: model.modelID } as never,
      prompt,
    })
  } catch (error) {
    throw new Error(`Smart summary generation failed: ${errorMessage(error)}`)
  }
  const summary = normalizeSmartSummary(typeof result?.text === "string" ? result.text : "")
  if (!summary) throw new Error("Smart summary model returned empty response")

  const freshSession = await ctx.session.get({ sessionID: sessionID as never })
  const freshMeta = readMeta(freshSession)
  if (!freshMeta) throw new Error(`Kanban card not found for session ${sessionID}`)
  if (!options.force && (freshMeta.summarySource === "manual" || freshMeta.summarySource === "agent")) {
    return { card: toCardView(freshSession, freshMeta, running), saved: false }
  }
  const next: CardMeta = {
    ...freshMeta,
    summary,
    summarySource: "ai",
    updatedAt: Date.now(),
  }
  await saveMeta(ctx, freshSession, next)
  return { card: await getCard(ctx, running, sessionID), saved: true }
}

async function refreshSummary(ctx: ServerCtx, running: ReadonlySet<string>, sessionID: string): Promise<CardView> {
  const session = await ctx.session.get({ sessionID: sessionID as never })
  const meta = readMeta(session)
  if (!meta) throw new Error(`Kanban card not found for session ${sessionID}`)
  const reply = await extractLastReply(ctx, sessionID)
  if (!reply) throw new Error("No assistant reply found in session yet")
  const next: CardMeta = {
    ...meta,
    summary: truncate(reply, AUTO_SUMMARY_LIMIT),
    summarySource: "auto",
    updatedAt: Date.now(),
  }
  await saveMeta(ctx, session, next)
  return getCard(ctx, running, sessionID)
}

async function removeCard(ctx: ServerCtx, running: Set<string>, sessionID: string): Promise<{ ok: boolean }> {
  const session = await ctx.session.get({ sessionID: sessionID as never })
  if (!readMeta(session)) throw new Error(`Kanban card not found for session ${sessionID}`)
  running.delete(sessionID)
  await ctx.session.remove({ sessionID: sessionID as never })
  return { ok: true }
}

const jsonObject = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object" as const,
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
})

const stringProp = { type: "string" } as const
const booleanProp = { type: "boolean" } as const
const stringArrayProp = { type: "array", items: { type: "string" } } as const
const nullableStringProp = { anyOf: [{ type: "string" }, { type: "null" }] } as const

export default Plugin.define({
  id: "kanban",
  async setup(ctx) {
    const running = new Set<string>()
    const controller = new AbortController()
    await ensureCardIdentities(ctx)

    const rpcRegistration = await ctx.rpc.register(KanbanRpc, {
      list: async (input) => {
        const filter = input as { column?: string }
        const cards = await listCards(ctx, running, filter.column ? { column: filter.column } : undefined)
        return { cards }
      },
      create: async (input) => {
        const data = input as CreateCardInput
        const card = await createCard(ctx, running, data, ctx.location.directory)
        return { card }
      },
      update: async (input) => {
        const card = await updateCard(ctx, running, input as UpdateCardInput)
        return { card }
      },
      start: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const card = await startCard(ctx, running, sessionID)
        return { card }
      },
      refreshSummary: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const card = await refreshSummary(ctx, running, sessionID)
        return { card }
      },
      smartSummary: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const result = await generateSmartSummary(ctx, running, sessionID, { force: true })
        return { card: result.card }
      },
      getSettings: async () => {
        const settings = await loadSettings(ctx)
        return { smartSummaryModel: settings.smartSummaryModel }
      },
      saveSettings: async (input) => {
        const data = (input ?? {}) as { smartSummaryModel?: unknown }
        const smartSummaryModel = parseSmartSummaryModel(data.smartSummaryModel)
        await savePluginSettings(ctx, { smartSummaryModel })
        return { smartSummaryModel }
      },
      remove: async (input) => {
        const { sessionID } = input as { sessionID: string }
        return removeCard(ctx, running, sessionID)
      },
    })

    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "kanban",
        description: "Kanban task board where every card is an OpenCode session. Cards cache a short summary for cheap cross-session reads.",
      })

      editor.add({
        name: "list",
        description:
          "List kanban cards compactly (id, title, column, directory, status, cached summary). Optional filters: column, parentCardID, directory. Use this before reading another session to avoid loading full transcripts.",
        input: jsonObject({ column: stringProp, parentCardID: stringProp, directory: stringProp }),
        options: { namespace: "kanban" },
        execute: async (raw) => {
          const input = (raw ?? {}) as { column?: string; parentCardID?: string; directory?: string }
          let cards = await listCards(ctx, running, input.column ? { column: input.column } : undefined)
          if (input.parentCardID) cards = cards.filter((card) => card.parentCardID === input.parentCardID)
          if (input.directory) cards = cards.filter((card) => card.directory === input.directory)
          return { content: JSON.stringify({ count: cards.length, cards: cards.map(toCompact) }) }
        },
      })

      editor.add({
        name: "get",
        description:
          "Get one kanban card with its cached summary and direct children. detail='card' (default) is cheapest; detail='context' adds the last assistant reply from that session.",
        input: jsonObject({ sessionID: stringProp, detail: { type: "string", enum: ["card", "context"] } }, ["sessionID"]),
        options: { namespace: "kanban" },
        execute: async (raw) => {
          const input = raw as { sessionID: string; detail?: "card" | "context" }
          const card = await getCard(ctx, running, input.sessionID)
          const all = await listCards(ctx, running)
          const children = all.filter((item) => item.parentCardID === card.sessionID).map(toCompact)
          let lastAssistant: string | null = null
          if (input.detail === "context") {
            const reply = await extractLastReply(ctx, card.sessionID)
            lastAssistant = reply ? truncate(reply, TOOL_CONTEXT_LIMIT) : null
          }
          return {
            content: JSON.stringify({
              card: { ...card, prompt: truncate(card.prompt, 4000) },
              children,
              ...(input.detail === "context" ? { lastAssistant } : {}),
            }),
          }
        },
      })

      editor.add({
        name: "create",
        description:
          "Create a kanban card as a new independent session in ToDo. Optional prompt is sent when the card is started; parentCardID links it under another card without waking the parent session. Set worktree=true to start the card in its own git worktree folder.",
        input: jsonObject(
          {
            title: stringProp,
            prompt: stringProp,
            column: { type: "string", enum: [...COLUMNS] },
            directory: nullableStringProp,
            parentCardID: nullableStringProp,
            related: stringArrayProp,
            worktree: booleanProp,
            start: booleanProp,
          },
          ["title"],
        ),
        options: { namespace: "kanban" },
        execute: async (raw, context) => {
          const input = (raw ?? {}) as CreateCardInput
          let fallback: string = ctx.location.directory
          try {
            const current = await ctx.session.get({ sessionID: context.sessionID })
            fallback = current.location?.directory ?? fallback
          } catch {}
          const card = await createCard(ctx, running, input, fallback)
          return { content: JSON.stringify({ card: toCompact(card) }) }
        },
      })

      editor.add({
        name: "update",
        description:
          "Update a kanban card: column, title, prompt, related links, parentCardID, worktree flag or cached summary. Omit sessionID to update the current session's card; use summary to write your final result for other agents.",
        input: jsonObject({
          sessionID: stringProp,
          title: stringProp,
          prompt: stringProp,
          summary: stringProp,
          column: { type: "string", enum: [...COLUMNS] },
          parentCardID: nullableStringProp,
          related: stringArrayProp,
          worktree: booleanProp,
        }),
        options: { namespace: "kanban" },
        execute: async (raw, context) => {
          const input = (raw ?? {}) as Partial<UpdateCardInput>
          const sessionID = input.sessionID || context.sessionID
          const patch: UpdateCardInput = {
            ...input,
            sessionID,
            ...(input.summary !== undefined ? { summarySource: "agent" as const } : {}),
          } as UpdateCardInput
          const card = await updateCard(ctx, running, patch)
          return { content: JSON.stringify({ card: toCompact(card) }) }
        },
      })

      editor.add({
        name: "start",
        description: "Start a card's session by sending its stored prompt. Moves a not-yet-started card to In Progress.",
        input: jsonObject({ sessionID: stringProp }, ["sessionID"]),
        options: { namespace: "kanban" },
        execute: async (raw) => {
          const { sessionID } = raw as { sessionID: string }
          const card = await startCard(ctx, running, sessionID)
          return { content: JSON.stringify({ card: toCompact(card) }) }
        },
      })
    })

    void (async () => {
      try {
        const types = [
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
        ] as const
        for await (const event of ctx.event.subscribe({ types: [...types], signal: controller.signal })) {
          const sessionID = event.data.sessionID as string
          if (event.type === "session.execution.started") {
            running.add(sessionID)
            continue
          }
          running.delete(sessionID)
          const outcome: CardFinishedOutcome =
            event.type === "session.execution.succeeded"
              ? "succeeded"
              : event.type === "session.execution.failed"
                ? "failed"
                : "interrupted"
          try {
            const session = await ctx.session.get({ sessionID })
            const meta = readMeta(session)
            if (!meta) continue

            let summary = meta.summary
            let error: string | null = null

            if (outcome === "succeeded") {
              if (meta.summarySource !== "manual" && meta.summarySource !== "agent") {
                let smartHandled = false
                try {
                  const result = await generateSmartSummary(ctx, running, sessionID, { force: false })
                  summary = result.card.summary
                  smartHandled = true
                } catch (error) {
                  console.error("[kanban] smart summary failed", error)
                }
                if (!smartHandled) {
                  try {
                    const freshSession = await ctx.session.get({ sessionID })
                    const freshMeta = readMeta(freshSession)
                    if (freshMeta && freshMeta.summarySource !== "manual" && freshMeta.summarySource !== "agent") {
                      const reply = await extractLastReply(ctx, sessionID)
                      if (reply) {
                        const next: CardMeta = {
                          ...freshMeta,
                          summary: truncate(reply, AUTO_SUMMARY_LIMIT),
                          summarySource: "auto",
                          updatedAt: Date.now(),
                        }
                        await saveMeta(ctx, freshSession, next)
                        summary = next.summary
                      }
                    } else if (freshMeta) {
                      summary = freshMeta.summary
                    }
                  } catch (error) {
                    console.error("[kanban] auto summary failed", error)
                  }
                }
              }
            } else {
              error = eventErrorFromData(event.data)
            }

            const eventID =
              typeof event.id === "string" && event.id
                ? event.id
                : `${sessionID}:${typeof event.created === "number" ? event.created : Date.now()}`
            try {
              await rpcRegistration.events.emit("cardFinished", {
                sessionID,
                title: session.title?.trim() || "Untitled",
                outcome,
                summary,
                error,
                eventID,
              })
            } catch (error) {
              console.error("[kanban] cardFinished emit failed", error)
            }
          } catch (error) {
            console.error("[kanban] execution event handling failed", error)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("[kanban] event loop failed", error)
      }
    })()

    return async () => {
      controller.abort()
      await rpcRegistration.dispose()
      await toolRegistration.dispose()
    }
  },
})
