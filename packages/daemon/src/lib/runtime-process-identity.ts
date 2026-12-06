export type ProcessIdentity = { seconds: number; microseconds: number };
const ffi =
  process.platform === 'darwin' && process.versions.bun ? await import('bun:ffi') : undefined;
let reader: ((pid: number, data: Uint8Array) => number) | undefined;

function nativeReader(ffi: typeof import('bun:ffi')) {
  const library = ffi.dlopen('/usr/lib/libproc.dylib', {
    proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
  });
  return (pid: number, data: Uint8Array) =>
    library.symbols.proc_pidinfo(pid, 3, 0, ffi.ptr(data), data.byteLength);
}

export function readProcessIdentity(pid: number): ProcessIdentity | null {
  if (!ffi) return null;
  try {
    const data = new Uint8Array(136);
    const read = (reader ??= nativeReader(ffi));
    if (read(pid, data) !== data.byteLength) return null;
    const view = new DataView(data.buffer);
    if (view.getUint32(12, true) !== pid || view.getUint32(20, true) !== process.getuid?.())
      return null;
    return {
      seconds: Number(view.getBigUint64(120, true)),
      microseconds: Number(view.getBigUint64(128, true)),
    };
  } catch {
    return null;
  }
}
