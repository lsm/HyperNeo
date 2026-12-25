const MiB = 1024 * 1024;
const headerBytes = 5;
export const MAX_RELAY_VIDEO_BYTES = 8 * MiB;
const mediaEnvelopeBytes = 4096;

export type TunnelPhase = 'unauthenticated' | 'authenticated';
export type TunnelDirection = 'toDaemon' | 'toPhone';
type TunnelType = 1 | 2 | 3 | 4;
type Header = { value: TunnelType } | { reason: 'type' | 'phase' | 'length' };

export function decideTunnelHeader(
  phase: TunnelPhase,
  direction: TunnelDirection,
  type: number,
  length: number
): Header {
  if (type !== 1 && type !== 2 && type !== 3 && type !== 4) return { reason: 'type' };
  if (type !== 1 && (type === 2) !== (phase === 'unauthenticated')) return { reason: 'phase' };
  const caps = [
    0,
    16 * 1024,
    direction === 'toDaemon' ? 4096 : 64,
    (direction === 'toDaemon' ? 32 : 40) * MiB,
    (direction === 'toDaemon' ? 4 * Math.ceil(MAX_RELAY_VIDEO_BYTES / 3) : 5 * MiB) +
      mediaEnvelopeBytes,
  ];
  return length <= caps[type] ? { value: type } : { reason: 'length' };
}

export function encodeTunnelMessage(type: TunnelType, message: string) {
  const bodyBytes = Buffer.byteLength(message);
  const frame = Buffer.allocUnsafe(headerBytes + bodyBytes);
  frame[0] = type;
  frame.writeUInt32BE(bodyBytes, 1);
  frame.write(message, headerBytes);
  return frame;
}

export class TunnelReader {
  #header = Buffer.alloc(headerBytes);
  #used = 0;
  #body?: Buffer;
  #type: TunnelType = 1;

  constructor(
    private readonly decide: (type: number, length: number) => Header,
    private readonly reserve: (bytes: number) => boolean,
    private readonly dispatch: (
      type: TunnelType,
      body: string,
      bytes: number,
      more: boolean
    ) => void | Promise<void>
  ) {}

  get partial() {
    return !!this.#body || this.#used > 0;
  }

  async read(chunk: Uint8Array) {
    while (chunk.length) {
      const target = this.#body ?? this.#header;
      const take = Math.min(chunk.length, target.length - this.#used);
      target.set(chunk.subarray(0, take), this.#used);
      chunk = chunk.subarray(take);
      this.#used += take;
      if (this.#used < target.length) return;
      this.#used = 0;
      if (!this.#body) {
        const length = this.#header.readUInt32BE(1);
        const decision = this.decide(this.#header[0], length);
        if ('reason' in decision) throw new Error(decision.reason);
        if (!this.reserve(length)) throw new Error('budget');
        this.#type = decision.value;
        this.#body = Buffer.allocUnsafe(length);
        if (length) continue;
      }
      const bytes = this.#body.length;
      const body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(this.#body);
      this.#body = undefined;
      await this.dispatch(this.#type, body, bytes, chunk.length > 0);
    }
  }
}
