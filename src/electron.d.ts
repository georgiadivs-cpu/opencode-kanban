declare module "electron" {
  export interface NativeImage {
    toDataURL?(): string
  }

  export interface Rectangle {
    x: number
    y: number
    width: number
    height: number
  }

  export interface Display {
    id: number
    bounds: Rectangle
    workArea: Rectangle
    scaleFactor?: number
  }

  export interface WebPreferences {
    preload?: string
    contextIsolation?: boolean
    nodeIntegration?: boolean
    sandbox?: boolean
    webSecurity?: boolean
  }

  export interface WebContents {
    send(channel: string, ...args: unknown[]): void
    on(event: string, listener: (...args: any[]) => void): unknown
    close(): void
    getURL(): string
  }

  export interface BrowserWindowOptions {
    width?: number
    height?: number
    x?: number
    y?: number
    minWidth?: number
    minHeight?: number
    show?: boolean
    title?: string
    backgroundColor?: string
    webPreferences?: WebPreferences
  }

  export class WebContentsView {
    constructor(options?: unknown)
    webContents: WebContents
    setBounds(bounds: Rectangle): void
  }

  export class BrowserWindow {
    constructor(options?: BrowserWindowOptions)
    readonly id: number
    readonly webContents: WebContents
    isDestroyed(): boolean
    isMinimized(): boolean
    isVisible(): boolean
    loadFile(filePath: string, options?: Record<string, unknown>): Promise<void>
    show(): void
    focus(): void
    restore(): void
    close(): void
    destroy(): void
    getBounds(): Rectangle
    setBounds(bounds: Partial<Rectangle>): void
    on(event: string, listener: (...args: any[]) => void): this
    once(event: string, listener: (...args: any[]) => void): this
  }

  export const screen: {
    getAllDisplays(): Display[]
    getPrimaryDisplay(): Display
    getDisplayMatching(rect: Rectangle): Display
    on(event: string, listener: (...args: any[]) => void): unknown
    removeListener(event: string, listener: (...args: any[]) => void): unknown
  }

  export const ipcMain: {
    handle(channel: string, listener: (event: any, ...args: any[]) => any): void
    removeHandler(channel: string): void
    on(channel: string, listener: (event: any, ...args: any[]) => void): unknown
    removeListener(channel: string, listener: (event: any, ...args: any[]) => void): unknown
  }

  export const app: any
  export const shell: any
}
