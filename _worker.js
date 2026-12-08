/**
 * Cloudflare Pages Function · VLESS over WebSocket 自建出口
 *
 * 部署：Cloudflare Dashboard -> Workers & Pages -> Pages -> 上传 assets（把这个目录或 zip 拖进去）
 *      全选删除默认代码，粘贴本文件全部内容 -> Deploy
 *      Settings -> Variables and Secrets -> 添加 UUID (Plain text) -> Deploy
 *
 * 客户端：v2rayNG (Android) / Hiddify / v2rayNG-compatible 客户端
 * 传输：WebSocket + TLS，路径由 PATH 变量或 DEFAULT_PATH 决定
 *
 * 本文件由 scripts/build.mjs 自动生成，请勿手改；
 * 改动请编辑 lib/vless.js、lib/relay.js、src/worker.js 后重新构建。
 */
// ---- lib/vless.js ------------------------------------------------
/**
 * VLESS (version 0) 协议编解码。
 *
 * 纯函数实现，Node 与 Cloudflare Workers 两侧通用，不依赖任何运行时专有 API，
 * 因此可以在本地用 node --test 直接做协议级自检。
 *
 * 请求格式（客户端 -> 服务端）：
 *   0x00            version
 *   16 bytes        UUID
 *   1 byte          addon 长度 N
 *   N bytes         addon
 *   2 bytes         目标端口（大端）
 *   1 byte          地址类型：1=IPv4 2=域名 3=IPv6
 *   ...             地址（IPv4 为 4 字节；域名为 1 字节长度 + UTF-8；IPv6 为 16 字节）
 *   ...             负载 payload
 *
 * 响应格式（服务端 -> 客户端）：
 *   0x00            version
 *   1 byte          addon 长度
 *   N bytes         addon
 *   ...             负载 payload
 */

const VLESS_VERSION = 0;
const ADDR_IPV4 = 1;
const ADDR_DOMAIN = 2;
const ADDR_IPV6 = 3;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUUID(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function normalizeUUID(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function uuidToBytes(uuid) {
  const hex = normalizeUUID(uuid).replace(/-/g, '');
  if (hex.length !== 32 || /[^0-9a-f]/.test(hex)) throw new Error('invalid uuid: ' + uuid);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function bytesToUUID(bytes) {
  let h = '';
  for (let i = 0; i < 16; i++) h += bytes[i].toString(16).padStart(2, '0');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20, 32);
}

function bytesToIPv4(bytes) {
  return bytes[0] + '.' + bytes[1] + '.' + bytes[2] + '.' + bytes[3];
}

function bytesToIPv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1]);
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) { curStart = i; curLen = 0; }
      curLen++;
      if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestLen > 1) {
    const head = hex.slice(0, bestStart).join(':');
    const tail = hex.slice(bestStart + bestLen).join(':');
    return head + '::' + tail;
  }
  return hex.join(':');
}

function parseIPv6(str) {
  let s = String(str).trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  let v4 = null;
  if (s.indexOf('.') !== -1) {
    const idx = s.lastIndexOf(':');
    if (idx === -1) throw new Error('bad ipv6: ' + str);
    v4 = ipToBytes(s.slice(idx + 1), ADDR_IPV4);
    s = s.slice(0, idx + 1) + '0:0';
  }
  const halves = s.split('::');
  if (halves.length > 2) throw new Error('bad ipv6: ' + str);
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const check = (list) => list.forEach((g) => {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) throw new Error('bad ipv6 group: ' + g);
  });
  check(head);
  check(tail);
  const total = head.length + tail.length;
  if (halves.length === 2) {
    if (total > 7) throw new Error('bad ipv6: ' + str);
  } else if (total !== 8) {
    throw new Error('bad ipv6: ' + str);
  }
  const groups = head.map((g) => parseInt(g, 16));
  if (halves.length === 2) for (let i = 0; i < 8 - total; i++) groups.push(0);
  tail.forEach((g) => groups.push(parseInt(g, 16)));
  if (groups.length !== 8) throw new Error('bad ipv6: ' + str);
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    out[i * 2] = (groups[i] >> 8) & 0xff;
    out[i * 2 + 1] = groups[i] & 0xff;
  }
  if (v4) {
    out[12] = v4[0]; out[13] = v4[1]; out[14] = v4[2]; out[15] = v4[3];
  }
  return out;
}

function ipToBytes(address, type) {
  if (type === ADDR_IPV4) {
    const parts = String(address).split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new Error('bad ipv4: ' + address);
    }
    return new Uint8Array(parts);
  }
  if (type === ADDR_DOMAIN) return new TextEncoder().encode(String(address));
  if (type === ADDR_IPV6) return parseIPv6(address);
  throw new Error('bad address type: ' + type);
}

