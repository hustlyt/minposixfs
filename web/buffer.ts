/* buffer: a stand-in for Node's Buffer, for browsers.  It only has what the
   filesystem and the shell use. */

class Bytes extends Uint8Array {
  readUInt32LE(at: number = 0): number {
    return this.readInt32LE(at) >>> 0;
  }

  readInt32LE(at: number): number {
    return this[at] | this[at + 1] << 8 | this[at + 2] << 16 | this[at + 3] << 24;
  }

  writeUInt32LE(value: number, at: number = 0): void {
    for (let i = 0; i < 4; i++) this[at + i] = value >>> 8 * i;
  }

  readBigUInt64LE(at: number): bigint {
    return BigInt(this.readUInt32LE(at)) | BigInt(this.readUInt32LE(at + 4)) << 32n;
  }

  writeBigUInt64LE(value: bigint, at: number): void {
    this.writeUInt32LE(Number(value & 0xffffffffn), at);
    this.writeUInt32LE(Number(value >> 32n & 0xffffffffn), at + 4);
  }

  writeBigInt64LE(value: bigint, at: number): void {
    this.writeBigUInt64LE(value, at);
  }

  copy(target: Uint8Array, to: number = 0, start: number = 0, end: number = this.length): void {
    target.set(this.subarray(start, Math.min(end, start + target.length - to)), to);
  }

  equals(other: Uint8Array): boolean {
    return this.length == other.length && this.every((byte: number, i: number): boolean => byte == other[i]);
  }

  /* In these, there's a character for each byte. */
  toString(_encoding?: 'latin1', start: number = 0, end: number = this.length): string {
    return Array.from(this.subarray(start, end), (byte: number): string => String.fromCharCode(byte)).join('');
  }

  write(text: string, at: number, _encoding?: 'latin1'): void {
    for (let i = 0; i < text.length; i++) this[at + i] = text.charCodeAt(i);
  }
}

export const standIn = {
  alloc(size: number): Bytes {
    return new Bytes(size);
  },

  /* Copy an array or a string, but share an ArrayBuffer, like Node. */
  from(data: ArrayBuffer | ArrayLike<number> | string): Bytes {
    if (typeof data != 'string') return new Bytes(data as ArrayBuffer);
    const bytes = new Bytes(data.length);
    bytes.write(data, 0);
    return bytes;
  },

  concat(parts: Uint8Array[]): Bytes {
    const whole = new Bytes(parts.reduce((total: number, { length }: Uint8Array): number => total + length, 0));
    let at = 0;

    for (const part of parts) {
      whole.set(part, at);
      at += part.length;
    }

    return whole;
  },
};

(globalThis as { Buffer?: unknown }).Buffer ??= standIn;
