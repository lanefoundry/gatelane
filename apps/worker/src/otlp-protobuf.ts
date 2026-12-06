/**
 * Minimal OTLP trace protobuf decoder (no dependencies).
 *
 * Decodes `ExportTraceServiceRequest` (opentelemetry/proto/collector/trace/v1)
 * into the OTLP/JSON shape that `mapOtlpTraces` consumes: ids as lowercase
 * hex, nanosecond timestamps as decimal strings, attribute values as AnyValue
 * objects. Unknown fields are skipped, as protobuf requires, so newer
 * exporters keep working.
 *
 * Field numbers follow opentelemetry-proto v1 (trace.proto, common.proto,
 * resource.proto).
 */
import type { OtlpTraceRequest } from "./otlp.js";

export class ProtobufDecodeError extends Error {}

const WIRE_VARINT = 0;
const WIRE_I64 = 1;
const WIRE_LEN = 2;
const WIRE_I32 = 5;

class Reader {
  pos = 0;
  constructor(private readonly buf: Uint8Array, private readonly end = buf.length) {}

  get done(): boolean {
    return this.pos >= this.end;
  }

  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (this.pos >= this.end) throw new ProtobufDecodeError("truncated varint");
      const b = this.buf[this.pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) throw new ProtobufDecodeError("varint too long");
    }
  }

  tag(): { field: number; wire: number } {
    const t = Number(this.varint());
    return { field: t >>> 3, wire: t & 7 };
  }

  bytes(): Uint8Array {
    const len = Number(this.varint());
    if (len < 0 || this.pos + len > this.end) throw new ProtobufDecodeError("length out of range");
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  sub(): Reader {
    const b = this.bytes();
    return new Reader(b);
  }

  fixed64(): bigint {
    if (this.pos + 8 > this.end) throw new ProtobufDecodeError("truncated fixed64");
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getBigUint64(0, true);
    this.pos += 8;
    return v;
  }

  double(): number {
    if (this.pos + 8 > this.end) throw new ProtobufDecodeError("truncated double");
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getFloat64(0, true);
    this.pos += 8;
    return v;
  }

  skip(wire: number): void {
    switch (wire) {
      case WIRE_VARINT: this.varint(); return;
      case WIRE_I64: this.pos += 8; break;
      case WIRE_LEN: this.bytes(); return;
      case WIRE_I32: this.pos += 4; break;
      default: throw new ProtobufDecodeError(`unsupported wire type ${wire}`);
    }
    if (this.pos > this.end) throw new ProtobufDecodeError("truncated field");
  }
}

const utf8 = new TextDecoder("utf-8");
const str = (r: Reader) => utf8.decode(r.bytes());
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
/** int64 two's complement → signed. */
const signed = (v: bigint) => BigInt.asIntN(64, v);

type AnyValue = Record<string, unknown>;
type KeyValue = { key: string; value?: AnyValue };

function readAnyValue(r: Reader): AnyValue {
  const out: AnyValue = {};
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE_LEN) out.stringValue = str(r);
    else if (field === 2 && wire === WIRE_VARINT) out.boolValue = r.varint() !== 0n;
    else if (field === 3 && wire === WIRE_VARINT) out.intValue = signed(r.varint()).toString();
    else if (field === 4 && wire === WIRE_I64) out.doubleValue = r.double();
    else if (field === 5 && wire === WIRE_LEN) {
      const values: AnyValue[] = [];
      const ar = r.sub();
      while (!ar.done) {
        const t = ar.tag();
        if (t.field === 1 && t.wire === WIRE_LEN) values.push(readAnyValue(ar.sub()));
        else ar.skip(t.wire);
      }
      out.arrayValue = { values };
    } else if (field === 6 && wire === WIRE_LEN) {
      const values: KeyValue[] = [];
      const kr = r.sub();
      while (!kr.done) {
        const t = kr.tag();
        if (t.field === 1 && t.wire === WIRE_LEN) values.push(readKeyValue(kr.sub()));
        else kr.skip(t.wire);
      }
      out.kvlistValue = { values };
    } else if (field === 7 && wire === WIRE_LEN) {
      // OTLP/JSON encodes bytes as base64.
      out.bytesValue = btoa(String.fromCharCode(...r.bytes()));
    } else r.skip(wire);
  }
  return out;
}

function readKeyValue(r: Reader): KeyValue {
  const kv: KeyValue = { key: "" };
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE_LEN) kv.key = str(r);
    else if (field === 2 && wire === WIRE_LEN) kv.value = readAnyValue(r.sub());
    else r.skip(wire);
  }
  return kv;
}

