export type CborValue =
  | number
  | string
  | boolean
  | null
  | Buffer
  | CborValue[]
  | Map<CborValue, CborValue>;

function decodeItem(
  bytes: Buffer,
  start: number
): { value: CborValue; next: number } {
  let offset = start;
  if (offset >= bytes.length) throw new Error('unexpected_cbor_eof');
  const initial = bytes[offset];
  offset += 1;
  const major = initial >> 5;
  const additional = initial & 0x1f;

  const readLength = (): number => {
    if (additional < 24) return additional;
    if (additional === 24) {
      if (offset + 1 > bytes.length) throw new Error('unexpected_cbor_eof');
      const value = bytes[offset];
      offset += 1;
      return value;
    }
    if (additional === 25) {
      if (offset + 2 > bytes.length) throw new Error('unexpected_cbor_eof');
      const value = bytes.readUInt16BE(offset);
      offset += 2;
      return value;
    }
    if (additional === 26) {
      if (offset + 4 > bytes.length) throw new Error('unexpected_cbor_eof');
      const value = bytes.readUInt32BE(offset);
      offset += 4;
      return value;
    }
    if (additional === 27) {
      if (offset + 8 > bytes.length) throw new Error('unexpected_cbor_eof');
      const hex = bytes.subarray(offset, offset + 8).toString('hex');
      offset += 8;
      const bigint = BigInt(`0x${hex}`);
      if (bigint > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('cbor_integer_too_large');
      }
      return Number(bigint);
    }
    throw new Error('unsupported_cbor_length');
  };

  if (major === 0) {
    return { value: readLength(), next: offset };
  }
  if (major === 1) {
    return { value: -1 - readLength(), next: offset };
  }
  if (major === 2) {
    const length = readLength();
    if (offset + length > bytes.length) throw new Error('unexpected_cbor_eof');
    const value = Buffer.from(bytes.subarray(offset, offset + length));
    offset += length;
    return { value, next: offset };
  }
  if (major === 3) {
    const length = readLength();
    if (offset + length > bytes.length) throw new Error('unexpected_cbor_eof');
    const value = bytes.subarray(offset, offset + length).toString('utf8');
    offset += length;
    return { value, next: offset };
  }
  if (major === 4) {
    const length = readLength();
    const items: CborValue[] = [];
    for (let index = 0; index < length; index += 1) {
      const decoded = decodeItem(bytes, offset);
      items.push(decoded.value);
      offset = decoded.next;
    }
    return { value: items, next: offset };
  }
  if (major === 5) {
    const length = readLength();
    const map = new Map<CborValue, CborValue>();
    for (let index = 0; index < length; index += 1) {
      const key = decodeItem(bytes, offset);
      offset = key.next;
      const value = decodeItem(bytes, offset);
      offset = value.next;
      map.set(key.value, value.value);
    }
    return { value: map, next: offset };
  }
  if (major === 6) {
    readLength();
    return decodeItem(bytes, offset);
  }
  if (major === 7) {
    if (additional === 20) return { value: false, next: offset };
    if (additional === 21) return { value: true, next: offset };
    if (additional === 22) return { value: null, next: offset };
    if (additional === 23) return { value: null, next: offset };
    if (additional === 24) {
      if (offset + 1 > bytes.length) throw new Error('unexpected_cbor_eof');
      return { value: null, next: offset + 1 };
    }
    if (additional === 26) {
      if (offset + 4 > bytes.length) throw new Error('unexpected_cbor_eof');
      return { value: bytes.readFloatBE(offset), next: offset + 4 };
    }
    if (additional === 27) {
      if (offset + 8 > bytes.length) throw new Error('unexpected_cbor_eof');
      return { value: bytes.readDoubleBE(offset), next: offset + 8 };
    }
    throw new Error('unsupported_cbor_simple');
  }
  throw new Error('invalid_cbor');
}

export function decodeCbor(input: Buffer | Uint8Array): CborValue {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const decoded = decodeItem(bytes, 0);
  return decoded.value;
}

export function cborMapGet(
  map: Map<CborValue, CborValue>,
  key: CborValue
): CborValue | undefined {
  return map.get(key);
}
