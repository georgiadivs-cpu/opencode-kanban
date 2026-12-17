export {}

declare global {
  interface KanbanPopoutContext {
    serverID: string
    directory: string
  }

  interface KanbanPopoutBridge {
    rpc(method: string, input?: unknown): Promise<unknown>
    getContext(): Promise<KanbanPopoutContext>
    openSession(sessionID: string): void
    viewGet(): Promise<string>
    viewSet(value: string): Promise<void>
    reveal(path: string): Promise<boolean>
    close(): void
  }

  interface Window {
    kanbanPopout: KanbanPopoutBridge
  }
}
