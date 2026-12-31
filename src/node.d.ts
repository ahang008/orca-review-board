// Minimal Node.js declarations so `tsc --noEmit` works cleanly without installing @types/node.
declare module 'node:buffer' {
  export const Buffer: {
    from(value: string, encoding: 'base64'): Uint8Array
    byteLength(value: string): number
  }
}

declare module 'node:zlib' {
  export function gzipSync(input: string): { toString(encoding: 'base64'): string }
  export function gunzipSync(input: Uint8Array): { toString(encoding: 'utf8'): string }
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    timeout?: number
    maxBuffer?: number
    env?: Record<string, string | undefined>
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}

declare module 'node:fs' {
  export interface Stats {
    ino: number
    mtimeMs: number
    size: number
    isFile(): boolean
  }
  export function existsSync(path: string): boolean
  export function mkdtempSync(prefix: string): string
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function writeFileSync(path: string, data: string, options?: { mode?: number; encoding?: string }): void
  export function statSync(path: string, options?: { throwIfNoEntry?: boolean }): Stats | undefined
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  const path: {
    join(...paths: string[]): string
    resolve(...paths: string[]): string
    sep: string
  }
  export default path
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string
  export function pathToFileURL(path: string): { href: string }
}

declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(location: string, options?: { readOnly?: boolean; timeout?: number })
    exec(sql: string): void
    prepare(sql: string): {
      all(): Record<string, unknown>[]
      get(): Record<string, unknown> | undefined
    }
    close(): void
  }
}

declare const process: {
  platform: string
  execPath: string
  env: Record<string, string | undefined>
  resourcesPath?: string
}
