// The Bruno scripting API (Safe Mode) inside the QuickJS runtime of ../engine.rs. Evaluated once
// per run: the expression is a function that receives the native functions (`nx`) and returns the
// functions the Rust side drives the run with. Nothing here touches files, the network or
// processes; those go through `nx` to hooks the caller provides.
//
// Adapted from Bruno (MIT, https://github.com/usebruno/bruno), packages/bruno-js/src: bru.js,
// bruno-request.js, bruno-response.js, header-list.js, readonly-property-list.js, cookie-list.js,
// utils/header-entries.js, utils/url.js, runtime/assert-runtime.js and sandbox/quickjs/**.
(function (nx) {
  "use strict";

  const G = globalThis;
  const hasOwn = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const isObject = (v) => v !== null && typeof v === "object";

  /** The run's state, set by `init`. */
  let S = null;

  // ---------------------------------------------------------------- values

  // What crossing Bruno's VM boundary (`vm.dump` / `marshallToVm`) does to a value: a JSON copy.
  function copy(v) {
    if (v === undefined || v === null) return v;
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "function") return undefined;
    if (typeof v !== "object") return v;
    if (isBuffer(v)) return { type: "Buffer", data: Array.from(v) };
    return JSON.parse(JSON.stringify(v));
  }

  function utf8Length(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        n += 4;
        i++;
      } else n += 3;
    }
    return n;
  }

  function safeParseJSON(str) {
    try {
      return JSON.parse(str);
    } catch (e) {
      return str;
    }
  }

  function errorInfo(e) {
    if (e && typeof e === "object") {
      let message = e.message === undefined ? undefined : String(e.message);
      if (message === undefined) {
        try {
          message = JSON.stringify(e);
        } catch (x) {
          message = String(e);
        }
      }
      return {
        name: e.name === undefined ? undefined : String(e.name),
        message,
        stack: typeof e.stack === "string" ? e.stack : undefined,
      };
    }
    return { message: String(e) };
  }

  // ---------------------------------------------------------------- console

  function inspect(v, depth, seen) {
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    const t = typeof v;
    if (t === "string") return depth === 0 ? v : JSON.stringify(v);
    if (t === "number" || t === "boolean") return String(v);
    if (t === "bigint") return `${v}n`;
    if (t === "symbol") return v.toString();
    if (t === "function") return `[Function: ${v.name || "(anonymous)"}]`;
    if (v instanceof Error) return v.stack ? `${v.name}: ${v.message}\n${v.stack}`.trimEnd() : `${v.name}: ${v.message}`;
    if (v instanceof Date) return isNaN(v) ? "Invalid Date" : v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (seen.includes(v)) return "[Circular]";
    if (depth > 6) return Array.isArray(v) ? "[Array]" : "[Object]";
    seen = seen.concat([v]);
    if (isBuffer(v)) return `<Buffer ${Array.from(v.subarray(0, 50), (b) => b.toString(16).padStart(2, "0")).join(" ")}${v.length > 50 ? " ..." : ""}>`;
    if (v instanceof Map) return `Map(${v.size}) {${[...v].map(([k, x]) => ` ${inspect(k, depth + 1, seen)} => ${inspect(x, depth + 1, seen)}`).join(",")} }`;
    if (v instanceof Set) return `Set(${v.size}) {${[...v].map((x) => ` ${inspect(x, depth + 1, seen)}`).join(",")} }`;
    if (Array.isArray(v)) return `[${v.map((x) => inspect(x, depth + 1, seen)).join(", ")}]`;
    if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${v.length}) [${Array.from(v).join(", ")}]`;
    const keys = Object.keys(v);
    if (!keys.length) return "{}";
    return `{ ${keys.map((k) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${inspect(v[k], depth + 1, seen)}`).join(", ")} }`;
  }

  // Node's util.format, for the console text.
  function format(args) {
    let out = "";
    let i = 0;
    if (typeof args[0] === "string" && args.length > 1 && /%[sdifjoOc%]/.test(args[0])) {
      i = 1;
      out = args[0].replace(/%([sdifjoOc%])/g, (m, f) => {
        if (f === "%") return "%";
        if (i >= args.length) return m;
        const a = args[i++];
        switch (f) {
          case "s":
            return typeof a === "string" ? a : inspect(a, 1, []);
          case "d":
          case "i":
            return typeof a === "object" ? "NaN" : String(f === "i" ? parseInt(a, 10) : Number(a));
          case "f":
            return String(parseFloat(a));
          case "j":
            try {
              return JSON.stringify(a);
            } catch (e) {
              return "[Circular]";
            }
          case "c":
            return "";
          default:
            return inspect(a, 1, []);
        }
      });
    }
    for (; i < args.length; i++) out += (out ? " " : "") + inspect(args[i], 0, []);
    return out;
  }

  function jsonArgs(args) {
    try {
      return JSON.stringify(
        args.map((a) => {
          if (a === undefined) return null;
          if (a instanceof Error) return { name: a.name, message: a.message, stack: a.stack };
          if (a instanceof Map) return { __brunoType: "Map", __brunoValue: copy([...a]) };
          if (a instanceof Set) return { __brunoType: "Set", __brunoValue: copy([...a]) };
          if (typeof a === "function") return `function ${a.name || "anonymous"}() {\n    [native code]\n}`;
          return copy(a);
        }),
      );
    } catch (e) {
      return undefined;
    }
  }

  const consoleObject = {};
  for (const level of ["log", "debug", "info", "warn", "error"]) {
    consoleObject[level] = (...args) => nx.log(level, format(args), jsonArgs(args));
  }

  // ---------------------------------------------------------------- timers

  let timerSeq = 0;
  const timers = new Map();

  // Bruno's Safe Mode `setTimeout` returns a promise that settles once the callback ran; it is
  // also the handle `clearTimeout` takes.
  function setTimeoutImpl(fn, ms, ...args) {
    const id = ++timerSeq;
    let settle;
    const p = new Promise((resolve, reject) => (settle = { resolve, reject }));
    p.catch(() => {});
    timers.set(id, () => {
      try {
        if (typeof fn === "function") fn(...args);
        settle.resolve();
      } catch (e) {
        consoleObject.error("setTimeout 回调出错：", e);
        settle.reject(e);
      }
    });
    const delay = Number(ms);
    nx.timer(id, Number.isFinite(delay) && delay > 0 ? delay : 0);
    Object.defineProperty(p, "__nxTimer", { value: id });
    return p;
  }

  function clearTimeoutImpl(handle) {
    const id = handle && typeof handle === "object" ? handle.__nxTimer : handle;
    if (timers.delete(id)) nx.clearTimer(id);
  }

  function fire(id) {
    const f = timers.get(id);
    if (f) {
      timers.delete(id);
      f();
    }
  }

  const sleep = (ms) =>
    new Promise((resolve) => {
      const id = ++timerSeq;
      timers.set(id, () => resolve("slept"));
      const delay = Number(ms);
      nx.timer(id, Number.isFinite(delay) && delay > 0 ? delay : 0);
    });

  // ---------------------------------------------------------------- host calls

  let callSeq = 0;
  const calls = new Map();

  function hostCall(op, payload) {
    return new Promise((resolve, reject) => {
      const id = ++callSeq;
      calls.set(id, { resolve, reject });
      nx.call(id, op, JSON.stringify(payload === undefined ? null : payload));
    });
  }

  function settle(id, ok, json) {
    const c = calls.get(id);
    if (!c) return;
    calls.delete(id);
    const v = json === undefined || json === null ? undefined : JSON.parse(json);
    if (ok) c.resolve(v);
    else c.reject(v);
  }

  // ---------------------------------------------------------------- libraries

  const libs = {};
  function lib(name) {
    if (!hasOwn(libs, name)) libs[name] = nx.lib(name);
    return libs[name];
  }
  const isBuffer = (v) => !!(libs.buffer && libs.buffer.Buffer.isBuffer(v));

  let chaiReady = false;
  function chai() {
    const c = lib("chai");
    if (!chaiReady) {
      chaiReady = true;
      addBrunoAssertions(c.chai);
    }
    return c;
  }

  // The assertions Bruno adds to chai (sandbox/quickjs/shims/test.js, runtime/assert-runtime.js).
  function addBrunoAssertions(chai) {
    const proto = chai.Assertion.prototype;
    Object.defineProperty(proto, "json", {
      get: function () {
        const obj = this._obj;
        const isJson = typeof obj === "object" && obj !== null && (Array.isArray(obj) || Object.prototype.toString.call(obj) === "[object Object]");
        this.assert(isJson, "expected #{this} to be JSON", "expected #{this} not to be JSON");
        return this;
      },
      configurable: true,
    });
    const SUPPORTED_SCHEMA_VERSIONS = ["http://json-schema.org/draft-07/schema#", "http://json-schema.org/draft-07/schema"];
    let defaultAjv = null;
    proto.jsonSchema = function (schema, ajvOptions) {
      if (schema && schema.$schema && !SUPPORTED_SCHEMA_VERSIONS.includes(schema.$schema)) {
        this.assert(
          false,
          'Unsupported JSON Schema version: "' +
            schema.$schema +
            '". Bruno currently only supports Draft-07 (http://json-schema.org/draft-07/schema#). Please update your schema to be Draft-07 compatible and remove the $schema property.',
          'Unsupported JSON Schema version: "' + schema.$schema + '".',
        );
      }
      const { Ajv, addFormats } = lib("ajv");
      let ajv;
      if (ajvOptions) {
        ajv = new Ajv(Object.assign({ allErrors: true }, ajvOptions));
        addFormats(ajv);
      } else {
        if (!defaultAjv) {
          defaultAjv = new Ajv({ allErrors: true });
          addFormats(defaultAjv);
        }
        ajv = defaultAjv;
      }
      let validate;
      try {
        validate = ajv.compile(schema);
      } catch (e) {
        this.assert(false, "JSON schema compile error: " + e.message, "JSON schema compile error: " + e.message);
      }
      const data = this._obj;
      const isValid = validate(data);
      let dataStr;
      try {
        dataStr = JSON.stringify(data);
      } catch (e) {
        dataStr = "[unserializable value]";
      }
      this.assert(
        isValid,
        "expected " + dataStr + " to match JSON schema, validation errors: " + (validate.errors ? JSON.stringify(validate.errors) : "none"),
        "expected " + dataStr + " to not match JSON schema",
      );
      return this;
    };
    function parsePath(path) {
      const keys = [];
      let i = 0;
      while (i < path.length) {
        if (path[i] === ".") {
          i++;
        } else if (path[i] === "[") {
          i++;
          let key = "";
          if (i < path.length && (path[i] === "'" || path[i] === '"')) {
            const quote = path[i++];
            while (i < path.length && path[i] !== quote) {
              if (path[i] === "\\" && i + 1 < path.length && path[i + 1] === quote) {
                key += quote;
                i += 2;
              } else key += path[i++];
            }
            i += 2;
          } else {
            while (i < path.length && path[i] !== "]") key += path[i++];
            i++;
          }
          keys.push(key);
        } else {
          let key = "";
          while (i < path.length && path[i] !== "." && path[i] !== "[") key += path[i++];
          keys.push(key);
        }
      }
      return keys;
    }
    function getNestedValue(obj, path) {
      let current = obj;
      for (const key of parsePath(path)) {
        if (current === null || current === undefined || !Object.prototype.hasOwnProperty.call(Object(current), key)) return { found: false };
        current = current[key];
      }
      return { found: true, value: current };
    }
    function deepEqual(a, b) {
      if (a === b) return true;
      if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
      if (Array.isArray(a) !== Array.isArray(b)) return false;
      const keysA = Object.keys(a);
      const keysB = Object.keys(b);
      if (keysA.length !== keysB.length) return false;
      return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
    }
    proto.jsonBody = function (...args) {
      const obj = this._obj;
      if (args.length === 0) {
        this.assert(typeof obj === "object" && obj !== null, "expected value to be a JSON body (object or array)", "expected value not to be a JSON body");
      } else if (args.length === 1 && typeof args[0] === "object" && args[0] !== null) {
        this.assert(deepEqual(obj, args[0]), "expected body to deeply equal given object", "expected body to not deeply equal given object");
      } else if (args.length === 1) {
        const result = getNestedValue(obj, String(args[0]));
        this.assert(result.found, "expected body to have nested property '" + args[0] + "'", "expected body to not have nested property '" + args[0] + "'");
      } else {
        const result = getNestedValue(obj, String(args[0]));
        this.assert(
          result.found && deepEqual(result.value, args[1]),
          "expected body to have nested property '" + args[0] + "' equal to given value",
          "expected body to not have nested property '" + args[0] + "' equal to given value",
        );
      }
      return this;
    };
  }

  // atob / btoa of the npm packages Bruno bundles: 'binary' (latin1) strings, no exceptions.
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function btoa(input) {
    const s = String(input);
    let out = "";
    for (let i = 0; i < s.length; i += 3) {
      const a = s.charCodeAt(i) & 0xff;
      const b = i + 1 < s.length ? s.charCodeAt(i + 1) & 0xff : -1;
      const c = i + 2 < s.length ? s.charCodeAt(i + 2) & 0xff : -1;
      out += B64[a >> 2] + B64[((a & 3) << 4) | (b < 0 ? 0 : b >> 4)];
      out += b < 0 ? "=" : B64[((b & 15) << 2) | (c < 0 ? 0 : c >> 6)];
      out += c < 0 ? "=" : B64[c & 63];
    }
    return out;
  }
  function atob(input) {
    const s = String(input).replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
    let out = "";
    let bits = 0;
    let acc = 0;
    for (let i = 0; i < s.length; i++) {
      acc = (acc << 6) | B64.indexOf(s[i]);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out += String.fromCharCode((acc >> bits) & 0xff);
      }
    }
    return out;
  }

  // Node's `crypto` as Bruno's Safe Mode has it (randomBytes, getRandomValues), plus randomUUID.
  const cryptoObject = {
    randomBytes(size) {
      if (typeof size !== "number") throw new TypeError('The "size" argument must be of type number');
      size = Math.trunc(size);
      if (size < 0) throw new RangeError('The "size" argument must be >= 0');
      if (size > 65536) throw new RangeError('The "size" argument is too large');
      return lib("buffer").Buffer.from(nx.random(size));
    },
    getRandomValues(typedArray) {
      if (!ArrayBuffer.isView(typedArray)) throw new TypeError("getRandomValues: Invalid typed array object");
      if (typedArray.byteLength > 65536) throw new Error("getRandomValues: ArrayBufferView byte length exceeds 65536");
      new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength).set(nx.random(typedArray.byteLength));
      return typedArray;
    },
    randomUUID() {
      // Not through the uuid library: its v4() calls crypto.randomUUID when there is one.
      const b = nx.random(16);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const h = b.map((x) => x.toString(16).padStart(2, "0")).join("");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    },
  };

  // Path helpers (Bruno exposes only `path.resolve`; the rest are cheap to add). Both separators
  // are accepted; Windows-style paths keep backslashes.
  const pathObject = (() => {
    const isAbs = (p) => /^([A-Za-z]:)?[\\/]/.test(p) || /^\\\\/.test(p);
    const winStyle = (p) => /^[A-Za-z]:/.test(p) || p.includes("\\");
    function normalize(p) {
      p = String(p);
      if (!p) return ".";
      const win = winStyle(p);
      const sep = win ? "\\" : "/";
      const m = /^([A-Za-z]:)?([\\/])?/.exec(p);
      const drive = m[1] || "";
      const rooted = !!m[2];
      const parts = [];
      for (const seg of p.slice(m[0].length).split(/[\\/]+/)) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
          if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
          else if (!rooted) parts.push("..");
        } else parts.push(seg);
      }
      const trailing = /[\\/]$/.test(p) && parts.length ? sep : "";
      const body = parts.join(sep);
      return drive + (rooted ? sep : "") + (body || (rooted || drive ? "" : ".")) + trailing;
    }
    function resolve(...segs) {
      let out = "";
      for (let i = segs.length - 1; i >= 0 && !isAbs(out); i--) {
        const s = String(segs[i]);
        if (!s) continue;
        out = out ? `${s}/${out}` : s;
      }
      if (!isAbs(out)) out = `${S && S.collectionPath ? S.collectionPath : "/"}/${out}`;
      const n = normalize(out);
      return n.length > 1 && /[\\/]$/.test(n) && !/^[A-Za-z]:[\\/]$/.test(n) ? n.slice(0, -1) : n;
    }
    const join = (...segs) => normalize(segs.filter((s) => s !== "").join("/"));
    function dirname(p) {
      p = String(p);
      const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
      if (i < 0) return ".";
      if (i === 0) return p[0];
      if (/^[A-Za-z]:[\\/]$/.test(p.slice(0, i + 1)) && i === 2) return p.slice(0, 3);
      return p.slice(0, i);
    }
    function basename(p, ext) {
      p = String(p).replace(/[\\/]+$/, "");
      let b = p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);
      if (ext && b.endsWith(ext) && b !== ext) b = b.slice(0, -ext.length);
      return b;
    }
    function extname(p) {
      const b = basename(p);
      const i = b.lastIndexOf(".");
      return i <= 0 ? "" : b.slice(i);
    }
    return { resolve, join, normalize, dirname, basename, extname, isAbsolute: isAbs, sep: "/", delimiter: ":" };
  })();

  const nanoidObject = {
    nanoid: (size) => lib("nanoid").nanoid(size),
    customAlphabet: (...a) => lib("nanoid").customAlphabet(...a),
  };

  // ---------------------------------------------------------------- jsonwebtoken

  const jwtObject = (() => {
    const b64url = (s) => btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    const utf8Binary = (s) => unescape(encodeURIComponent(s));
    const binaryUtf8 = (s) => decodeURIComponent(escape(s));
    const fromB64url = (s) => binaryUtf8(atob(String(s)));
    class JsonWebTokenError extends Error {
      constructor(message, error) {
        super(message);
        this.name = "JsonWebTokenError";
        if (error) this.inner = error;
      }
    }
    class TokenExpiredError extends JsonWebTokenError {
      constructor(message, expiredAt) {
        super(message);
        this.name = "TokenExpiredError";
        this.expiredAt = expiredAt;
      }
    }
    class NotBeforeError extends JsonWebTokenError {
      constructor(message, date) {
        super(message);
        this.name = "NotBeforeError";
        this.date = date;
      }
    }
    // The `ms` package: "2 days", "10h", "7d", "120" (milliseconds).
    function ms(str) {
      const m = /^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$/i.exec(String(str));
      if (!m) return undefined;
      const n = parseFloat(m[1]);
      const unit = (m[2] || "ms").toLowerCase();
      const s = 1000, min = 60 * s, h = 60 * min, d = 24 * h;
      if (/^y/.test(unit)) return n * d * 365.25;
      if (/^w/.test(unit)) return n * d * 7;
      if (/^d/.test(unit)) return n * d;
      if (/^h/.test(unit)) return n * h;
      if (/^mi?n|^m$/.test(unit)) return n * min;
      if (/^s/.test(unit)) return n * s;
      return n;
    }
    function timespan(time, iat) {
      if (typeof time === "string") {
        const milliseconds = ms(time);
        if (milliseconds === undefined) return undefined;
        return Math.floor(iat + milliseconds / 1000);
      }
      if (typeof time === "number") return iat + time;
      return undefined;
    }
    const keyText = (key) => {
      if (key && typeof key === "object" && !isBuffer(key) && key.key !== undefined) key = key.key;
      if (isBuffer(key)) return { text: key.toString("base64"), base64: true };
      return { text: String(key), base64: false };
    };
    function decode(token, options) {
      options = options || {};
      const parts = String(token).split(".");
      if (parts.length !== 3) return null;
      let header, payload;
      try {
        header = JSON.parse(fromB64url(parts[0]));
      } catch (e) {
        return null;
      }
      const raw = fromB64url(parts[1]);
      try {
        payload = JSON.parse(raw);
        if (!isObject(payload) && !options.json) payload = raw;
      } catch (e) {
        if (options.json) return null;
        payload = raw;
      }
      if (options.complete === true) return { header, payload, signature: parts[2] };
      return payload;
    }
    function signNow(payload, key, options) {
      options = Object.assign({}, options || {});
      const header = Object.assign({ alg: options.algorithm || "HS256", typ: isObject(payload) ? "JWT" : undefined }, options.header || {});
      if (options.keyid) header.kid = options.keyid;
      if (header.alg === "none") throw new Error('"none" algorithm is not supported');
      let body;
      if (isBuffer(payload)) body = payload.toString("binary");
      else if (isObject(payload)) {
        payload = Object.assign({}, payload);
        const timestamp = payload.iat || Math.floor(Date.now() / 1000);
        if (options.noTimestamp) delete payload.iat;
        else payload.iat = timestamp;
        if (options.notBefore !== undefined) {
          if (payload.nbf !== undefined) throw new Error('Bad "options.notBefore" option the payload already has an "nbf" property.');
          payload.nbf = timespan(options.notBefore, timestamp);
          if (payload.nbf === undefined) throw new Error('"notBefore" should be a number of seconds or string representing a timespan eg: "1d", "20h", 60');
        }
        if (options.expiresIn !== undefined) {
          if (payload.exp !== undefined) throw new Error('Bad "options.expiresIn" option the payload already has an "exp" property.');
          payload.exp = timespan(options.expiresIn, timestamp);
          if (payload.exp === undefined) throw new Error('"expiresIn" should be a number of seconds or string representing a timespan eg: "1d", "20h", 60');
        }
        for (const [opt, claim] of [["audience", "aud"], ["issuer", "iss"], ["subject", "sub"], ["jwtid", "jti"]]) {
          if (options[opt] !== undefined) {
            if (payload[claim] !== undefined) throw new Error(`Bad "options.${opt}" option. The payload already has an "${claim}" property.`);
            payload[claim] = options[opt];
          }
        }
        body = utf8Binary(JSON.stringify(payload));
      } else body = utf8Binary(String(payload));
      const input = `${b64url(utf8Binary(JSON.stringify(header)))}.${b64url(body)}`;
      const k = keyText(key);
      return `${input}.${nx.jwtSign(header.alg, k.text, k.base64, input)}`;
    }
    function sign(payload, key, options, callback) {
      if (typeof options === "function") {
        callback = options;
        options = {};
      }
      if (typeof callback === "function") {
        let token, error;
        try {
          token = signNow(payload, key, options);
        } catch (e) {
          error = e;
        }
        Promise.resolve().then(() => (error ? callback(error) : callback(null, token)));
        return undefined;
      }
      return signNow(payload, key, options);
    }
    function verifyNow(token, key, options) {
      options = options || {};
      if (typeof token !== "string" || !token) throw new JsonWebTokenError("jwt must be provided");
      const parts = token.split(".");
      if (parts.length !== 3) throw new JsonWebTokenError("jwt malformed");
      const decoded = decode(token, { complete: true });
      if (!decoded) throw new JsonWebTokenError("invalid token");
      const header = decoded.header;
      if (!parts[2]) throw new JsonWebTokenError("jwt signature is required");
      if (!key) throw new JsonWebTokenError("secret or public key must be provided");
      const k = keyText(key);
      const isPublic = /-----BEGIN (RSA )?PUBLIC KEY-----|-----BEGIN CERTIFICATE-----/.test(k.text);
      const algorithms = options.algorithms || (isPublic ? ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384"] : ["HS256", "HS384", "HS512"]);
      if (!algorithms.includes(header.alg)) throw new JsonWebTokenError("invalid algorithm");
      if (!nx.jwtVerify(header.alg, k.text, k.base64, `${parts[0]}.${parts[1]}`, parts[2])) throw new JsonWebTokenError("invalid signature");
      const payload = decoded.payload;
      const clockTimestamp = options.clockTimestamp || Math.floor(Date.now() / 1000);
      const tolerance = options.clockTolerance || 0;
      if (isObject(payload)) {
        if (payload.nbf !== undefined && !options.ignoreNotBefore) {
          if (typeof payload.nbf !== "number") throw new JsonWebTokenError("invalid nbf value");
          if (payload.nbf > clockTimestamp + tolerance) throw new NotBeforeError("jwt not active", new Date(payload.nbf * 1000));
        }
        if (payload.exp !== undefined && !options.ignoreExpiration) {
          if (typeof payload.exp !== "number") throw new JsonWebTokenError("invalid exp value");
          if (clockTimestamp >= payload.exp + tolerance) throw new TokenExpiredError("jwt expired", new Date(payload.exp * 1000));
        }
        if (options.audience) {
          const wanted = Array.isArray(options.audience) ? options.audience : [options.audience];
          const got = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
          const ok = got.some((a) => wanted.some((w) => (w instanceof RegExp ? w.test(a) : w === a)));
          if (!ok) throw new JsonWebTokenError("jwt audience invalid. expected: " + wanted.join(" or "));
        }
        if (options.issuer) {
          const wanted = Array.isArray(options.issuer) ? options.issuer : [options.issuer];
          if (!wanted.includes(payload.iss)) throw new JsonWebTokenError("jwt issuer invalid. expected: " + wanted.join(","));
        }
        if (options.subject && payload.sub !== options.subject) throw new JsonWebTokenError("jwt subject invalid. expected: " + options.subject);
        if (options.jwtid && payload.jti !== options.jwtid) throw new JsonWebTokenError("jwt jwtid invalid. expected: " + options.jwtid);
        if (options.maxAge) {
          if (typeof payload.iat !== "number") throw new JsonWebTokenError("iat required when maxAge is specified");
          const max = timespan(options.maxAge, payload.iat);
          if (clockTimestamp >= max + tolerance) throw new TokenExpiredError("maxAge exceeded", new Date(max * 1000));
        }
      }
      return options.complete === true ? decoded : payload;
    }
    function verify(token, key, options, callback) {
      if (typeof options === "function") {
        callback = options;
        options = {};
      }
      if (typeof callback === "function") {
        let result, error;
        try {
          result = verifyNow(token, key, options);
        } catch (e) {
          error = e;
        }
        Promise.resolve().then(() => (error ? callback(error) : callback(null, result)));
        return undefined;
      }
      return verifyNow(token, key, options);
    }
    return { sign, verify, decode, JsonWebTokenError, TokenExpiredError, NotBeforeError };
  })();

  // ---------------------------------------------------------------- variables

  let varsVersion = 0;
  let combinedVersion = -1;
  let combinedText = "";
  function combinedJson() {
    if (combinedVersion !== varsVersion) {
      const V = S.vars;
      const all = Object.assign({}, V.global, V.collection, V.environment, V.folder, V.request, V.oauth2, V.runtime);
      all.process = { env: Object.assign({}, V.processEnv) };
      combinedText = JSON.stringify(all);
      combinedVersion = varsVersion;
    }
    return combinedText;
  }

  // `bru.interpolate`: a string, or every string of an object (through JSON).
  function interpolate(strOrObj) {
    if (!strOrObj) return strOrObj;
    if (typeof strOrObj === "object") return JSON.parse(nx.interpolate(JSON.stringify(strOrObj), combinedJson()));
    if (typeof strOrObj !== "string") return strOrObj;
    return nx.interpolate(strOrObj, combinedJson());
  }

  function readVariable(scope, key) {
    if (!hasOwn(scope, key)) nx.unresolved(String(key));
    return interpolate(copy(scope[key]));
  }

  const variableNameRegex = /^[\w-.]*$/;
  function assertValidVariableName(key) {
    if (variableNameRegex.test(key) === false) {
      throw new Error(`Variable name: "${key}" contains invalid characters!` + ' Names must only contain alpha-numeric characters, "-", "_", "."');
    }
  }

  function setIn(scope, key, value) {
    scope[key] = copy(value);
    varsVersion++;
  }
  function deleteIn(scope, key) {
    if (hasOwn(scope, key)) {
      delete scope[key];
      varsVersion++;
    }
  }
  function clearScope(scope) {
    for (const key of Object.keys(scope)) delete scope[key];
    varsVersion++;
  }

  // ---------------------------------------------------------------- property lists

  class ReadOnlyPropertyList {
    #dataSource;
    constructor({ keyProperty = "key", valueProperty = "value", items, dataSource, caseInsensitiveKeys = false } = {}) {
      this._keyProperty = keyProperty;
      this._valueProperty = valueProperty;
      this._caseInsensitiveKeys = caseInsensitiveKeys;
      this._dynamic = typeof dataSource === "function";
      if (this._dynamic) this.#dataSource = dataSource;
      else this._items = Array.isArray(items) ? [...items] : [];
    }
    _getItems() {
      return this._dynamic ? this.#dataSource() : this._items;
    }
    _keyMatches(a, b) {
      if (typeof a !== "string" || typeof b !== "string") return false;
      return this._caseInsensitiveKeys ? a.toLowerCase() === b.toLowerCase() : a === b;
    }
    _bind(fn, context) {
      return context !== undefined ? fn.bind(context) : fn;
    }
    get(name) {
      const item = this.one(name);
      return item ? item[this._valueProperty] : undefined;
    }
    one(name) {
      const matches = this._getItems().filter((i) => this._keyMatches(i[this._keyProperty], name));
      for (let i = matches.length - 1; i >= 0; i--) if (!matches[i].disabled) return copy(matches[i]);
      return copy(matches[matches.length - 1]);
    }
    all() {
      return copy([...this._getItems()]);
    }
    idx(index) {
      return copy(this._getItems()[index]);
    }
    count() {
      return this._getItems().length;
    }
    indexOf(nameOrItem) {
      const items = this._getItems();
      if (typeof nameOrItem === "string") return items.findIndex((i) => this._keyMatches(i[this._keyProperty], nameOrItem));
      if (!nameOrItem || typeof nameOrItem !== "object") return -1;
      return items.findIndex((i) => this._keyMatches(i[this._keyProperty], nameOrItem[this._keyProperty]) && i[this._valueProperty] === nameOrItem[this._valueProperty]);
    }
    has(nameOrItem, value) {
      const name = nameOrItem && typeof nameOrItem === "object" ? nameOrItem[this._keyProperty] : nameOrItem;
      return this._getItems().some((i) => this._keyMatches(i[this._keyProperty], name) && (value === undefined || i[this._valueProperty] === value));
    }
    find(predicate, context) {
      return this.all().find(this._bind(predicate, context));
    }
    filter(predicate, context) {
      return this.all().filter(this._bind(predicate, context));
    }
    each(fn, context) {
      this.all().forEach(this._bind(fn, context));
    }
    map(fn, context) {
      return this.all().map(this._bind(fn, context));
    }
    reduce(fn, ...rest) {
      const bound = this._bind(fn, rest[1]);
      return rest.length ? this.all().reduce(bound, rest[0]) : this.all().reduce(bound);
    }
    toObject() {
      const result = {};
      for (const item of this._getItems()) result[item[this._keyProperty]] = copy(item[this._valueProperty]);
      return result;
    }
    toString() {
      return this._getItems()
        .map((i) => `${i[this._keyProperty]}=${i[this._valueProperty]}`)
        .join("; ");
    }
    toJSON() {
      return this.all();
    }
    [Symbol.iterator]() {
      return this.all()[Symbol.iterator]();
    }
    static isPropertyList(obj) {
      return obj instanceof ReadOnlyPropertyList;
    }
  }

  // utils/header-entries.js: `req.headers` is the projection of the enabled entries.
  function reconcileHeaderEntries(entries, headers) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.disabled) continue;
      if (!hasOwn(headers, entry.key)) entries.splice(i, 1);
      else if (headers[entry.key] !== entry.value) entry.value = headers[entry.key];
    }
    for (const key of Object.keys(headers)) {
      if (!entries.some((entry) => !entry.disabled && entry.key === key)) entries.push({ key, value: headers[key] });
    }
    return entries;
  }
  function projectHeaderEntries(entries, headers) {
    const enabledKeys = new Set();
    for (const entry of entries) {
      if (entry.disabled) continue;
      enabledKeys.add(entry.key);
      if (!hasOwn(headers, entry.key) || headers[entry.key] !== entry.value) {
        Object.defineProperty(headers, entry.key, { value: entry.value, writable: true, enumerable: true, configurable: true });
      }
    }
    for (const key of Object.keys(headers)) if (!enabledKeys.has(key)) delete headers[key];
    return headers;
  }
  function liveHeaderEntries(request) {
    request.headers = request.headers || {};
    request.headerEntries = request.headerEntries || [];
    return reconcileHeaderEntries(request.headerEntries, request.headers);
  }
  function orderedHeaderEntries(request) {
    const entries = liveHeaderEntries(request);
    const enabledByKey = new Map(entries.filter((e) => !e.disabled).map((e) => [e.key, e]));
    return [...entries.filter((e) => e.disabled), ...Object.keys(request.headers).map((key) => enabledByKey.get(key))].map((e) => ({ ...e }));
  }
  function headerEntriesToObject(entries, excludeDisabled, caseSensitive, multiValue, sanitizeKeys) {
    const result = {};
    const ordered = [...entries.filter((e) => e.disabled), ...entries.filter((e) => !e.disabled)];
    for (const entry of ordered) {
      if (excludeDisabled && entry.disabled) continue;
      const key = caseSensitive === false ? entry.key.toLowerCase() : entry.key;
      if (sanitizeKeys && !key) continue;
      if (multiValue) {
        if (!(key in result)) result[key] = entry.value;
      } else result[key] = entry.value;
    }
    return result;
  }

  class HeaderList extends ReadOnlyPropertyList {
    #req;
    #writable;
    constructor(source, { writable = true } = {}) {
      const snapshot = writable ? null : Object.entries((source && source.headers) || {}).map(([key, value]) => ({ key, value }));
      super({
        caseInsensitiveKeys: true,
        dataSource: writable ? () => orderedHeaderEntries(source) : () => snapshot.map((e) => ({ ...e, value: Array.isArray(e.value) ? [...e.value] : e.value })),
      });
      this.#req = writable ? source : null;
      this.#writable = writable;
    }
    #assertWritable() {
      if (!this.#writable) throw new Error("HeaderList is read-only (response headers cannot be modified)");
    }
    static #parseHeaderString(str) {
      if (typeof str !== "string") return null;
      const idx = str.indexOf(":");
      if (idx === -1) return null;
      return { key: str.substring(0, idx).trim(), value: str.substring(idx + 1).trim() };
    }
    #entries() {
      return liveHeaderEntries(this.#req);
    }
    #project() {
      projectHeaderEntries(this.#req.headerEntries, this.#req.headers);
    }
    #trackDeleted(name) {
      const toDelete = this.#req.headersToDelete;
      if (!toDelete.includes(name)) toDelete.push(name);
    }
    #untrackDeleted(key) {
      const toDelete = this.#req.headersToDelete;
      const idx = toDelete.findIndex((name) => this._keyMatches(name, key));
      if (idx !== -1) toDelete.splice(idx, 1);
    }
    #firstEnabledKey(key) {
      return Object.keys(this.#req.headers).find((k) => this._keyMatches(k, key));
    }
    #deleteEnabled(key) {
      const entries = this.#entries();
      const matchingKey = this.#firstEnabledKey(key);
      if (!matchingKey) return;
      entries.splice(
        entries.findIndex((e) => !e.disabled && e.key === matchingKey),
        1,
      );
      this.#trackDeleted(matchingKey);
      this.#project();
    }
    #dropDisabled(key) {
      const entries = this.#entries();
      for (let i = entries.length - 1; i >= 0; i--) if (entries[i].disabled && this._keyMatches(entries[i].key, key)) entries.splice(i, 1);
    }
    add(itemOrName, value) {
      if (typeof itemOrName === "string" && value !== undefined) return void this.upsert({ key: itemOrName, value });
      if (typeof itemOrName === "string") itemOrName = HeaderList.#parseHeaderString(itemOrName);
      this.upsert(itemOrName);
    }
    upsert(itemOrName, value) {
      this.#assertWritable();
      let item = copy(itemOrName);
      if (typeof itemOrName === "string") item = { key: itemOrName, value: copy(value) };
      if (!item || typeof item !== "object" || !item.key) return null;
      const entries = this.#entries();
      const existingKey = this.#firstEnabledKey(item.key);
      const existed = existingKey !== undefined;
      if (existed && existingKey !== item.key) {
        entries.splice(
          entries.findIndex((e) => !e.disabled && e.key === existingKey),
          1,
        );
        this.#trackDeleted(existingKey);
      }
      const existing = entries.find((e) => !e.disabled && e.key === item.key);
      if (existing) existing.value = item.value;
      else entries.push({ key: item.key, value: item.value });
      this.#untrackDeleted(item.key);
      this.#project();
      return !existed;
    }
    remove(predicate, context) {
      this.#assertWritable();
      if (typeof predicate === "function") {
        const bound = this._bind(predicate, context);
        for (const header of this.all()) {
          if (bound(header)) {
            if (header.disabled) this.#dropDisabled(header.key);
            else this.#deleteEnabled(header.key);
          }
        }
      } else if (typeof predicate === "string") {
        this.#deleteEnabled(predicate);
        this.#dropDisabled(predicate);
      } else if (predicate && typeof predicate === "object" && predicate.key) {
        this.#deleteEnabled(predicate.key);
        this.#dropDisabled(predicate.key);
      }
    }
    clear() {
      this.#assertWritable();
      const entries = this.#entries();
      for (const key of Object.keys(this.#req.headers)) this.#trackDeleted(key);
      entries.length = 0;
      this.#project();
    }
    populate(items) {
      this.#assertWritable();
      if (typeof items === "string") {
        for (const line of items.split(/\r?\n/).filter((l) => l.trim())) {
          const parsed = HeaderList.#parseHeaderString(line);
          if (parsed && !this.has(parsed.key)) this.add(parsed);
        }
        return;
      }
      for (const item of Array.isArray(items) ? items : []) if (item && item.key && !this.has(item.key)) this.add(item);
    }
    repopulate(items) {
      this.clear();
      this.populate(items);
    }
    toObject(excludeDisabled, caseSensitive, multiValue, sanitizeKeys) {
      return headerEntriesToObject(this.all(), excludeDisabled, caseSensitive, multiValue, sanitizeKeys);
    }
    toString() {
      const headers = this.all().filter((h) => !h.disabled);
      if (headers.length === 0) return "";
      return headers.map((h) => `${h.key}: ${h.value}`).join("\n") + "\n";
    }
    assimilate(source, prune) {
      this.#assertWritable();
      let items;
      if (ReadOnlyPropertyList.isPropertyList(source)) items = source.all();
      else if (Array.isArray(source)) items = source;
      else items = [];
      for (const item of items) this.add(item);
      if (prune && items.length > 0) {
        const sourceKeys = new Set(items.map((i) => (i.key || "").toLowerCase()));
        const entries = this.#entries();
        for (const key of Object.keys(this.#req.headers)) if (!sourceKeys.has(key.toLowerCase())) this.#trackDeleted(key);
        for (let i = entries.length - 1; i >= 0; i--) if (!sourceKeys.has(entries[i].key.toLowerCase())) entries.splice(i, 1);
        this.#project();
      }
    }
  }

  // ---------------------------------------------------------------- cookies

  function cookieCall(op, args) {
    return JSON.parse(nx.cookies(op, JSON.stringify(args)));
  }

  const callWithCallback = async (promiseFn, callback) => {
    if (!callback) return await promiseFn();
    try {
      const result = await promiseFn();
      try {
        await callback(null, result);
      } catch (cbErr) {
        return Promise.reject(cbErr);
      }
    } catch (err) {
      try {
        await callback(err, null);
      } catch (cbErr) {
        return Promise.reject(cbErr);
      }
    }
  };

  function cookieObjectOf(nameOrObj, value) {
    if (typeof nameOrObj === "string") return { key: nameOrObj, value: typeof value === "string" ? value : "" };
    if (nameOrObj && typeof nameOrObj === "object") {
      const obj = copy(nameOrObj);
      if (!obj.key && obj.name) obj.key = obj.name;
      if (!obj.key) throw new Error("cookieObject.key (name) is required");
      return obj;
    }
    throw new Error("Invalid arguments passed to setCookie");
  }

  function makeJar() {
    const need = (url, name) => {
      if (!url || (name !== undefined && !name)) throw new Error(name === undefined ? "URL is required" : "URL and cookie name are required");
    };
    return {
      getCookie: (url, name, cb) =>
        callWithCallback(async () => {
          need(url, name);
          return cookieCall("list", { url: interpolate(url) }).find((c) => c.key === name) || null;
        }, cb),
      getCookies: (url, cb) =>
        callWithCallback(async () => {
          need(url);
          return cookieCall("list", { url: interpolate(url) });
        }, cb),
      setCookie: (url, nameOrCookieObj, valueOrCallback, maybeCallback) => {
        const callback = typeof maybeCallback === "function" ? maybeCallback : typeof valueOrCallback === "function" ? valueOrCallback : undefined;
        return callWithCallback(async () => {
          need(url);
          cookieCall("set", { url: interpolate(url), cookie: cookieObjectOf(nameOrCookieObj, valueOrCallback) });
        }, callback);
      },
      setCookies: (url, cookiesArray, cb) =>
        callWithCallback(async () => {
          need(url);
          if (!Array.isArray(cookiesArray)) throw new Error("setCookies expects an array of cookie objects");
          for (const c of cookiesArray) cookieCall("set", { url: interpolate(url), cookie: cookieObjectOf(c) });
        }, cb),
      clear: (cb) => callWithCallback(async () => void cookieCall("clear", {}), cb),
      deleteCookies: (url, cb) =>
        callWithCallback(async () => {
          need(url);
          cookieCall("deleteAll", { url: interpolate(url) });
        }, cb),
      deleteCookie: (url, name, cb) =>
        callWithCallback(async () => {
          need(url, name);
          cookieCall("delete", { url: interpolate(url), name });
        }, cb),
      hasCookie: (url, name, cb) =>
        callWithCallback(async () => {
          need(url, name);
          return cookieCall("list", { url: interpolate(url) }).some((c) => c.key === name);
        }, cb),
    };
  }

  class CookieList extends ReadOnlyPropertyList {
    constructor(getUrl) {
      super({
        keyProperty: "key",
        dataSource: () => {
          const url = getUrl();
          if (!url) return [];
          return cookieCall("list", { url }).map(({ key, value, domain, path, secure, httpOnly, expires }) => ({ key, value, domain, path, secure, httpOnly, expires }));
        },
      });
      this._getUrl = getUrl;
    }
    add(cookieObj, callback) {
      return this.upsert(cookieObj, callback);
    }
    append(cookieObj, callback) {
      return this.add(cookieObj, callback);
    }
    upsert(cookieObj, callback) {
      return callWithCallback(async () => {
        if (!cookieObj || typeof cookieObj !== "object") throw new Error("cookieObj must be a non-null object");
        const url = this._getUrl();
        if (url) cookieCall("set", { url, cookie: cookieObjectOf(cookieObj) });
      }, callback);
    }
    remove(name, callback) {
      return callWithCallback(async () => {
        const url = this._getUrl();
        if (url && name) cookieCall("delete", { url, name });
      }, callback);
    }
    delete(name, callback) {
      return this.remove(name, callback);
    }
    clear(callback) {
      return callWithCallback(async () => {
        const url = this._getUrl();
        if (url) cookieCall("deleteAll", { url });
      }, callback);
    }
    jar() {
      return makeJar();
    }
  }

  // ---------------------------------------------------------------- bru.sendRequest / axios

  function headerObject(pairs) {
    const out = {};
    for (const [k, v] of pairs || []) {
      const key = String(k).toLowerCase();
      if (key === "set-cookie") (out[key] = out[key] || []).push(v);
      else out[key] = hasOwn(out, key) ? `${out[key]}, ${v}` : v;
    }
    return out;
  }

  function encodeParams(params) {
    if (!params) return "";
    if (typeof params === "string") return params.replace(/^\?/, "");
    const enc = (s) =>
      encodeURIComponent(s)
        .replace(/%3A/gi, ":")
        .replace(/%24/g, "$")
        .replace(/%2C/gi, ",")
        .replace(/%20/g, "+")
        .replace(/%5B/gi, "[")
        .replace(/%5D/gi, "]");
    const parts = [];
    for (const [key, val] of Object.entries(params)) {
      if (val === null || val === undefined) continue;
      const arr = Array.isArray(val);
      for (let v of arr ? val : [val]) {
        if (v instanceof Date) v = v.toISOString();
        else if (isObject(v)) v = JSON.stringify(v);
        parts.push(`${enc(arr ? `${key}[]` : key)}=${enc(v)}`);
      }
    }
    return parts.join("&");
  }

  // The request a script sends, as axios would build it from its options.
  function buildScriptRequest(config) {
    const cfg = typeof config === "string" ? { url: config } : Object.assign({}, config || {});
    let url = String(cfg.url || "");
    if (cfg.baseURL && !/^[a-z][a-z\d+\-.]*:\/\//i.test(url)) url = String(cfg.baseURL).replace(/\/+$/, "") + (url ? "/" + url.replace(/^\/+/, "") : "");
    const query = encodeParams(cfg.params);
    if (query) {
      const hash = url.indexOf("#");
      if (hash !== -1) url = url.slice(0, hash);
      url += (url.includes("?") ? "&" : "?") + query;
    }
    const headers = [];
    const hasHeader = (name) => headers.some(([k]) => k.toLowerCase() === name);
    for (const [k, v] of Object.entries(cfg.headers || {})) {
      if (v === undefined || v === null || v === false) continue;
      headers.push([k, Array.isArray(v) ? v.join(", ") : String(v)]);
    }
    let body = null;
    let base64 = null;
    const data = cfg.data;
    if (data !== undefined && data !== null) {
      if (typeof data === "string") body = data;
      else if (isBuffer(data)) base64 = data.toString("base64");
      else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        base64 = btoa(String.fromCharCode.apply(null, Array.from(bytes)));
      } else if (typeof data === "object") {
        body = JSON.stringify(data);
        if (!hasHeader("content-type")) headers.push(["Content-Type", "application/json"]);
      } else body = String(data);
    }
    if (!hasHeader("accept")) headers.push(["Accept", "application/json, text/plain, */*"]);
    if (cfg.auth && (cfg.auth.username !== undefined || cfg.auth.password !== undefined) && !hasHeader("authorization")) {
      headers.push(["Authorization", "Basic " + btoa(unescape(encodeURIComponent(`${cfg.auth.username || ""}:${cfg.auth.password || ""}`)))]);
    }
    return {
      cfg,
      wire: {
        method: String(cfg.method || "get").toUpperCase(),
        url,
        headers,
        body,
        bodyBase64: base64,
        timeout: Number(cfg.timeout) > 0 ? Number(cfg.timeout) : 0,
        maxRedirects: cfg.maxRedirects === undefined ? null : Number(cfg.maxRedirects),
        responseType: cfg.responseType || null,
      },
    };
  }

  function axiosData(r, cfg) {
    const type = cfg.responseType;
    if (type === "arraybuffer" || type === "blob") return lib("buffer").Buffer.from(r.bodyBase64 || "", "base64");
    if (type === "text") return r.body;
    const text = r.body;
    if (typeof text === "string" && text.length) {
      try {
        return JSON.parse(text);
      } catch (e) {
        return text;
      }
    }
    return text;
  }

  async function sendRequestRaw(config) {
    const { cfg, wire } = buildScriptRequest(config);
    const plainConfig = { url: wire.url, method: wire.method.toLowerCase(), headers: Object.fromEntries(wire.headers), data: wire.body === null ? undefined : wire.body };
    let r;
    try {
      r = await hostCall("send", wire);
    } catch (e) {
      const message = (e && e.message) || String(e);
      throw { message, name: "AxiosError", code: (e && e.code) || "ERR_NETWORK", isAxiosError: true, config: plainConfig };
    }
    const response = {
      status: r.status,
      statusText: r.statusText,
      headers: headerObject(r.headers),
      data: axiosData(r, cfg),
      config: plainConfig,
      request: { url: r.url },
    };
    const validate = typeof cfg.validateStatus === "function" ? cfg.validateStatus : cfg.validateStatus === null ? null : (s) => s >= 200 && s < 300;
    if (validate && !validate(response.status)) {
      throw {
        message: `Request failed with status code ${response.status}`,
        name: "AxiosError",
        code: response.status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST",
        status: response.status,
        isAxiosError: true,
        config: plainConfig,
        response,
      };
    }
    return response;
  }

  // shims/bru.js: with a callback, the error gets `status`, and the promise resolves with the
  // response (or nothing after an error).
  async function sendRequest(requestConfig, callback) {
    if (!callback) return await sendRequestRaw(requestConfig);
    try {
      const response = await sendRequestRaw(requestConfig);
      try {
        await callback(null, response);
        return response;
      } catch (error) {
        return Promise.reject(error);
      }
    } catch (error) {
      const errObj = JSON.parse(JSON.stringify(error));
      if (errObj && errObj.response && typeof errObj.response.status === "number") errObj.status = errObj.response.status;
      try {
        await callback(errObj, null);
      } catch (err) {
        return Promise.reject(err);
      }
    }
  }

  // shims/lib/axios.js: responses and errors reduced to plain data.
  function axiosCall(config) {
    return sendRequestRaw(config).then(
      (r) => copy({ status: r.status, headers: r.headers, data: r.data }),
      (err) => {
        throw copy({
          message: err.message,
          code: err.code,
          isAxiosError: err.isAxiosError,
          ...(err.response && { response: { status: err.response.status, statusText: err.response.statusText, headers: err.response.headers, data: err.response.data } }),
          ...(err.config && { config: { url: err.config.url, method: err.config.method, headers: err.config.headers, data: err.config.data } }),
        });
      },
    );
  }
  const axiosObject = (urlOrConfig, config) => (typeof urlOrConfig === "string" ? axiosCall(Object.assign({}, config, { url: urlOrConfig })) : axiosCall(urlOrConfig));
  for (const m of ["get", "delete", "head", "options"]) axiosObject[m] = (url, config) => axiosCall(Object.assign({}, config, { method: m, url }));
  for (const m of ["post", "put", "patch"]) axiosObject[m] = (url, data, config) => axiosCall(Object.assign({}, config, { method: m, url, data }));
  axiosObject.request = (config) => axiosCall(config);

  // ---------------------------------------------------------------- require

  const required = {};
  const builtins = {
    chai: () => ({ expect: chai().expect, assert: chai().assert }),
    moment: () => lib("moment"),
    buffer: () => ({ Buffer: lib("buffer").Buffer }),
    btoa: () => btoa,
    atob: () => atob,
    "crypto-js": () => lib("crypto-js"),
    tv4: () => lib("tv4"),
    ajv: () => lib("ajv").Ajv,
    "ajv-formats": () => lib("ajv").addFormats,
    nanoid: () => nanoidObject,
    axios: () => axiosObject,
    uuid: () => lib("uuid"),
    path: () => pathObject,
    jsonwebtoken: () => jwtObject,
    crypto: () => cryptoObject,
  };

  // shims/require.js: built-in libraries, or a `.js` file inside the collection folder (paths are
  // relative to the collection folder, like Bruno).
  function requireImpl(mod) {
    if (hasOwn(required, mod)) return required[mod];
    if (hasOwn(builtins, mod)) return (required[mod] = builtins[mod]());
    const cwd = S.collectionPath || "";
    const isModuleAPath = (m) => typeof m === "string" && (m.startsWith(".") || (cwd && m.startsWith(cwd)));
    if (isModuleAPath(mod)) {
      const code = nx.readModule(mod);
      const module = { exports: {} };
      const localRequire = (sub) => (isModuleAPath(sub) ? requireImpl(pathObject.resolve(cwd, mod, "..", sub)) : requireImpl(sub));
      required[mod] = module.exports;
      new Function("module", "exports", "require", code)(module, module.exports, localRequire);
      required[mod] = module.exports;
      return module.exports;
    }
    throw new Error("Cannot find module " + mod);
  }

  // ---------------------------------------------------------------- req

  function makeRequest(init) {
    const R = {
      url: init.url,
      method: init.method,
      headers: {},
      headerEntries: [],
      data: init.body,
      timeout: init.timeout,
      maxRedirects: init.maxRedirects,
      name: init.name,
      pathParams: init.pathParams || [],
      tags: init.tags || [],
      authMode: init.authMode || "none",
      headersToDelete: [],
      bodyChanged: false,
      disableParsingResponseJson: false,
    };
    for (const [k, v] of init.headers || []) {
      if (!k) continue;
      R.headers[k] = v;
    }
    for (const k of Object.keys(R.headers)) R.headerEntries.push({ key: k, value: R.headers[k] });

    const hasJSONContentType = () => {
      const contentType = R.headers["Content-Type"] || R.headers["content-type"] || "";
      return String(contentType).split(";")[0].trim().toLowerCase().includes("json");
    };
    const getBody = (options = {}) => {
      if (options && options.raw) return copy(R.data);
      if (hasJSONContentType()) return copy(safeParseJSON(R.data));
      return copy(R.data);
    };
    const parse = () => {
      try {
        return parseUrl(R.url);
      } catch (e) {
        return null;
      }
    };

    const req = {
      url: R.url,
      method: R.method,
      body: getBody(),
      timeout: R.timeout,
      name: R.name,
      pathParams: copy(R.pathParams),
      tags: copy(R.tags),
      headers: copy(R.headers),
      headerList: new HeaderList(R),
      getUrl: () => R.url,
      setUrl: (url) => {
        R.url = copy(url);
      },
      getHost: () => (parse() || { host: "" }).host,
      getPath() {
        const p = parse();
        if (!p) return "";
        return p.pathname
          .split("/")
          .map((segment) => {
            if (segment.startsWith(":")) {
              const param = R.pathParams.find((x) => x.name === segment.slice(1));
              if (param && param.enabled !== false && param.value !== null && param.value !== undefined && (typeof param.value !== "string" || param.value.trim() !== "")) return param.value;
            }
            return segment;
          })
          .join("/");
      },
      getQueryString: () => (parse() || { queryString: "" }).queryString,
      getMethod: () => R.method,
      getAuthMode: () => R.authMode,
      getName: () => R.name,
      getPathParams: () => R.pathParams.map((p) => ({ name: p.name, value: p.value, type: p.type })),
      setMethod: (method) => {
        R.method = copy(method);
      },
      getHeaders: () => copy(R.headers),
      setHeaders: (headers) => {
        R.headers = Object.assign({}, copy(headers));
      },
      deleteHeaders: (names) => names.forEach((n) => req.deleteHeader(n)),
      getHeader: (name) => copy(R.headers[name]),
      setHeader: (name, value) => {
        R.headers[name] = copy(value);
      },
      deleteHeader(name) {
        delete R.headers[name];
        if (!R.headersToDelete.includes(name)) R.headersToDelete.push(name);
      },
      getBody,
      setBody(data, options) {
        options = options || {};
        R.bodyChanged = true;
        if (isBuffer(data) || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
          R.data = data;
          return;
        }
        data = copy(data);
        if (options.raw) {
          R.data = data;
          return;
        }
        if (hasJSONContentType() && isObject(data)) {
          try {
            R.data = JSON.stringify(data);
          } catch (e) {
            R.data = data;
          }
          return;
        }
        R.data = data;
      },
      setMaxRedirects: (n) => {
        R.maxRedirects = copy(n);
      },
      getTimeout: () => R.timeout,
      setTimeout: (t) => {
        R.timeout = copy(t);
      },
      disableParsingResponseJson: () => {
        R.disableParsingResponseJson = true;
      },
      getExecutionMode: () => S.executionMode,
      getTags: () => copy(R.tags),
    };
    return { R, req };
  }

  // utils/url.js
  function parseUrl(rawUrl) {
    if (!rawUrl) throw new Error("URL is empty");
    let remainder = String(rawUrl).replace(/^[^/?#]*:\/\//, "");
    const fragmentIndex = remainder.indexOf("#");
    if (fragmentIndex !== -1) remainder = remainder.substring(0, fragmentIndex);
    const [hostWithCredentials, ...rest] = remainder.split(/([/?])/);
    const restUrl = rest.join("");
    let host = hostWithCredentials.substring(hostWithCredentials.lastIndexOf("@") + 1);
    const queryIndex = restUrl.indexOf("?");
    let path = queryIndex === -1 ? restUrl : restUrl.substring(0, queryIndex);
    const queryString = queryIndex === -1 ? "" : restUrl.substring(queryIndex + 1);
    // What `new URL()` would add for a URL without placeholders.
    if (!String(rawUrl).includes("{{") && /^https?:\/\//i.test(rawUrl)) {
      host = host.toLowerCase().replace(/:(80)$/, /^http:/i.test(rawUrl) ? "" : ":80").replace(/:(443)$/, /^https:/i.test(rawUrl) ? "" : ":443");
      if (!path) path = "/";
    }
    return { host, pathname: path, queryString };
  }

  function exportRequest(R) {
    let body;
    if (R.bodyChanged) {
      const d = R.data;
      if (d === undefined || d === null) body = { kind: "none" };
      else if (typeof d === "string") body = { kind: "string", value: d };
      else if (isBuffer(d)) body = { kind: "binary", base64: d.toString("base64") };
      else if (d instanceof ArrayBuffer || ArrayBuffer.isView(d)) {
        const bytes = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        body = { kind: "binary", base64: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")) };
      } else if (typeof d === "object") body = { kind: "json", value: d };
      else body = { kind: "string", value: String(d) };
    }
    const headers = [];
    for (const k of Object.keys(R.headers)) {
      const v = R.headers[k];
      if (v === undefined || v === null || v === false) continue;
      headers.push([k, Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v)]);
    }
    return {
      url: typeof R.url === "string" ? R.url : String(R.url),
      method: String(R.method || "GET"),
      headers,
      body,
      timeout: R.timeout,
      maxRedirects: R.maxRedirects,
      headersToDelete: R.headersToDelete,
      disableParsingResponseJson: R.disableParsingResponseJson,
    };
  }

  // ---------------------------------------------------------------- res

  function makeResponse(init) {
    const headers = headerObject(init.headers);
    let data = init.body;
    if (typeof data === "string" && !init.disableParsingJson) {
      data = data.replace(/^﻿/, "");
      try {
        data = JSON.parse(data);
      } catch (e) {}
    }
    const state = { data, bodySize: init.bodySize || 0 };
    const res = function (expr, ...fns) {
      return copy(lib("query").get(state.data, expr, ...fns));
    };
    Object.assign(res, {
      status: init.status,
      statusText: init.statusText,
      headers: copy(headers),
      body: copy(data),
      responseTime: init.responseTime,
      url: init.url,
      headerList: new HeaderList({ headers }, { writable: false }),
      getStatus: () => init.status,
      getStatusText: () => init.statusText,
      getHeader: (name) => (typeof name !== "string" ? null : copy(headers[name.toLowerCase()])),
      getHeaders: () => copy(headers),
      getBody: () => copy(state.data),
      getResponseTime: () => init.responseTime,
      getUrl: () => init.url,
      setBody(value) {
        state.data = copy(value);
        S.resBodyChanged = true;
        if (state.data === null || state.data === undefined) state.bodySize = 0;
        else if (typeof state.data === "string") state.bodySize = utf8Length(state.data);
        else {
          try {
            state.bodySize = utf8Length(JSON.stringify(state.data));
          } catch (e) {
            state.bodySize = 0;
          }
        }
      },
      getSize() {
        const lines = [
          `HTTP/1.1 ${init.status} ${init.statusText}`,
          ...Object.entries(headers).flatMap(([key, value]) => (Array.isArray(value) ? value.map((v) => `${key}: ${v}`) : [`${key}: ${value}`])),
          "",
          "",
        ];
        const header = utf8Length(lines.join("\r\n"));
        return { header, body: state.bodySize, total: header + state.bodySize };
      },
    });
    return { res, state };
  }

  // ---------------------------------------------------------------- bru

  function summary(results) {
    const s = { total: results.length, passed: 0, failed: 0, skipped: 0 };
    for (const r of results) {
      if (r.status === "pass") s.passed += 1;
      else if (r.status === "fail") s.failed += 1;
      else s.skipped += 1;
    }
    return s;
  }

  function makeBru() {
    const V = S.vars;
    const bru = {
      cwd: () => S.collectionPath,
      getEnvName: () => (S.envName === null ? undefined : S.envName),
      getGlobalEnvName: () => (S.globalEnvName === null ? undefined : S.globalEnvName),
      getCollectionName: () => S.collectionName,
      isSafeMode: () => true,
      getProcessEnv(key) {
        if (!hasOwn(V.processEnv, key)) nx.unresolved(`process.env.${key}`);
        return copy(V.processEnv[key]);
      },
      interpolate: (v) => interpolate(copy(v)),

      hasEnvVar: (key) => hasOwn(V.environment, key),
      getEnvVar: (key) => readVariable(V.environment, key),
      setEnvVar(key, value, options) {
        if (!key) throw new Error("Creating a env variable without specifying a name is not allowed.");
        assertValidVariableName(key);
        setIn(V.environment, key, value);
        if (options && options.persist) S.persist.add(key);
      },
      deleteEnvVar(key) {
        deleteIn(V.environment, key);
        S.persist.delete(key);
      },
      getAllEnvVars: () => copy(V.environment),
      deleteAllEnvVars: () => clearScope(V.environment),

      hasGlobalEnvVar: (key) => key !== "__name__" && hasOwn(V.global, key),
      getGlobalEnvVar: (key) => (key === "__name__" ? undefined : readVariable(V.global, key)),
      setGlobalEnvVar(key, value) {
        if (!key) throw new Error("Creating a env variable without specifying a name is not allowed.");
        assertValidVariableName(key);
        if (key === "__name__") return;
        setIn(V.global, key, value);
      },
      deleteGlobalEnvVar: (key) => deleteIn(V.global, key),
      getAllGlobalEnvVars: () => copy(V.global),
      deleteAllGlobalEnvVars: () => clearScope(V.global),

      getOauth2CredentialVar: (key) => readVariable(V.oauth2, key),
      resetOauth2Credential(credentialId) {
        if (!credentialId || typeof credentialId !== "string") throw new Error("credentialId must be a non-empty string");
        if (!S.oauth2Reset.includes(credentialId)) S.oauth2Reset.push(credentialId);
        const prefix = `$oauth2.${credentialId}.`;
        for (const key of Object.keys(V.oauth2)) if (key.startsWith(prefix)) deleteIn(V.oauth2, key);
      },

      hasVar: (key) => hasOwn(V.runtime, key),
      getVar(key) {
        assertValidVariableName(key);
        return readVariable(V.runtime, key);
      },
      setVar(key, value) {
        if (!key) throw new Error("Creating a variable without specifying a name is not allowed.");
        assertValidVariableName(key);
        setIn(V.runtime, key, value);
      },
      deleteVar: (key) => deleteIn(V.runtime, key),
      deleteAllVars: () => clearScope(V.runtime),
      getAllVars: () => copy(V.runtime),

      getCollectionVar: (key) => readVariable(V.collection, key),
      setCollectionVar(key, value) {
        if (!key) throw new Error("Creating a variable without specifying a name is not allowed.");
        assertValidVariableName(key);
        setIn(V.collection, key, value);
      },
      hasCollectionVar: (key) => hasOwn(V.collection, key),
      deleteCollectionVar: (key) => deleteIn(V.collection, key),
      deleteAllCollectionVars: () => clearScope(V.collection),
      getAllCollectionVars: () => copy(V.collection),

      getFolderVar: (key) => readVariable(V.folder, key),
      getRequestVar: (key) => readVariable(V.request, key),
      getSecretVar: () => undefined,

      setNextRequest(nextRequest) {
        S.next = { value: copy(nextRequest) };
      },
      runner: {
        skipRequest() {
          S.skip = true;
        },
        stopExecution() {
          S.stop = true;
        },
        setNextRequest(nextRequest) {
          S.next = { value: copy(nextRequest) };
        },
      },
      visualize(htmlString) {
        S.visualize = copy(htmlString);
      },
      sleep,
      // Host calls in Bruno: they resolve after the pending jobs, so tests started before have
      // finished (unless they wait for something).
      getTestResults: () =>
        sleep(0).then(() => ({
          summary: summary(S.tests),
          results: S.tests.map((r) => ({ status: r.status, description: r.description, expected: r.expected, actual: r.actual, error: r.error })),
        })),
      getAssertionResults: () =>
        sleep(0).then(() => ({
          summary: summary(S.assertionResults),
          results: S.assertionResults.map((r) => ({ status: r.status, lhsExpr: r.lhsExpr, rhsExpr: r.rhsExpr, operator: r.operator, rhsOperand: r.rhsOperand, error: r.error })),
        })),
      sendRequest,
      runRequest: (requestPathName) =>
        hostCall("run", { path: String(requestPathName), vars: { runtime: S.vars.runtime, environment: S.vars.environment, global: S.vars.global } }).then(
          (out) => {
            applyChanges(out.changes);
            return out.response;
          },
          (err) => ({ message: (err && err.message) || String(err) }),
        ),
      cookies: new CookieList(() => (S.req ? interpolate(S.req.R.url) : "")),
      utils: {
        minifyJson(json) {
          if (json === null || json === undefined) throw new Error("Failed to minify");
          if (typeof json === "object") return JSON.stringify(json);
          if (typeof json === "string") {
            const trimmed = json.trim();
            if (trimmed === "") return trimmed;
            try {
              return JSON.stringify(JSON.parse(trimmed));
            } catch (err) {
              throw new Error(`Failed to minify: ${(err && err.message) || err}`);
            }
          }
          throw new TypeError("minifyJson expects a string or object");
        },
        minifyXml(xml) {
          if (xml === null || xml === undefined) throw new Error("Failed to minify");
          if (typeof xml !== "string") throw new TypeError("minifyXml expects a string");
          return xml.replace(/>\s+</g, "><").trim();
        },
      },
    };
    return bru;
  }

  // Variable changes made by a request run with `bru.runRequest`, which shares the variables.
  function applyChanges(changes) {
    if (!changes) return;
    const V = S.vars;
    for (const scope of ["runtime", "environment", "collection", "global"]) {
      const c = changes[scope];
      if (!c) continue;
      for (const [k, v] of Object.entries(c.set || {})) V[scope][k] = v;
      for (const k of c.deleted || []) delete V[scope][k];
    }
    for (const k of changes.persist || []) S.persist.add(k);
    varsVersion++;
  }

  // ---------------------------------------------------------------- bru.grpc

  // gRPC hooks (Bruno's gRPC scripting, beta): `bru.grpc.request` / `bru.grpc.response` instead of
  // `req` / `res`. Message lists are always read-only; the request metadata can only change in
  // Before Call Start, and what it holds afterwards goes back to the call (`result().grpcMetadata`).
  const GRPC_BCS = "grpc:before-call-start";
  const GRPC_TEST_HOOKS = ["grpc:after-message-receive", "grpc:after-call-end"];

  function bytesBase64(d) {
    if (isBuffer(d)) return d.toString("base64");
    const bytes = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
  }

  // Metadata values are text; bytes become base64 (what `-bin` keys hold).
  function metadataValue(v) {
    if (v === undefined || v === null) return "";
    if (isBuffer(v) || v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return bytesBase64(v);
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
  }

  /** `{ data, timestamp }` messages: `get(i = 0)`, `all()`, `count()` and the array helpers. */
  class GrpcMessageList {
    #items;
    constructor(items) {
      this.#items = Array.isArray(items) ? items : [];
    }
    #bound(fn, context) {
      return context !== undefined ? fn.bind(context) : fn;
    }
    get(index = 0) {
      return copy(this.#items[index]);
    }
    all() {
      return copy(this.#items);
    }
    count() {
      return this.#items.length;
    }
    find(fn, context) {
      return this.all().find(this.#bound(fn, context));
    }
    filter(fn, context) {
      return this.all().filter(this.#bound(fn, context));
    }
    map(fn, context) {
      return this.all().map(this.#bound(fn, context));
    }
    each(fn, context) {
      this.all().forEach(this.#bound(fn, context));
    }
    reduce(fn, ...rest) {
      return rest.length ? this.all().reduce(fn, rest[0]) : this.all().reduce(fn);
    }
    toJSON() {
      return this.all();
    }
    [Symbol.iterator]() {
      return this.all()[Symbol.iterator]();
    }
  }

  /** Metadata entries `{ key, value }`, keys case-insensitive; writable only where allowed. */
  class GrpcMetadataList extends ReadOnlyPropertyList {
    #entries;
    #readOnly;
    constructor(entries, readOnlyMessage) {
      super({ caseInsensitiveKeys: true, dataSource: () => entries });
      this.#entries = entries;
      this.#readOnly = readOnlyMessage;
    }
    #assertWritable() {
      if (this.#readOnly) throw new Error(this.#readOnly);
    }
    #removeKey(key) {
      for (let i = this.#entries.length - 1; i >= 0; i--) if (this._keyMatches(this.#entries[i].key, key)) this.#entries.splice(i, 1);
    }
    upsert(keyOrItem, value) {
      this.#assertWritable();
      let key = keyOrItem;
      if (keyOrItem && typeof keyOrItem === "object") {
        key = keyOrItem.key;
        value = keyOrItem.value;
      }
      if (typeof key !== "string" || !key.trim()) throw new TypeError("Metadata key must be a non-empty string");
      const entry = { key, value: metadataValue(value) };
      const i = this.#entries.findIndex((e) => this._keyMatches(e.key, key));
      if (i < 0) {
        this.#entries.push(entry);
        return true;
      }
      for (let j = this.#entries.length - 1; j > i; j--) if (this._keyMatches(this.#entries[j].key, key)) this.#entries.splice(j, 1);
      this.#entries[i] = entry;
      return false;
    }
    add(itemOrKey, value) {
      if (typeof itemOrKey === "string") return this.upsert(itemOrKey, value);
      this.#assertWritable();
      if (!itemOrKey || typeof itemOrKey !== "object") throw new TypeError("metadata.add expects { key, value }");
      return this.upsert(itemOrKey.key, itemOrKey.value);
    }
    remove(predicate, context) {
      this.#assertWritable();
      if (typeof predicate === "function") {
        const bound = this._bind(predicate, context);
        for (let i = this.#entries.length - 1; i >= 0; i--) if (bound(copy(this.#entries[i]))) this.#entries.splice(i, 1);
      } else if (typeof predicate === "string") this.#removeKey(predicate);
      else if (predicate && typeof predicate === "object" && typeof predicate.key === "string") this.#removeKey(predicate.key);
    }
    clear() {
      this.#assertWritable();
      this.#entries.length = 0;
    }
  }

  function pairsToEntries(pairs) {
    return (pairs || []).map(([key, value]) => ({ key: String(key), value: String(value) }));
  }

  function makeGrpc(G) {
    const R = G.request || {};
    const request = {};
    const fixed = (o, name, value) => Object.defineProperty(o, name, { value, enumerable: true, writable: false, configurable: false });
    const live = (o, name, get) => Object.defineProperty(o, name, { get, enumerable: true, configurable: false });
    fixed(request, "url", R.url);
    fixed(request, "method", R.method);
    fixed(request, "methodType", R.methodType);
    fixed(request, "authMode", R.authMode || "none");
    fixed(request, "protoPath", R.protoPath === null ? undefined : R.protoPath);
    fixed(request, "name", R.name);
    fixed(request, "messages", new GrpcMessageList(R.messages));
    fixed(
      request,
      "metadata",
      new GrpcMetadataList(S.grpcMetadata, S.phase === GRPC_BCS ? null : "bru.grpc.request.metadata is read-only: it can only be changed in Before Call Start"),
    );
    if (hasOwn(R, "message")) live(request, "message", () => copy(R.message));
    const grpc = { request: Object.freeze(request) };
    const P = G.response;
    if (P) {
      const response = {};
      const readOnly = (name) => `bru.grpc.response.${name} is read-only`;
      if (hasOwn(P, "message")) live(response, "message", () => copy(P.message));
      if (hasOwn(P, "messages")) fixed(response, "messages", new GrpcMessageList(P.messages));
      if (hasOwn(P, "metadata")) fixed(response, "metadata", new GrpcMetadataList(pairsToEntries(P.metadata), readOnly("metadata")));
      if (hasOwn(P, "trailers")) fixed(response, "trailers", new GrpcMetadataList(pairsToEntries(P.trailers), readOnly("trailers")));
      for (const name of ["statusCode", "statusText", "duration"]) if (hasOwn(P, name)) fixed(response, name, P[name] === null ? undefined : P[name]);
      grpc.response = Object.freeze(response);
    }
    return Object.freeze(grpc);
  }

  // What Bruno leaves out of gRPC scripts.
  function restrictForGrpc(bru) {
    for (const name of ["cookies", "runner"]) {
      Object.defineProperty(bru, name, {
        enumerable: false,
        configurable: true,
        get() {
          throw new Error(`bru.${name} is not available in gRPC scripts`);
        },
      });
    }
    bru.grpc = makeGrpc(S.grpc);
  }

  // ---------------------------------------------------------------- test()

  async function test(description, callback) {
    try {
      await callback();
      S.tests.push({ description, status: "pass" });
    } catch (error) {
      if (error && error.name === "AssertionError") {
        const entry = { description, status: "fail", error: error.message };
        try {
          entry.actual = copy(error.actual);
          entry.expected = copy(error.expected);
        } catch (e) {}
        S.tests.push(entry);
      } else {
        S.tests.push({ description, status: "fail", error: (error && error.message) || "An unexpected error occurred." });
      }
    }
  }

  // ---------------------------------------------------------------- globals

  function defineLazy(name, get) {
    Object.defineProperty(G, name, {
      configurable: true,
      enumerable: false,
      get() {
        const value = get();
        Object.defineProperty(G, name, { value, writable: true, configurable: true, enumerable: false });
        return value;
      },
      set(value) {
        Object.defineProperty(G, name, { value, writable: true, configurable: true, enumerable: false });
      },
    });
  }
  function defineValue(name, value) {
    Object.defineProperty(G, name, { value, writable: true, configurable: true, enumerable: false });
  }

  function installGlobals() {
    defineValue("console", consoleObject);
    defineValue("setTimeout", setTimeoutImpl);
    defineValue("clearTimeout", clearTimeoutImpl);
    defineValue("require", requireImpl);
    defineValue("btoa", btoa);
    defineValue("atob", atob);
    defineValue("crypto", cryptoObject);
    defineValue("path", pathObject);
    defineValue("nanoid", nanoidObject);
    defineValue("axios", axiosObject);
    defineValue("jwt", jwtObject);
    defineValue("test", test);
    defineLazy("expect", () => chai().expect);
    defineLazy("assert", () => chai().assert);
    defineLazy("moment", () => lib("moment"));
    defineLazy("Buffer", () => lib("buffer").Buffer);
    defineLazy("tv4", () => lib("tv4"));
    defineLazy("Ajv", () => lib("ajv").Ajv);
    defineLazy("addFormats", () => lib("ajv").addFormats);
    defineLazy("uuid", () => lib("uuid"));
    defineLazy("CryptoJS", () => lib("crypto-js"));
  }

  // ---------------------------------------------------------------- the run

  function init(json) {
    const cfg = JSON.parse(json);
    const vars = cfg.vars || {};
    S = {
      phase: cfg.phase,
      vars: {
        global: vars.global || {},
        collection: vars.collection || {},
        environment: vars.environment || {},
        folder: vars.folder || {},
        request: vars.request || {},
        oauth2: vars.oauth2 || {},
        runtime: vars.runtime || {},
        processEnv: vars.processEnv || {},
      },
      trusted: cfg.trusted === true,
      envName: cfg.envName === undefined ? null : cfg.envName,
      globalEnvName: cfg.globalEnvName === undefined ? null : cfg.globalEnvName,
      collectionName: cfg.collectionName,
      collectionPath: cfg.collectionPath || "",
      executionMode: cfg.executionMode || "standalone",
      persist: new Set(),
      oauth2Reset: [],
      next: undefined,
      skip: false,
      stop: false,
      visualize: undefined,
      tests: [],
      assertionResults: cfg.assertionResults || [],
      resBodyChanged: false,
      main: { state: "pending" },
      req: null,
      res: null,
      grpc: cfg.grpc || null,
      grpcMetadata: cfg.grpc ? pairsToEntries(cfg.grpc.request && cfg.grpc.request.metadata) : null,
    };
    varsVersion++;
    installGlobals();
    if (cfg.request) {
      S.req = makeRequest(cfg.request);
      defineValue("req", S.req.req);
    }
    if (cfg.response) {
      S.res = makeResponse(cfg.response);
      defineValue("res", S.res.res);
    }
    const bru = makeBru();
    if (S.grpc) {
      restrictForGrpc(bru);
      if (!GRPC_TEST_HOOKS.includes(S.phase)) {
        defineValue("test", () => {
          throw new Error("test() is only available in After Message Receive and After Call End");
        });
      }
    }
    defineValue("bru", bru);
    if (!S.trusted && (S.phase === "assertions" || S.phase === "actions")) restrictExpressions();
  }

  // An untrusted collection's assertion and post-response variable expressions only read `req`,
  // `res` and the variables: `bru` keeps its getters, the rest of it (setters, requests, cookies,
  // the runner) and `require` / `axios` throw.
  const READ_ONLY_BRU = [
    "getEnvName", "getGlobalEnvName", "getCollectionName", "isSafeMode", "getProcessEnv", "interpolate",
    "hasEnvVar", "getEnvVar", "getAllEnvVars", "hasGlobalEnvVar", "getGlobalEnvVar", "getAllGlobalEnvVars", "getOauth2CredentialVar",
    "hasVar", "getVar", "getAllVars", "getCollectionVar", "hasCollectionVar", "getAllCollectionVars", "getFolderVar", "getRequestVar",
    "getSecretVar", "utils",
  ];

  function refused(name) {
    return new Error(`未受信任的集合：表达式不能使用 ${name}`);
  }

  function restrictExpressions() {
    const full = makeBru();
    const bru = {};
    for (const key of Object.keys(full)) {
      if (READ_ONLY_BRU.includes(key)) bru[key] = full[key];
      else if (typeof full[key] === "function") bru[key] = () => { throw refused(`bru.${key}`); };
      else Object.defineProperty(bru, key, { enumerable: true, get() { throw refused(`bru.${key}`); } });
    }
    defineValue("bru", Object.freeze(bru));
    for (const name of ["require", "axios", "fetch"]) {
      const deny = () => { throw refused(name); };
      defineValue(name, new Proxy(function () {}, { apply: deny, construct: deny, get: deny }));
    }
  }

  function track(promise) {
    Promise.resolve(promise).then(
      () => {
        S.main = { state: "resolved" };
      },
      (e) => {
        S.main = { state: "rejected", error: errorInfo(e) };
      },
    );
  }

  function mainState() {
    return JSON.stringify(S.main);
  }

  function result() {
    const out = {
      vars: S.vars,
      persist: [...S.persist],
      oauth2Reset: S.oauth2Reset,
      next: S.next,
      skip: S.skip,
      stop: S.stop,
      visualize: S.visualize,
      tests: S.tests,
      request: S.req && S.phase === "before-request" ? exportRequest(S.req.R) : undefined,
      responseBody: S.res && S.resBodyChanged ? { value: S.res.state.data } : undefined,
      grpcMetadata: S.grpc && S.phase === GRPC_BCS ? S.grpcMetadata.map((e) => [String(e.key), String(e.value)]) : undefined,
    };
    try {
      return JSON.stringify(out);
    } catch (e) {
      out.tests = S.tests.map((t) => ({ description: t.description, status: t.status, error: t.error }));
      out.visualize = undefined;
      return JSON.stringify(out);
    }
  }

  // ---------------------------------------------------------------- assertions and actions

  const OPERATORS = [
    "eq", "neq", "gt", "gte", "lt", "lte", "in", "notIn", "contains", "notContains", "length", "matches", "notMatches", "startsWith", "endsWith",
    "between", "isEmpty", "isNotEmpty", "isNull", "isUndefined", "isDefined", "isTruthy", "isFalsy", "isJson", "isNumber", "isString", "isBoolean", "isArray",
  ];
  const UNARY = ["isEmpty", "isNotEmpty", "isNull", "isUndefined", "isDefined", "isTruthy", "isFalsy", "isJson", "isNumber", "isString", "isBoolean", "isArray"];

  function parseAssertionOperator(str) {
    if (!str || typeof str !== "string" || !str.length) return { operator: "eq", value: str };
    const [operator, ...rest] = str.trim().split(" ");
    const value = rest.join(" ");
    if (UNARY.includes(operator)) return { operator, value: "" };
    if (OPERATORS.includes(operator)) return { operator, value };
    return { operator: "eq", value: str };
  }

  // The variables as globals, the way Bruno hands the evaluation context to its VM; names that
  // are not identifiers are unreachable there too. Built-ins are left alone.
  function exposeVariables(objects) {
    for (const obj of objects) {
      for (const key of Object.keys(obj)) {
        if (key === "bru" || key === "req" || key === "res") continue;
        const d = Object.getOwnPropertyDescriptor(G, key);
        if (d && !d.configurable) continue;
        if (d && !hasOwn(exposed, key)) continue;
        exposed[key] = true;
        defineValue(key, copy(obj[key]));
      }
    }
  }
  const exposed = {};

  // sandbox/quickjs/index.js executeQuickJsVm, `template-literal`.
  function evaluateTemplate(literal) {
    if (!literal || typeof literal !== "string" || !literal.length) return literal;
    let s = literal.trim();
    if (!isNaN(Number(s))) {
      const number = Number(s);
      if (number > Number.MAX_SAFE_INTEGER) return s;
      return Number.isInteger(number) ? parseInt(s, 10) : parseFloat(s);
    }
    if (s === "true") return true;
    if (s === "false") return false;
    if (s === "null") return null;
    if (s === "undefined") return undefined;
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
    try {
      return copy((0, eval)("`" + s + "`"));
    } catch (e) {
      return errorInfo(e);
    }
  }

  // `{{variables}}` of an assertion value (interpolate-string.js: no OAuth2 variables).
  function interpolateValue(str) {
    if (!str || !str.length || typeof str !== "string") return str;
    const V = S.vars;
    const all = Object.assign({}, V.global, V.collection, V.environment, V.folder, V.request, V.runtime);
    all.process = { env: Object.assign({}, V.processEnv) };
    return nx.interpolate(str, JSON.stringify(all));
  }

  function evaluateRhsOperand(rhsOperand, operator) {
    if (UNARY.includes(operator)) return undefined;
    if (operator === "in" || operator === "notIn") {
      if (rhsOperand.startsWith("[") && rhsOperand.endsWith("]")) rhsOperand = rhsOperand.substring(1, rhsOperand.length - 1);
      return rhsOperand.split(",").map((v) => evaluateTemplate(interpolateValue(v.trim())));
    }
    if (operator === "between") {
      const [lhs, rhs] = rhsOperand.split(",").map((v) => evaluateTemplate(interpolateValue(v.trim())));
      return [lhs, rhs];
    }
    if (operator === "matches" || operator === "notMatches") {
      if (rhsOperand.startsWith("/") && rhsOperand.endsWith("/")) rhsOperand = rhsOperand.substring(1, rhsOperand.length - 1);
      return interpolateValue(rhsOperand);
    }
    return evaluateTemplate(interpolateValue(rhsOperand));
  }

  function evaluateExpression(expr) {
    if (!expr || typeof expr !== "string" || !expr.trim().length) return expr;
    return copy((0, eval)(expr.trim()));
  }

  // runtime/assert-runtime.js
  function runAssertions(json) {
    const list = JSON.parse(json);
    const V = S.vars;
    exposeVariables([V.global, V.collection, V.environment, V.folder, V.request, V.oauth2, V.runtime, V.processEnv]);
    const { chai: c, expect } = chai();
    // Bruno's `match` for assertions: `undefined` never matches. Assertions run in a context of
    // their own, so replacing chai's method here touches nothing else.
    c.Assertion.addMethod("match", function (regex) {
      const o = this._obj;
      const ok = o === undefined ? false : regex.test(o);
      this.assert(ok, `expected ${c.util.inspect(o)} to match ${regex}`, `expected ${c.util.inspect(o)} not to match ${regex}`);
    });
    const assertion = (obj) => expect(obj);
    const out = [];
    for (const a of list) {
      const lhsExpr = a.lhsExpr;
      const rhsExpr = a.rhsExpr;
      const { operator, value: rhsOperand } = parseAssertionOperator(rhsExpr);
      try {
        const lhs = evaluateExpression(lhsExpr);
        const rhs = evaluateRhsOperand(rhsOperand, operator);
        const e = assertion(lhs);
        switch (operator) {
          case "eq":
            e.to.equal(rhs);
            break;
          case "neq":
            e.to.not.equal(rhs);
            break;
          case "gt":
            e.to.be.greaterThan(rhs);
            break;
          case "gte":
            e.to.be.greaterThanOrEqual(rhs);
            break;
          case "lt":
            e.to.be.lessThan(rhs);
            break;
          case "lte":
            e.to.be.lessThanOrEqual(rhs);
            break;
          case "in":
            e.to.be.oneOf(rhs);
            break;
          case "notIn":
            e.to.not.be.oneOf(rhs);
            break;
          case "contains":
            e.to.include(rhs);
            break;
          case "notContains":
            e.to.not.include(rhs);
            break;
          case "length":
            e.to.have.lengthOf(rhs);
            break;
          case "matches":
            e.to.match(new RegExp(rhs));
            break;
          case "notMatches":
            e.to.not.match(new RegExp(rhs));
            break;
          case "startsWith":
            e.to.startWith(rhs);
            break;
          case "endsWith":
            e.to.endWith(rhs);
            break;
          case "between": {
            const [min, max] = rhs;
            e.to.be.within(min, max);
            break;
          }
          case "isEmpty":
            e.to.be.empty;
            break;
          case "isNotEmpty":
            e.to.not.be.empty;
            break;
          case "isNull":
            e.to.be.null;
            break;
          case "isUndefined":
            e.to.be.undefined;
            break;
          case "isDefined":
            e.to.not.be.undefined;
            break;
          case "isTruthy":
            e.to.be.true;
            break;
          case "isFalsy":
            e.to.be.false;
            break;
          case "isJson":
            e.to.be.json;
            break;
          case "isNumber":
            e.to.be.a("number");
            break;
          case "isString":
            e.to.be.a("string");
            break;
          case "isBoolean":
            e.to.be.a("boolean");
            break;
          case "isArray":
            e.to.be.a("array");
            break;
          default:
            e.to.equal(rhs);
        }
        out.push({ lhsExpr, rhsExpr, rhsOperand, operator, status: "pass" });
      } catch (err) {
        out.push({ lhsExpr, rhsExpr, rhsOperand, operator, status: "fail", error: (err && err.message) || String(err) });
      }
    }
    return JSON.stringify(out);
  }

  // runtime/vars-runtime.js, with the scope of an OpenCollection action.
  function runActions(json) {
    const list = JSON.parse(json);
    const V = S.vars;
    exposeVariables([V.environment, V.runtime]);
    const errors = [];
    for (const a of list) {
      try {
        const value = evaluateExpression(a.expression);
        if (!a.name) continue;
        assertValidVariableName(a.name);
        const scope =
          { request: V.request, folder: V.folder, collection: V.collection, environment: V.environment, global: V.global }[a.scope] || V.runtime;
        setIn(scope, a.name, value);
      } catch (err) {
        errors.push({ name: a.name, message: (err && err.message !== undefined ? err.message : String(err)) });
      }
    }
    return JSON.stringify(errors);
  }

  return { init, track, mainState, fire, settle, result, runAssertions, runActions };
});
