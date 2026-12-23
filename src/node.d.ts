// Minimal Node.js declarations so `tsc --noEmit` works cleanly without installing @types/node.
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

declare module 'node:buffer' {
  export const Buffer: {
    byteLength(text: string): number
  }
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function writeFileSync(path: string, data: string, encoding?: string): void
  export function unlinkSync(path: string): void
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:path' {
  const path: {
    join(...paths: string[]): string
  }
  export default path
}

declare const process: {
  platform: string
  env: Record<string, string | undefined>
  resourcesPath?: string
}