/** 构造一条 VLESS 请求（测试与自制客户端使用）。 */
function buildRequest(options) {
  const uuid = options.uuid;
  const address = options.address;
  const port = options.port;
  const addressType = options.addressType == null ? ADDR_DOMAIN : options.addressType;
  const addons = options.addons || new Uint8Array(0);
  const payload = options.payload || new Uint8Array(0);
  if (addons.length > 255) throw new Error('addons too long');
  const uuidBytes = uuidToBytes(uuid);
  const addrBytes = ipToBytes(address, addressType);
  const addrLen = addressType === ADDR_DOMAIN ? 1 + addrBytes.length : addrBytes.length;
  const headLen = 1 + 16 + 1 + addons.length + 2 + 1 + addrLen;
  const buf = new Uint8Array(headLen + payload.length);
  let p = 0;
  buf[p++] = VLESS_VERSION;
  buf.set(uuidBytes, p); p += 16;
  buf[p++] = addons.length;
  buf.set(addons, p); p += addons.length;
  buf[p++] = (port >> 8) & 0xff;
  buf[p++] = port & 0xff;
  buf[p++] = addressType;
  if (addressType === ADDR_DOMAIN) {
    buf[p++] = addrBytes.length;
    buf.set(addrBytes, p); p += addrBytes.length;
  } else {
    buf.set(addrBytes, p); p += addrBytes.length;
  }
  buf.set(payload, p);
  return buf;
}

/**
 * 解析 VLESS 请求头。
 * 返回 { complete:false } 表示数据还不够（等待后续 WebSocket 消息）。
 * 返回 { complete:true, uuid, port, address, addressType, payload } 表示解析成功。
 * 非法数据抛异常。
 */
function parseRequest(buffer) {
  const buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
  if (buf.length < 18) return { complete: false };
  if (buf[0] !== VLESS_VERSION) throw new Error('unsupported vless version: ' + buf[0]);
  const uuid = bytesToUUID(buf.subarray(1, 17));
  const addonLen = buf[17];
  const head = 18 + addonLen;
  if (buf.length < head + 3) return { complete: false };
  const port = (buf[head] << 8) | buf[head + 1];
  const addressType = buf[head + 2];
  let address;
  let addrLen;
  if (addressType === ADDR_IPV4) {
    if (buf.length < head + 3 + 4) return { complete: false };
    address = bytesToIPv4(buf.subarray(head + 3, head + 7));
    addrLen = 4;
  } else if (addressType === ADDR_DOMAIN) {
    if (buf.length < head + 4) return { complete: false };
    const len = buf[head + 3];
    if (buf.length < head + 4 + len) return { complete: false };
    address = new TextDecoder().decode(buf.subarray(head + 4, head + 4 + len));
    addrLen = 1 + len;
  } else if (addressType === ADDR_IPV6) {
    if (buf.length < head + 3 + 16) return { complete: false };
    address = bytesToIPv6(buf.subarray(head + 3, head + 19));
    addrLen = 16;
  } else {
    throw new Error('unsupported address type: ' + addressType);
  }
  const payloadStart = head + 3 + addrLen;
  return {
    complete: true,
    uuid,
    port,
    address,
    addressType,
    payload: buf.slice(payloadStart),
  };
}

/** 构造 VLESS 响应头（服务端 -> 客户端）。 */
function buildResponse(addons) {
  const extra = addons || new Uint8Array(0);
  if (extra.length > 255) throw new Error('addons too long');
  const buf = new Uint8Array(2 + extra.length);
  buf[0] = VLESS_VERSION;
  buf[1] = extra.length;
  buf.set(extra, 2);
  return buf;
}

// ---- lib/relay.js ------------------------------------------------
/**
 * WebSocket <-> TCP 中继（VLESS over WebSocket）。
 *
 * 本文件不直接依赖 cloudflare:sockets：connect 函数由调用方注入，
 * 因此同一份代码既能在 Worker 里跑，也能在 Node 测试里用真实 TCP 回环验证。
 */



function toUint8Array(data) {
  if (data == null) return new Uint8Array(0);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  return new Uint8Array(0);
}

