// Pure-JavaScript Base64 for the Telegram Serverless runtime.
// The runtime does not provide atob/btoa/Buffer, so the worker must not depend
// on globals or Node built-ins for photo transport.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const ENCODE = new Uint8Array(64);
const DECODE = new Int16Array(128).fill(-1);

for (let i = 0; i < ALPHABET.length; i += 1) {
  const code = ALPHABET.charCodeAt(i);
  ENCODE[i] = code;
  DECODE[code] = i;
}

function invalidBase64(message) {
  const error = new Error(message);
  error.name = "Base64DecodeError";
  return error;
}

export function decodeBase64Bytes(input) {
  const text = String(input ?? "");
  if (!text.length) throw invalidBase64("empty base64 string");
  if (text.length % 4 !== 0) {
    throw invalidBase64(`invalid base64 length: ${text.length} is not a multiple of 4`);
  }
  let padding = 0;
  if (text.endsWith("==")) padding = 2;
  else if (text.endsWith("=")) padding = 1;
  const dataEnd = text.length - padding;
  if (text.indexOf("=") !== -1 && text.indexOf("=") < dataEnd) {
    throw invalidBase64("padding '=' is only allowed at the end");
  }
  for (let i = 0; i < dataEnd; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 128 || DECODE[code] < 0) {
      throw invalidBase64(`invalid base64 character at position ${i}`);
    }
  }
  const outputLength = (text.length / 4) * 3 - padding;
  const bytes = new Uint8Array(outputLength);
  let out = 0;
  for (let i = 0; i < text.length; i += 4) {
    const last = i + 4 === text.length;
    const a = DECODE[text.charCodeAt(i)];
    const b = DECODE[text.charCodeAt(i + 1)];
    const cChar = text.charCodeAt(i + 2);
    const dChar = text.charCodeAt(i + 3);
    const c = last && padding === 2 ? 0 : DECODE[cChar];
    const d = last ? (padding === 2 ? 0 : padding === 1 ? 0 : DECODE[dChar]) : DECODE[dChar];
    if (last && padding === 2 && (b & 0x0f) !== 0) {
      throw invalidBase64("non-zero padding bits in base64");
    }
    if (last && padding === 1 && (c & 0x03) !== 0) {
      throw invalidBase64("non-zero padding bits in base64");
    }
    const value = (a << 18) | (b << 12) | (c << 6) | d;
    bytes[out + 0] = (value >> 16) & 0xff;
    if (last && padding === 2) {
      out += 1;
    } else if (last && padding === 1) {
      bytes[out + 1] = (value >> 8) & 0xff;
      out += 2;
    } else {
      bytes[out + 1] = (value >> 8) & 0xff;
      bytes[out + 2] = value & 0xff;
      out += 3;
    }
  }
  return bytes;
}

export function encodeBase64Bytes(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input || []);
  if (!bytes.length) return "";
  const parts = [];
  const chunk = 16383; // multiple of 3, so independent chunks stay aligned
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const end = Math.min(offset + chunk, bytes.length);
    const chars = [];
    for (let i = offset; i < end; i += 3) {
      const b0 = bytes[i];
      const has1 = i + 1 < end;
      const has2 = i + 2 < end;
      const b1 = has1 ? bytes[i + 1] : 0;
      const b2 = has2 ? bytes[i + 2] : 0;
      chars.push(
        String.fromCharCode(ENCODE[b0 >> 2]),
        String.fromCharCode(ENCODE[((b0 & 0x03) << 4) | (b1 >> 4)]),
        has1 ? String.fromCharCode(ENCODE[((b1 & 0x0f) << 2) | (b2 >> 6)]) : "=",
        has2 ? String.fromCharCode(ENCODE[b2 & 0x3f]) : "="
      );
    }
    parts.push(chars.join(""));
  }
  return parts.join("");
}

export function detectBase64DecoderRuntime() {
  return {
    decoder: "pure-js",
    runtimeAtob: typeof globalThis.atob,
  };
}