function readAttributesInto(r: Reader, attrs: KeyValue[]): void {
  attrs.push(readKeyValue(r.sub()));
}

function readResource(r: Reader) {
  const attributes: KeyValue[] = [];
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE_LEN) readAttributesInto(r, attributes);
    else r.skip(wire);
  }
  return { attributes };
}

function readScope(r: Reader) {
  const scope: { name?: string; version?: string; attributes: KeyValue[] } = { attributes: [] };
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE_LEN) scope.name = str(r);
    else if (field === 2 && wire === WIRE_LEN) scope.version = str(r);
    else if (field === 3 && wire === WIRE_LEN) readAttributesInto(r, scope.attributes);
    else r.skip(wire);
  }
  return scope;
}

function readEvent(r: Reader) {
  const ev: { timeUnixNano?: string; name?: string; attributes: KeyValue[] } = { attributes: [] };
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE_I64) ev.timeUnixNano = r.fixed64().toString();
    else if (field === 2 && wire === WIRE_LEN) ev.name = str(r);
    else if (field === 3 && wire === WIRE_LEN) readAttributesInto(r, ev.attributes);
    else r.skip(wire);
  }
  return ev;
}

function readStatus(r: Reader) {
  const st: { code?: number; message?: string } = {};
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 2 && wire === WIRE_LEN) st.message = str(r);
    else if (field === 3 && wire === WIRE_VARINT) st.code = Number(r.varint());
    else r.skip(wire);
  }
  return st;
}

function readSpan(r: Reader) {
  const span: Record<string, unknown> & { attributes: KeyValue[]; events: ReturnType<typeof readEvent>[] } = {
    traceId: "",
    spanId: "",
    attributes: [],
    events: [],
  };
  while (!r.done) {
    const { field, wire } = r.tag();
    switch (field) {
      case 1: if (wire === WIRE_LEN) { span.traceId = hex(r.bytes()); continue; } break;
      case 2: if (wire === WIRE_LEN) { span.spanId = hex(r.bytes()); continue; } break;
      case 4: if (wire === WIRE_LEN) { const p = r.bytes(); if (p.length) span.parentSpanId = hex(p); continue; } break;
      case 5: if (wire === WIRE_LEN) { span.name = str(r); continue; } break;
      case 6: if (wire === WIRE_VARINT) { span.kind = Number(r.varint()); continue; } break;
      case 7: if (wire === WIRE_I64) { span.startTimeUnixNano = r.fixed64().toString(); continue; } break;
      case 8: if (wire === WIRE_I64) { span.endTimeUnixNano = r.fixed64().toString(); continue; } break;
      case 9: if (wire === WIRE_LEN) { readAttributesInto(r, span.attributes); continue; } break;
      case 11: if (wire === WIRE_LEN) { span.events.push(readEvent(r.sub())); continue; } break;
      case 15: if (wire === WIRE_LEN) { span.status = readStatus(r.sub()); continue; } break;
    }
    r.skip(wire);
  }
  return span;
}

function readScopeSpans(r: Reader) {
  const ss: { scope?: ReturnType<typeof readScope>; spans: ReturnType<typeof readSpan>[] } = { spans: [] };
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE_LEN) ss.scope = readScope(r.sub());
    else if (field === 2 && wire === WIRE_LEN) ss.spans.push(readSpan(r.sub()));
    else r.skip(wire);
  }
  return ss;
}

function readResourceSpans(r: Reader) {
  const rs: { resource?: ReturnType<typeof readResource>; scopeSpans: ReturnType<typeof readScopeSpans>[] } = { scopeSpans: [] };
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE_LEN) rs.resource = readResource(r.sub());
    else if (field === 2 && wire === WIRE_LEN) rs.scopeSpans.push(readScopeSpans(r.sub()));
    else r.skip(wire);
  }
  return rs;
}

/** Decode an OTLP `ExportTraceServiceRequest` protobuf body. Throws ProtobufDecodeError on malformed input. */
export function decodeOtlpTraceRequest(buf: Uint8Array): OtlpTraceRequest {
  const r = new Reader(buf);
  const resourceSpans: ReturnType<typeof readResourceSpans>[] = [];
  while (!r.done) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === WIRE_LEN) resourceSpans.push(readResourceSpans(r.sub()));
    else r.skip(wire);
  }
  return { resourceSpans } as unknown as OtlpTraceRequest;
}