function concat(a, b) {
  if (a.length === 0) return b.slice();
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * 创建一个 fetch handler。
 *
 * @param {object} options
 * @param {string} options.uuid          允许的客户端 UUID
 * @param {string} [options.path]        WebSocket 路径，默认 /vless
 * @param {Function} options.connect     ({hostname, port}) => { readable, writable }
 * @param {Function} [options.pairFactory] 返回 [client, server] 的 WebSocket 对
 */
function createHandler(options) {
  const opts = options || {};
  const expectedUUID = normalizeUUID(opts.uuid);
  const path = opts.path || '/vless';
  const connect = opts.connect;
  const makePair = opts.pairFactory || (() => new WebSocketPair());

  return async function handle(request) {
    let pathname = '/';
    try {
      pathname = new URL(request.url).pathname;
    } catch (e) {
      pathname = '/';
    }
    if (pathname !== path) {
      if (pathname === '/') {
        return { status: 200, body: 'OK: this Worker is running. WebSocket path: ' + path };
      }
      return { status: 404, body: 'Not Found' };
    }
    const headers = request.headers || { get: () => null };
    const upgrade = headers.get('Upgrade') || headers.get('upgrade') || '';
    if (String(upgrade).toLowerCase() !== 'websocket') {
      return { status: 400, body: 'Expected a WebSocket upgrade request' };
    }
    if (!isValidUUID(expectedUUID)) {
      return { status: 500, body: 'UUID is not configured. Set the UUID variable to a valid UUID.' };
    }
    if (typeof connect !== 'function') {
      return { status: 500, body: 'connect() is not available in this runtime.' };
    }

    const pair = makePair();
    const client = pair[0];
    const server = pair[1];
    if (server && typeof server.accept === 'function') server.accept();

    relay(server, expectedUUID, connect).catch(() => {
      try { server.close(); } catch (e) { /* ignore */ }
    });

    return { status: 101, ws: client };
  };
}

async function relay(ws, expectedUUID, connect) {
  let buffer = new Uint8Array(0);
  let writer = null;
  let started = false;
  // 串行写队列：保证多包到达 TCP 的顺序与到达 WebSocket 的顺序一致
  let chain = Promise.resolve();

  const close = (code, reason) => {
    try { ws.close(code, reason); } catch (e) { /* ignore */ }
  };

  const enqueue = (data) => {
    chain = chain.then(() => writer.write(data)).catch(() => { /* ignore */ });
  };

  ws.addEventListener('message', async (event) => {
    const chunk = toUint8Array(event.data);
    if (chunk.length === 0) return;

    if (!started) {
      buffer = concat(buffer, chunk);
      let req;
      try {
        req = parseRequest(buffer);
      } catch (err) {
        close(1002, 'invalid vless request');
        return;
      }
      if (!req.complete) return; // 头部还没收全，等下一条 WebSocket 消息

      if (normalizeUUID(req.uuid) !== expectedUUID) {
        close(1008, 'uuid mismatch');
        return;
      }
      started = true;
      buffer = new Uint8Array(0);

      let socket;
      try {
        socket = connect({ hostname: req.address, port: req.port });
      } catch (err) {
        close(1011, 'upstream connect failed');
        return;
      }
      if (!socket || !socket.writable || !socket.readable) {
        close(1011, 'upstream socket invalid');
        return;
      }

      try {
        writer = socket.writable.getWriter();
      } catch (err) {
        close(1011, 'upstream stream error');
        return;
      }

      // 首包先进写队列：保证它排在后续 WebSocket 消息之前，不会被插队
      if (req.payload.length > 0) enqueue(req.payload);

      // 响应头必须在任何上游数据之前发给客户端
      try { ws.send(buildResponse()); } catch (err) { /* 客户端可能已断开 */ }

      try {
        await writer.ready;
      } catch (err) {
        close(1011, 'upstream stream error');
        return;
      }

      try {
        socket.readable.pipeTo(new WritableStream({
          write(chunk) { ws.send(chunk); },
          close() { close(1000, 'upstream closed'); },
          abort() { close(1011, 'upstream aborted'); },
        })).catch(() => { /* ignore */ });
      } catch (err) { /* ignore */ }
      return;
    }

    if (writer) enqueue(chunk);
  });

  const teardown = () => {
    if (writer) {
      try { writer.close(); } catch (e) { /* ignore */ }
      writer = null;
    }
  };
  ws.addEventListener('close', teardown);
  ws.addEventListener('error', teardown);
}

// ---- src/worker.js -----------------------------------------------
import { connect } from 'cloudflare:sockets';


// 兜底值：优先使用 Cloudflare 控制台里配置的 UUID / PATH 变量；
// 若没有配置，把这里改成你自己的 UUID 也可以（构建脚本会覆盖这一行）。
const DEFAULT_UUID = 'REPLACE_ME';
const DEFAULT_PATH = '/vless';

export default {
  async fetch(request, env) {
    const uuid = (env && env.UUID) || DEFAULT_UUID;
    const path = (env && env.PATH) || DEFAULT_PATH;
    const url = new URL(request.url);
    if (url.pathname === '/') {
      const diag = 'connect(): ' + (typeof connect === 'function' ? 'ok' : 'unavailable')
        + ' | UUID: ' + (uuid && uuid !== 'REPLACE_ME' ? 'set' : 'missing')
        + ' | path: ' + path;
      return new Response('OK: this Worker is running. ' + diag, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    const handle = createHandler({ uuid, connect, path });
    const result = await handle(request);
    if (result.status === 101 && result.ws) {
      return new Response(null, { status: 101, webSocket: result.ws });
    }
    return new Response(result.body || '', {
      status: result.status,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
};
