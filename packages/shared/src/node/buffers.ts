export class BytePrefix {
  private buffer = Buffer.alloc(0);
  private length = 0;
  truncated = false;
  constructor(private readonly maximum: number) {}
  append(bytes: Buffer) {
    const length = Math.min(bytes.length, this.maximum - this.length);
    const needed = this.length + length;

    if (needed > this.buffer.length) {
      // Most streams write little or nothing: size the first chunk exactly, then jump to the cap
      // so later appends never reallocate.
      const buffer = Buffer.alloc(this.buffer.length ? this.maximum : needed);

      this.buffer.copy(buffer, 0, 0, this.length);
      this.buffer = buffer;
    }

    bytes.copy(this.buffer, this.length, 0, length);
    this.length += length;
    if (length < bytes.length) {
      this.truncated = true;
    }
  }

  get bytes() {
    return this.buffer.subarray(0, this.length);
  }

  text() {
    return new TextDecoder().decode(this.bytes, { stream: this.truncated });
  }
}
