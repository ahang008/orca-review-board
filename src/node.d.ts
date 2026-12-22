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
  export function existsSync(path: string): boolean
}

declare module 'node:os' {
  export function homedir(): string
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
