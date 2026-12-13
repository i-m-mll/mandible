/** The part of Bun's FFI that `free-space.ts` uses; the project does not load Bun's type package. */
declare module "bun:ffi" {
  export const FFIType: Record<"ptr" | "u64" | "i64" | "i32" | "u32" | "bool" | "void", number>;
  export function dlopen(path: string, symbols: Record<string, { args: number[]; returns: number }>): { symbols: Record<string, (...args: never[]) => unknown> };
}
