/* ⚠️ AI 生成插件（AI-generated plugin）：本插件由 AI 辅助编写，仅供学习与自用，请自行评估风险。 */
/* MusicFree WebDAV 插件（读取内嵌标签歌词 / 专辑名）
 * 默认适用于 <歌曲名 - 歌手.扩展名> 的文件名格式，可通过变量 filenameFormat 切换为 <歌手 - 歌名>
 * 专辑名与歌词优先读取音频文件内嵌标签，其次同目录 .lrc，读取不到时建议再装一个音源来搜歌词
 * 全局 offset 填正数提前、负数推迟
 *
 * 基于 [https://gitee.com/maotoumao/MusicFreePlugins] 及 [https://gitee.com/mcck-tools/other/raw/master/musicfree/webdav.js] 修改
 *
 * V1.0.0 重构优化:
 * 1. 网络与缓存优化：
 *    - 切歌时 getMusicInfo / getLyric 并发请求去重（合并为单次 Range 请求）并缓存解析结果
 *    - 自适应 Range（默认首包 256KB，遇超大内嵌封面按需补拉至最多 4MB；APE 与尾部 moov 的 M4A 自动读文件尾）
 *    - 扫描目录时顺带索引 .lrc 旁挂文件，无 .lrc 时 0 次网络请求；401/403/404 不再重复回退重试；httpGetText 增加超时
 *    - ensureFileCache 并发锁，防止多 Tab 同时触发重复全库扫描
 *    - 歌单 / 专辑 / 排行榜路径页优先复用目录缓存，翻页不再重复扫描 WebDAV
 * 2. 标签解析修复与增强：
 *    - 修复 ID3v2 USLT 的 UTF-16 空终止符截断、encodingType=2(UTF-16BE)、扩展头跳过、ID3v2.2 及 TXXX(LYRICS) 兼容
 *    - 修复 ID3v2 + FLAC 容器回退逻辑；新增 Ogg 多页重组与 Opus(OpusTags) 支持
 *    - MP4 改为按 Atom 盒结构解析并支持尾部 moov；APE 支持从文件尾读取 APEv2 标签
 *    - 修复无 TextDecoder 环境下 4 字节 UTF-8（Emoji/扩展字）与 UTF-8 Base64 编码
 * 3. 歌词引擎修复与协议对齐：
 *    - 修复 QRC 绝对时间戳被重复叠加的问题，并保留 KRC/QRC 的单字持续时间及增强/行内 LRC 行尾结束时间
 *    - 缓存原始歌词文本，修改 globalOffset 立即生效；新增 LRU 缓存上限避免内存增长
 *    - 保留无时间轴的纯文本内嵌歌词；修复多时间戳复唱共享 words 引用、分组抖动误选译文、英文句被误判罗马音
 *    - 按 env.capabilities?.structuredLyric 决定是否生成 lines；歌词搜索改为并发取词并附带 rawLrcTxt
 * 4. 搜索 / 分页 / 协议与体验优化：
 *    - 搜索、歌单、专辑统一支持分页与 isEnd；预计算文件 mtime 与搜索别名展开
 *    - searchPath 路径规范化与多路径编号去重；splitArtists 补齐 / 分隔；支持免密匿名 WebDAV；重启续播不丢失文件大小
 */

"use strict";

const { createClient, AuthType } = require("webdav");
let axios = null;
try { axios = require("axios"); } catch (e) { axios = null; }
let CryptoJS = null;
try { CryptoJS = require("crypto-js"); } catch (e) { CryptoJS = null; }

const PLUGIN_NAME = "WebDAV(Tag)";
const CACHE_TTL = 60 * 60 * 1000;
const SCAN_CONCURRENCY = 8;
const SCAN_MIN_CONCURRENCY = 2;
const SCAN_MAX_CONCURRENCY = 32;
const PAGE_SIZE = 100;
const HEAD_INIT_BYTES = 65536;          // 首包读取 64KB（覆盖绝大多数 FLAC/OGG/MP3 歌词，切歌并发拉流更快）
const HEAD_MAX_BYTES = 4 * 1024 * 1024; // 遇超大内嵌封面时最多补拉至 4MB
const TAIL_BYTES = 262144;              // 尾部读取 256KB（APE / 尾部 moov 的 M4A）
const META_CACHE_LIMIT = 200;           // 原始标签/歌词缓存上限
const LYRIC_RESULT_CACHE_LIMIT = 100;   // 已处理歌词结果缓存上限
const HTTP_PRIMARY_TIMEOUT_MS = 7200;   // 主通道单次超时（避免 Alist/网盘冷 302 在 4.5s 被过早掐断）
const HTTP_FALLBACK_TIMEOUT_MS = 3500;  // 回退/重试超时
const HTTP_TOTAL_BUDGET_MS = 9200;      // 单次取词 HTTP 总时间预算（严格落在 MusicFree 10s 内）

let cachedData = createEmptyCache();

function createEmptyCache() {
  return {
    client: null,
    url: null,
    username: null,
    password: null,
    searchPath: null,
    searchPathList: ["/"],
    cacheFileList: null,
    lrcMap: null,           // Map<lowerPath, exactPath>
    lastFetchTime: 0,
    fetchPromise: null,
    sortedMode: null,
    treeCache: null,
    fileMetaMap: {},        // fullPath -> { ext, size, album }
    metaCache: new Map(),   // fullPath -> { album, rawLyric, sidecarChecked }
    metaInFlight: new Map(),// fullPath -> Promise
    lyricResultCache: new Map() // cacheKey -> processedLyric
  };
}

function lruSet(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function getUserVars() {
  if (typeof env === "undefined" || !env) return {};
  return env.getUserVariables ? (env.getUserVariables() || {}) : (env.userVariables || {});
}

function isStructuredLyricSupported() {
  return typeof env !== "undefined" && !!(env && env.capabilities && env.capabilities.structuredLyric === true);
}

function getFilenameFormat() {
  const userVars = getUserVars();
  const fmtRaw = String((userVars && userVars.filenameFormat) || "").trim().toLowerCase();
  return (fmtRaw === "2" || fmtRaw.indexOf("artist") === 0) ? "artist-title" : "title-artist";
}

function normalizeWebdavPath(p) {
  let s = String(p || "/").trim().replace(/\\/g, "/");
  if (!s) return "/";
  if (s.charAt(0) !== "/") s = "/" + s;
  s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1) s = s.replace(/\/+$/, "");
  return s;
}

/* ==================== 编码与文本工具 ==================== */

function toBase64(str) {
  const input = String(str == null ? "" : str);
  if (CryptoJS && CryptoJS.enc && CryptoJS.enc.Utf8 && CryptoJS.enc.Base64) {
    try {
      return CryptoJS.enc.Utf8.parse(input).toString(CryptoJS.enc.Base64);
    } catch (e) {}
  }

  // 纯 JS UTF-8 转字节数组（完整支持 4 字节代理对）
  const bytes = [];
  for (let i = 0; i < input.length; i++) {
    let cp = input.charCodeAt(i);
    if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        cp = 0x10000 + ((cp - 0xD800) << 10) + (next - 0xDC00);
        i++;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push((cp >> 6) | 0xC0, (cp & 0x3F) | 0x80);
    } else if (cp < 0x10000) {
      bytes.push((cp >> 12) | 0xE0, ((cp >> 6) & 0x3F) | 0x80, (cp & 0x3F) | 0x80);
    } else {
      bytes.push(
        (cp >> 18) | 0xF0,
        ((cp >> 12) & 0x3F) | 0x80,
        ((cp >> 6) & 0x3F) | 0x80,
        (cp & 0x3F) | 0x80
      );
    }
  }

  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += chars[(n >> 18) & 63];
    out += chars[(n >> 12) & 63];
    out += has1 ? chars[(n >> 6) & 63] : "=";
    out += has2 ? chars[n & 63] : "=";
  }
  return out;
}

function formatFileSize(bytes) {
  if (!bytes || isNaN(bytes) || bytes <= 0) return "未知大小";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let size = Number(bytes);
  while (size >= 1024 && i < units.length - 1) {
    size /= 1024;
    i++;
  }
  return size.toFixed(i === 0 ? 0 : 1) + " " + units[i];
}

function codesToString(codes) {
  if (!codes.length) return "";
  const CHUNK = 4096;
  if (codes.length <= CHUNK) return String.fromCharCode.apply(null, codes);
  let out = "";
  for (let i = 0; i < codes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, codes.slice(i, i + CHUNK));
  }
  return out;
}

function cleanDecodedString(str) {
  if (!str) return "";
  return str
    .replace(/^[\uFEFF\uFFFE]+/, "")
    .replace(/\0/g, "")
    .replace(/[\u0085\u2028\u2029\u200B]/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
}

function decodeUtf8Manual(slice) {
  const codes = [];
  for (let i = 0; i < slice.length;) {
    const b1 = slice[i++];
    if (b1 < 0x80) {
      codes.push(b1);
    } else if ((b1 & 0xE0) === 0xC0 && i < slice.length) {
      const b2 = slice[i++];
      codes.push(((b1 & 0x1F) << 6) | (b2 & 0x3F));
    } else if ((b1 & 0xF0) === 0xE0 && i + 1 < slice.length) {
      const b2 = slice[i++];
      const b3 = slice[i++];
      codes.push(((b1 & 0x0F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F));
    } else if ((b1 & 0xF8) === 0xF0 && i + 2 < slice.length) {
      const b2 = slice[i++];
      const b3 = slice[i++];
      const b4 = slice[i++];
      const cp = ((b1 & 0x07) << 18) | ((b2 & 0x3F) << 12) | ((b3 & 0x3F) << 6) | (b4 & 0x3F);
      if (cp >= 0x10000 && cp <= 0x10FFFF) {
        const off = cp - 0x10000;
        codes.push(0xD800 | (off >> 10), 0xDC00 | (off & 0x3FF));
      }
    }
  }
  return codesToString(codes);
}

function smartDecode(bytes, defaultEncoding) {
  if (!bytes || !bytes.length) return "";
  let enc = defaultEncoding || "utf-8";
  let start = 0;

  if (bytes.length >= 2) {
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
      enc = "utf-16le";
      start = 2;
    } else if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
      enc = "utf-16be";
      start = 2;
    } else if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
      enc = "utf-8";
      start = 3;
    }
  }

  const slice = start > 0 ? bytes.subarray(start) : bytes;
  if (!slice.length) return "";

  if (typeof TextDecoder !== "undefined") {
    if (enc === "latin1-or-gbk") {
      try {
        const u8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(slice);
        return cleanDecodedString(u8);
      } catch (e) {}
      try {
        const gbk = new TextDecoder("gbk", { fatal: false, ignoreBOM: true }).decode(slice);
        if (gbk.indexOf("\uFFFD") === -1) return cleanDecodedString(gbk);
      } catch (e) {}
      try {
        const latin = new TextDecoder("iso-8859-1", { fatal: false, ignoreBOM: true }).decode(slice);
        return cleanDecodedString(latin);
      } catch (e) {}
    } else {
      try {
        const decoded = new TextDecoder(enc, { fatal: false, ignoreBOM: true }).decode(slice);
        return cleanDecodedString(decoded);
      } catch (e) {}
    }
  }

  // 无 TextDecoder 时的纯 JS 降级解码
  let text = "";
  if (enc === "utf-16le") {
    const codes = [];
    for (let i = 0; i + 1 < slice.length; i += 2) {
      codes.push(slice[i] | (slice[i + 1] << 8));
    }
    text = codesToString(codes);
  } else if (enc === "utf-16be") {
    const codes = [];
    for (let i = 0; i + 1 < slice.length; i += 2) {
      codes.push((slice[i] << 8) | slice[i + 1]);
    }
    text = codesToString(codes);
  } else if (enc === "ascii" || enc === "iso-8859-1") {
    const codes = [];
    for (let i = 0; i < slice.length; i++) codes.push(slice[i]);
    text = codesToString(codes);
  } else {
    text = decodeUtf8Manual(slice);
  }

  return cleanDecodedString(text);
}

function readAscii(bytes, start, len) {
  let out = "";
  const end = Math.min(bytes.length, start + len);
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function formatMusicInfo(basename, format) {
  const fmt = format || getFilenameFormat();
  let name = basename || "";
  const slashIdx = name.lastIndexOf("/");
  if (slashIdx !== -1) name = name.slice(slashIdx + 1);
  const dotIndex = name.lastIndexOf(".");
  let ext = "";
  if (dotIndex !== -1) {
    ext = name.substring(dotIndex + 1).toUpperCase();
    name = name.substring(0, dotIndex);
  }

  name = name.replace(/(_hires|_lossless|\[hires\]|\[flac\])$/i, "").trim();

  let title = name;
  let artist = "未知作者";
  if (name.indexOf(" - ") !== -1) {
    const parts = name.split(" - ");
    if (fmt === "artist-title") {
      artist = parts[0].trim();
      title = parts.slice(1).join(" - ").trim();
    } else {
      title = parts[0].trim();
      artist = parts.slice(1).join(" - ").trim();
    }
  }

  return { title: title || "未知歌曲", artist: artist || "未知作者", ext: ext };
}

/* ==================== 音频标签二进制解析 ==================== */

function extractVorbisComments(bytes, view, startOffset, endOffset, result) {
  let p = startOffset;
  if (p + 4 > endOffset) return;
  const vendorLen = view.getUint32(p, true);
  p += 4 + vendorLen;
  if (p + 4 > endOffset) return;
  const count = view.getUint32(p, true);
  p += 4;
  for (let i = 0; i < count; i++) {
    if (p + 4 > endOffset) break;
    const cLen = view.getUint32(p, true);
    p += 4;
    if (p + cLen > endOffset) break;
    const c = smartDecode(bytes.subarray(p, p + cLen), "utf-8");
    p += cLen;
    if (!result.lyric && /^(lyrics|unsyncedlyrics|lyric)=/i.test(c)) {
      result.lyric = c.replace(/^(lyrics|unsyncedlyrics|lyric)=/i, "").trim();
    } else if (!result.album && /^album=/i.test(c)) {
      result.album = c.replace(/^album=/i, "").trim();
    }
  }
}

function readSynchsafe32(bytes, offset) {
  return ((bytes[offset] & 0x7F) << 21) |
    ((bytes[offset + 1] & 0x7F) << 14) |
    ((bytes[offset + 2] & 0x7F) << 7) |
    (bytes[offset + 3] & 0x7F);
}

function id3EncodingName(encodingType) {
  if (encodingType === 1) return "utf-16le";
  if (encodingType === 2) return "utf-16be";
  if (encodingType === 3) return "utf-8";
  return "latin1-or-gbk";
}

function skipId3NullTerminated(bytes, start, end, encodingType) {
  let p = start;
  if (encodingType === 1 || encodingType === 2) {
    while (p + 1 < end && !(bytes[p] === 0 && bytes[p + 1] === 0)) p += 2;
    return p + 2 <= end ? p + 2 : end;
  }
  while (p < end && bytes[p] !== 0) p++;
  return p + 1 <= end ? p + 1 : end;
}

function parseId3v2(bytes, view, result) {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return;
  const id3Version = bytes[3];
  const flags = bytes[5];
  const tagSize = readSynchsafe32(bytes, 6);
  const fullTagEnd = 10 + tagSize;
  const tagEnd = Math.min(bytes.length, fullTagEnd);

  let offset = 10;
  // 跳过 ID3v2 Extended Header
  if (flags & 0x40) {
    if (offset + 4 <= tagEnd) {
      if (id3Version === 4) {
        const extSize = readSynchsafe32(bytes, offset);
        if (extSize >= 6) offset += extSize;
      } else if (id3Version === 3) {
        const extSize = view.getUint32(offset, false);
        offset += 4 + extSize;
      }
    }
  }

  let txxxLyric = null;

  if (id3Version === 2) {
    // ID3v2.2：3 字节帧 ID + 3 字节长度
    while (offset + 6 <= tagEnd) {
      const frameID = readAscii(bytes, offset, 3);
      if (!/^[A-Z0-9]{3}$/.test(frameID)) break;
      const frameSize = (bytes[offset + 3] << 16) | (bytes[offset + 4] << 8) | bytes[offset + 5];
      offset += 6;
      if (frameSize <= 0 || offset + frameSize > tagEnd) {
        if (offset + frameSize > bytes.length && !result.lyric) {
          result.needMoreHeadBytes = Math.min(HEAD_MAX_BYTES, Math.max(fullTagEnd, offset + frameSize));
        }
        break;
      }
      const frameEnd = offset + frameSize;
      if (frameID === "TAL" && !result.album) {
        const enc = id3EncodingName(bytes[offset]);
        result.album = smartDecode(bytes.subarray(offset + 1, frameEnd), enc);
      } else if (frameID === "ULT" && !result.lyric && frameSize > 4) {
        const encType = bytes[offset];
        const p = skipId3NullTerminated(bytes, offset + 4, frameEnd, encType);
        if (p < frameEnd) result.lyric = smartDecode(bytes.subarray(p, frameEnd), id3EncodingName(encType));
      }
      offset = frameEnd;
    }
  } else {
    // ID3v2.3 / ID3v2.4
    while (offset + 10 <= tagEnd) {
      const frameID = readAscii(bytes, offset, 4);
      if (!/^[A-Z0-9]{4}$/.test(frameID)) break;

      let frameSize = (id3Version === 4)
        ? readSynchsafe32(bytes, offset + 4)
        : view.getUint32(offset + 4, false);
      const frameFlags2 = bytes[offset + 9];

      offset += 10;
      if (frameSize <= 0) break;
      if (offset + frameSize > tagEnd) {
        if (offset + frameSize > bytes.length && !result.lyric) {
          result.needMoreHeadBytes = Math.min(HEAD_MAX_BYTES, Math.max(fullTagEnd, offset + frameSize));
        }
        break;
      }

      let payloadStart = offset;
      const frameEnd = offset + frameSize;
      // ID3v2.4 Data Length Indicator (bit 0 of second flag byte)
      if (id3Version === 4 && (frameFlags2 & 0x01) && payloadStart + 4 <= frameEnd) {
        payloadStart += 4;
      }

      if (payloadStart < frameEnd) {
        if (frameID === "TALB" && !result.album) {
          const encType = bytes[payloadStart];
          result.album = smartDecode(bytes.subarray(payloadStart + 1, frameEnd), id3EncodingName(encType));
        } else if (frameID === "USLT" && !result.lyric && payloadStart + 4 <= frameEnd) {
          const encType = bytes[payloadStart];
          const p = skipId3NullTerminated(bytes, payloadStart + 4, frameEnd, encType);
          if (p < frameEnd) {
            result.lyric = smartDecode(bytes.subarray(p, frameEnd), id3EncodingName(encType));
          }
        } else if (frameID === "TXXX" && !result.lyric && !txxxLyric && payloadStart + 1 < frameEnd) {
          const encType = bytes[payloadStart];
          const encName = id3EncodingName(encType);
          const valStart = skipId3NullTerminated(bytes, payloadStart + 1, frameEnd, encType);
          const descEnd = (encType === 1 || encType === 2) ? Math.max(payloadStart + 1, valStart - 2) : Math.max(payloadStart + 1, valStart - 1);
          const desc = smartDecode(bytes.subarray(payloadStart + 1, descEnd), encName);
          if (/^(lyrics|unsyncedlyrics|lyric)$/i.test(desc) && valStart < frameEnd) {
            txxxLyric = smartDecode(bytes.subarray(valStart, frameEnd), encName);
          }
        }
      }
      offset = frameEnd;
    }
  }

  if (!result.lyric && txxxLyric) result.lyric = txxxLyric;
  if (!result.lyric && fullTagEnd > bytes.length) {
    result.needMoreHeadBytes = Math.min(HEAD_MAX_BYTES, fullTagEnd);
  }
}

function parseFlacBlocks(bytes, view, flacPos, result) {
  let offset = flacPos + 4;
  while (offset + 4 <= bytes.length) {
    const isLast = (bytes[offset] & 0x80) !== 0;
    const type = bytes[offset] & 0x7F;
    const len = (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    offset += 4;
    if (offset + len > bytes.length) {
      if (!result.lyric) {
        result.needMoreHeadBytes = Math.min(HEAD_MAX_BYTES, offset + len + 65536);
      }
      break;
    }
    if (type === 4) {
      extractVorbisComments(bytes, view, offset, offset + len, result);
    }
    offset += len;
    if (isLast) break;
  }
}

// Ogg（支持 Vorbis 与 Opus，按 OggS 分页重组跨页 Comment 包；支持在超大封面截断前提前提取歌词）
function parseOggPackets(bytes, view, result) {
  let pos = 0;
  const packets = [];
  let curChunks = [];
  let curLen = 0;
  let truncated = false;

  function flushPacket() {
    const pkt = new Uint8Array(curLen);
    let off = 0;
    for (let ci = 0; ci < curChunks.length; ci++) {
      pkt.set(curChunks[ci], off);
      off += curChunks[ci].length;
    }
    packets.push(pkt);
    curChunks = [];
    curLen = 0;
  }

  while (pos + 27 <= bytes.length && packets.length < 2) {
    if (bytes[pos] !== 0x4F || bytes[pos + 1] !== 0x67 || bytes[pos + 2] !== 0x67 || bytes[pos + 3] !== 0x53) break;
    const numSegs = bytes[pos + 26];
    const headerLen = 27 + numSegs;
    if (pos + headerLen > bytes.length) { truncated = true; break; }
    let payloadPos = pos + headerLen;
    let pagePayloadLen = 0;
    for (let s = 0; s < numSegs; s++) pagePayloadLen += bytes[pos + 27 + s];

    if (payloadPos + pagePayloadLen > bytes.length) {
      // 页尾部被 Range 截断时，仍收集已拿到的前缀字节，以便先提取排在封面之前的 LYRICS / ALBUM
      if (payloadPos < bytes.length) {
        const avail = bytes.subarray(payloadPos, bytes.length);
        curChunks.push(avail);
        curLen += avail.length;
      }
      truncated = true;
      break;
    }

    for (let s = 0; s < numSegs; s++) {
      const segLen = bytes[pos + 27 + s];
      if (segLen > 0) {
        curChunks.push(bytes.subarray(payloadPos, payloadPos + segLen));
        curLen += segLen;
        payloadPos += segLen;
      }
      if (segLen < 255) {
        flushPacket();
        if (packets.length >= 2) break;
      }
    }
    pos = pos + headerLen + pagePayloadLen;
  }

  // 若第 2 个包（Comment 包）因尾部超大内嵌封面而未完整结束，也先把已收到的前缀拼起来尝试解析
  if (packets.length === 1 && curLen > 8) {
    flushPacket();
    truncated = true;
  }

  if (packets.length >= 2) {
    const pkt = packets[1];
    const pktView = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    // Ogg Vorbis: 0x03 + "vorbis"
    if (pkt.length > 7 && pkt[0] === 0x03 && readAscii(pkt, 1, 6) === "vorbis") {
      extractVorbisComments(pkt, pktView, 7, pkt.length, result);
      if (result.lyric) return;
    } else if (pkt.length > 8 && readAscii(pkt, 0, 8) === "OpusTags") {
      // Ogg Opus: "OpusTags"
      extractVorbisComments(pkt, pktView, 8, pkt.length, result);
      if (result.lyric) return;
    }
  }

  if (truncated && !result.lyric) {
    result.needMoreHeadBytes = Math.min(HEAD_MAX_BYTES, Math.max(bytes.length * 4, 1048576));
  }
}

// MP4 / M4A：按 Atom 盒树解析 moov -> udta -> meta -> ilst -> ©lyr / ©alb
function parseMp4Ilst(bytes, view, start, end, result) {
  let pos = start;
  while (pos + 8 <= end) {
    const size = view.getUint32(pos, false);
    if (size < 8 || pos + size > end) break;
    const isLyr = bytes[pos + 4] === 0xA9 && bytes[pos + 5] === 0x6C && bytes[pos + 6] === 0x79 && bytes[pos + 7] === 0x72;
    const isAlb = bytes[pos + 4] === 0xA9 && bytes[pos + 5] === 0x61 && bytes[pos + 6] === 0x6C && bytes[pos + 7] === 0x62;
    if ((isLyr && !result.lyric) || (isAlb && !result.album)) {
      let child = pos + 8;
      const itemEnd = pos + size;
      while (child + 8 <= itemEnd) {
        const cSize = view.getUint32(child, false);
        if (cSize < 8 || child + cSize > itemEnd) break;
        if (readAscii(bytes, child + 4, 4) === "data" && cSize > 16) {
          const val = smartDecode(bytes.subarray(child + 16, child + cSize), "utf-8");
          if (isLyr && !result.lyric) result.lyric = val;
          else if (isAlb && !result.album) result.album = val;
        }
        child += cSize;
      }
    }
    pos += size;
  }
}

function parseMp4Containers(bytes, view, start, end, result, depth) {
  if (depth > 6) return;
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = readAscii(bytes, pos + 4, 4);
    let headerLen = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const hi = view.getUint32(pos + 8, false);
      const lo = view.getUint32(pos + 12, false);
      size = hi * 4294967296 + lo;
      headerLen = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerLen) break;
    const boxEnd = pos + size;
    if (boxEnd > end) {
      if (type === "moov" && !result.lyric) {
        if (boxEnd <= HEAD_MAX_BYTES) result.needMoreHeadBytes = Math.min(HEAD_MAX_BYTES, boxEnd);
        else result.needTail = true;
      }
      break;
    }
    if (type === "ilst") {
      parseMp4Ilst(bytes, view, pos + headerLen, boxEnd, result);
    } else if (type === "meta") {
      // meta 是 FullBox，前 4 字节为 version + flags
      if (pos + headerLen + 4 < boxEnd) {
        parseMp4Containers(bytes, view, pos + headerLen + 4, boxEnd, result, depth + 1);
      }
    } else if (type === "moov" || type === "udta") {
      parseMp4Containers(bytes, view, pos + headerLen, boxEnd, result, depth + 1);
    }
    pos = boxEnd;
  }
}

function parseMp4Head(bytes, view, result) {
  let pos = 0;
  let sawMoov = false;
  let sawMdat = false;
  while (pos + 8 <= bytes.length) {
    let size = view.getUint32(pos, false);
    const type = readAscii(bytes, pos + 4, 4);
    let headerLen = 8;
    if (size === 1) {
      if (pos + 16 > bytes.length) break;
      const hi = view.getUint32(pos + 8, false);
      const lo = view.getUint32(pos + 12, false);
      size = hi * 4294967296 + lo;
      headerLen = 16;
    } else if (size === 0) {
      size = bytes.length - pos;
    }
    if (size < headerLen) break;
    if (type === "moov") {
      sawMoov = true;
      if (pos + size <= bytes.length) {
        parseMp4Containers(bytes, view, pos + headerLen, pos + size, result, 1);
      } else if (pos + size <= HEAD_MAX_BYTES) {
        result.needMoreHeadBytes = Math.min(HEAD_MAX_BYTES, pos + size);
      } else {
        result.needTail = true;
      }
      break;
    }
    if (type === "mdat") {
      sawMdat = true;
      if (pos + size > bytes.length) break;
    }
    pos += size;
  }
  if (!sawMoov && sawMdat) result.needTail = true;
}

// 尾部缓冲区中的 MP4 ilst 扫描（针对 moov 在文件末尾的 M4A）
function parseMp4Tail(bytes, view, result) {
  for (let i = 4; i + 8 <= bytes.length; i++) {
    if (bytes[i] === 0x69 && bytes[i + 1] === 0x6C && bytes[i + 2] === 0x73 && bytes[i + 3] === 0x74) {
      const size = view.getUint32(i - 4, false);
      if (size >= 16 && (i - 4) + size <= bytes.length) {
        parseMp4Ilst(bytes, view, i + 4, (i - 4) + size, result);
        if (result.lyric && result.album) return;
      }
    }
  }
}

// APEv2 标签解析（支持位于头部或尾部）
function parseApeTag(bytes, view, result) {
  // 扫描所有 APETAGEX 标志（APEv2 footer 位于末尾，header 位于 items 前）
  for (let pos = bytes.length - 32; pos >= 0; pos--) {
    if (bytes[pos] === 0x41 && bytes[pos + 1] === 0x50 && bytes[pos + 2] === 0x45 &&
        bytes[pos + 3] === 0x54 && bytes[pos + 4] === 0x41 && bytes[pos + 5] === 0x47 &&
        bytes[pos + 6] === 0x45 && bytes[pos + 7] === 0x58) {
      const tagSize = view.getUint32(pos + 12, true); // 含 footer，不含 header
      const itemCount = view.getUint32(pos + 16, true);
      const flags = view.getUint32(pos + 20, true);
      const isHeader = (flags & 0x20000000) !== 0;

      let itemStart, itemEnd;
      if (isHeader) {
        itemStart = pos + 32;
        itemEnd = Math.min(bytes.length, pos + 32 + Math.max(0, tagSize - 32));
      } else {
        itemEnd = pos;
        itemStart = pos + 32 - tagSize;
        if (itemStart < 0) continue;
      }

      let p = itemStart;
      for (let k = 0; k < itemCount && p + 8 <= itemEnd; k++) {
        const valLen = view.getUint32(p, true);
        p += 8;
        let keyEnd = p;
        while (keyEnd < itemEnd && bytes[keyEnd] !== 0) keyEnd++;
        if (keyEnd >= itemEnd) break;
        const key = readAscii(bytes, p, keyEnd - p).toLowerCase();
        p = keyEnd + 1;
        if (p + valLen > itemEnd) break;
        if (!result.lyric && (key === "lyrics" || key === "unsyncedlyrics" || key === "lyric")) {
          result.lyric = smartDecode(bytes.subarray(p, p + valLen), "utf-8");
        } else if (!result.album && key === "album") {
          result.album = smartDecode(bytes.subarray(p, p + valLen), "utf-8");
        }
        p += valLen;
      }
      if (result.lyric || result.album) return;
    }
  }
}

function parseEmbeddedMetadata(arrayBuffer) {
  const result = { lyric: null, album: null, needMoreHeadBytes: 0, needTail: false };
  try {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    if (bytes.length < 12) return result;

    // 1. FLAC（兼容「ID3v2 头 + FLAC」不规范容器）
    let flacPos = -1;
    let hasId3Prefix = false;
    if (readAscii(bytes, 0, 4) === "fLaC") {
      flacPos = 0;
    } else if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      hasId3Prefix = true;
      const tagSize = readSynchsafe32(bytes, 6);
      let pos = 10 + tagSize;
      if (bytes[5] & 0x10) pos += 10;
      if (pos + 4 <= bytes.length && readAscii(bytes, pos, 4) === "fLaC") {
        flacPos = pos;
      }
    }

    if (flacPos >= 0) {
      parseFlacBlocks(bytes, view, flacPos, result);
      // 若为 ID3v2 + FLAC 且 FLAC 未提供完整信息，再从前面的 ID3v2 补齐
      if (hasId3Prefix && (!result.lyric || !result.album)) {
        parseId3v2(bytes.subarray(0, flacPos), new DataView(bytes.buffer, bytes.byteOffset, flacPos), result);
      }
      return result;
    }

    // 2. Ogg (Vorbis / Opus)
    if (readAscii(bytes, 0, 4) === "OggS") {
      parseOggPackets(bytes, view, result);
      return result;
    }

    // 3. MP3 / ID3v2
    if (hasId3Prefix) {
      parseId3v2(bytes, view, result);
      return result;
    }

    // 4. MP4 / M4A
    if (readAscii(bytes, 4, 4) === "ftyp") {
      parseMp4Head(bytes, view, result);
      return result;
    }

    // 5. APE (Monkey's Audio 开头为 "MAC "，标签位于文件末尾)
    if (readAscii(bytes, 0, 4) === "MAC ") {
      result.needTail = true;
      return result;
    }

    // 6. 头部直接是 APETAGEX 的少数文件
    if (readAscii(bytes, 0, 8) === "APETAGEX") {
      parseApeTag(bytes, view, result);
      return result;
    }
  } catch (e) {
    console.log("[WebDAV Meta] 解析异常:", e);
  }
  return result;
}

function parseTailMetadata(arrayBuffer, existingResult) {
  const result = existingResult || { lyric: null, album: null };
  try {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    if (bytes.length < 32) return result;
    parseApeTag(bytes, view, result);
    if (!result.lyric || !result.album) {
      parseMp4Tail(bytes, view, result);
    }
  } catch (e) {
    console.log("[WebDAV Meta] 尾部解析异常:", e);
  }
  return result;
}

/* ==================== 歌词解析引擎 ==================== */

const RE_KANA = /[\u3040-\u309F\u30A0-\u30FF]/;
const RE_HAN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const RE_HANGUL = /[\uAC00-\uD7AF\u1100-\u11FF]/;

function lyricPad2(n) {
  return n < 10 ? "0" + n : "" + n;
}

function msToLrcTag(ms) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const total = Math.round(ms);
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const cs = Math.floor((total % 1000) / 10);
  return "[" + lyricPad2(m) + ":" + lyricPad2(s) + "." + lyricPad2(cs) + "]";
}

function parseTimeParts(min, sec) {
  const mi = parseInt(min, 10) || 0;
  const se = parseFloat(sec) || 0;
  return Math.round((mi * 60 + se) * 1000);
}

// 越大越像原文；纯拉丁/数字更像译文
function textScore(text) {
  if (!text) return 0;
  if (RE_KANA.test(text)) return 4;
  if (RE_HANGUL.test(text)) return 3;
  if (RE_HAN.test(text)) return 3;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) && c > 32) {
      other++;
    }
  }
  return other === 0 ? 1 : 2;
}

// 判断是否像罗马音/拼音行（LDDC 写出的罗马音是小写字母+空格/连字符/撇号）
function isLikelyRomaji(t) {
  const x = (t || "").trim();
  if (!x) return false;
  if (!/[a-z]/.test(x)) return false;
  return /^[a-z][a-z\s'’\-]*$/.test(x);
}

// 增强型 LRC：文字在标签之后，如 <00:01.00>你<00:01.50>好<00:02.00>
function parseEnhancedWords(content, lineStartMs) {
  const re = /<(\d{1,3}):(\d{1,2}(?:\.\d+)?)>/g;
  const cuts = [];
  let m;
  while ((m = re.exec(content)) !== null) {
    cuts.push({ index: m.index, len: m[0].length, ms: parseTimeParts(m[1], m[2]) });
  }
  if (!cuts.length) return null;
  const segs = [];
  const pre = content.slice(0, cuts[0].index);
  let tailEndMs = null;

  for (let i = 0; i < cuts.length; i++) {
    const startText = cuts[i].index + cuts[i].len;
    const endText = (i + 1 < cuts.length) ? cuts[i + 1].index : content.length;
    segs.push({ ms: cuts[i].ms, dur: 0, text: content.slice(startText, endText) });
  }
  if (pre) {
    if (segs.length) segs[0].text = pre + segs[0].text;
    else segs.push({ ms: lineStartMs, dur: 0, text: pre });
  }
  while (segs.length && segs[segs.length - 1].text === "") {
    const popped = segs.pop();
    if (tailEndMs == null) tailEndMs = popped.ms;
  }
  if (!segs.length) return null;
  return { words: segs, end: tailEndMs };
}

// KRC：文字在标签之后，如 <0,300,0>你<300,500,0>好（偏移相对行首，保留 dur）
function parseKrcWords(content, lineStartMs) {
  const re = /<(\d+),(\d+),(\d+)>/g;
  const cuts = [];
  let m;
  while ((m = re.exec(content)) !== null) {
    cuts.push({
      index: m.index,
      len: m[0].length,
      offset: parseInt(m[1], 10) || 0,
      dur: parseInt(m[2], 10) || 0
    });
  }
  if (!cuts.length) return null;
  const segs = [];
  const pre = content.slice(0, cuts[0].index);
  for (let i = 0; i < cuts.length; i++) {
    const startText = cuts[i].index + cuts[i].len;
    const endText = (i + 1 < cuts.length) ? cuts[i + 1].index : content.length;
    segs.push({ ms: lineStartMs + cuts[i].offset, dur: cuts[i].dur, text: content.slice(startText, endText) });
  }
  if (pre) {
    if (segs.length) segs[0].text = pre + segs[0].text;
    else segs.push({ ms: lineStartMs, dur: 0, text: pre });
  }
  while (segs.length && segs[segs.length - 1].text === "") segs.pop();
  return segs.length ? segs : null;
}

// QRC：文字在标签之前，如 你(12340,300)好(12640,500) 或相对偏移 你(0,300)好(300,500)
function parseQrcWords(content, lineStartMs) {
  const re = /\((\d+),(\d+)\)/g;
  const cuts = [];
  let m;
  while ((m = re.exec(content)) !== null) {
    cuts.push({
      index: m.index,
      len: m[0].length,
      val: parseInt(m[1], 10) || 0,
      dur: parseInt(m[2], 10) || 0
    });
  }
  if (!cuts.length) return null;

  // 标准 QQ 音乐 QRC 中 (start,dur) 的 start 为绝对毫秒；少数工具导出为相对行首偏移，自动判定
  const isAbsolute = lineStartMs > 0 && cuts[0].val >= Math.max(0, lineStartMs - 50);

  const segs = [];
  let prevEnd = 0;
  for (let i = 0; i < cuts.length; i++) {
    const txt = content.slice(prevEnd, cuts[i].index);
    const ms = isAbsolute ? cuts[i].val : (lineStartMs + cuts[i].val);
    segs.push({ ms: ms, dur: cuts[i].dur, text: txt });
    prevEnd = cuts[i].index + cuts[i].len;
  }
  const tail = content.slice(prevEnd);
  if (tail) {
    if (segs.length) segs[segs.length - 1].text += tail;
    else segs.push({ ms: lineStartMs, dur: 0, text: tail });
  }
  while (segs.length && segs[0].text === "") segs.shift();
  return segs.length ? segs : null;
}

function cleanLyricText(t) {
  if (!t) return "";
  return t
    .replace(/<\d{1,3}:\d{1,2}(?:\.\d+)?>/g, "")
    .replace(/<\d+,\d+,\d+>/g, "")
    .replace(/\(\d+,\d+\)/g, "")
    .replace(/\[\d{1,3}:\d{1,2}(?:\.\d+)?\]/g, "")
    .trim();
}

function cloneShiftedWords(words, deltaMs) {
  if (!words) return null;
  return words.map(function (w) {
    return { ms: w.ms + deltaMs, dur: w.dur || 0, text: w.text };
  });
}

// 解析一行，返回 [{ms, text, words, end}] 或 null
function parseLyricLine(line) {
  // KRC / QRC 行头 [startMs,durMs]
  let m = line.match(/^\[(\d+),(\d+)\]([\s\S]*)$/);
  if (m) {
    const startMs = parseInt(m[1], 10);
    const durMs = parseInt(m[2], 10);
    const rest = m[3];
    let words = null;
    let text = "";
    if (/<\d+,\d+,\d+>/.test(rest)) {
      words = parseKrcWords(rest, startMs);
      text = words ? words.map(function (w) { return w.text; }).join("") : cleanLyricText(rest);
    } else if (/\(\d+,\d+\)/.test(rest)) {
      words = parseQrcWords(rest, startMs);
      text = words ? words.map(function (w) { return w.text; }).join("") : cleanLyricText(rest);
    } else {
      text = cleanLyricText(rest);
    }
    if (!text && !words) return null;
    return [{ ms: startMs, text: text || "", words: words, end: durMs > 0 ? startMs + durMs : null }];
  }

  // 收集本行所有 [mm:ss.xx] 时间标签及其位置
  const tagRe = /\[(\d{1,3}):(\d{1,2}(?:\.\d+)?)\]/g;
  const tags = [];
  let tm;
  while ((tm = tagRe.exec(line)) !== null) {
    tags.push({ index: tm.index, len: tm[0].length, ms: parseTimeParts(tm[1], tm[2]) });
  }

  if (!tags.length) {
    // 没有方括号时间，但可能是整行 <mm:ss> 逐字
    if (/<\d{1,3}:\d{1,2}(?:\.\d+)?>/.test(line)) {
      const enh0 = parseEnhancedWords(line, 0);
      if (enh0 && enh0.words && enh0.words.length) {
        const txt0 = enh0.words.map(function (w) { return w.text; }).join("");
        if (txt0) return [{ ms: enh0.words[0].ms, text: txt0, words: enh0.words, end: enh0.end }];
      }
    }
    return null;
  }

  // 判断是否为“行内逐字”：[00:00.00]桃[00:00.04]花…[00:00.80]
  let inline = false;
  for (let i = 1; i < tags.length; i++) {
    const between = line.slice(tags[i - 1].index + tags[i - 1].len, tags[i].index);
    if (between !== "" && between.trim() !== "") { inline = true; break; }
  }

  if (inline) {
    const segs = [];
    let tailEndMs = null;
    for (let i = 0; i < tags.length; i++) {
      const startText = tags[i].index + tags[i].len;
      const endText = (i + 1 < tags.length) ? tags[i + 1].index : line.length;
      const txt = line.slice(startText, endText).replace(/<\d{1,3}:\d{1,2}(?:\.\d+)?>/g, "");
      if (txt === "") {
        if (i === tags.length - 1 && segs.length) tailEndMs = tags[i].ms;
        continue;
      }
      segs.push({ ms: tags[i].ms, dur: 0, text: txt });
    }
    if (!segs.length) return null;
    const text = segs.map(function (x) { return x.text; }).join("");
    if (!text.trim()) return null;
    return [{
      ms: segs[0].ms,
      text: text,
      words: segs.length > 1 ? segs : null,
      end: tailEndMs != null && tailEndMs >= segs[0].ms ? tailEndMs : null
    }];
  }

  // 行首连续多个标签 => 同一句在多个时间点重复
  const starts = tags.map(function (t) { return t.ms; });
  const last = tags[tags.length - 1];
  const rest = line.slice(last.index + last.len);
  let words = null;
  let enhEnd = null;
  if (/<\d{1,3}:\d{1,2}(?:\.\d+)?>/.test(rest)) {
    const enh = parseEnhancedWords(rest, starts[0]);
    if (enh) {
      words = enh.words;
      enhEnd = enh.end;
    }
  }
  const text = words ? words.map(function (w) { return w.text; }).join("") : cleanLyricText(rest);
  if (!text) return null;

  const parts = [];
  for (let i = 0; i < starts.length; i++) {
    const delta = starts[i] - starts[0];
    const clonedWords = words ? (i === 0 ? words : cloneShiftedWords(words, delta)) : null;
    const partEnd = (enhEnd != null && enhEnd >= starts[0]) ? (enhEnd + delta) : null;
    parts.push({ ms: starts[i], text: text, words: clonedWords, end: partEnd });
  }
  return parts;
}

function buildFragments(rec) {
  const ws = rec.words;
  if (!ws || !ws.length || ws.length > 300) return null;
  const frags = [];
  let prev = -1;
  const hasLineEnd = rec.end != null && isFinite(rec.end) && rec.end >= rec.adj;

  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (typeof w.text !== "string") return null;
    let st = Math.round(w.adj);
    if (!isFinite(st)) return null;
    if (st < rec.adj) st = rec.adj;
    if (hasLineEnd && st > rec.end) st = rec.end;
    if (st < prev) {
      // 容忍微小时间抖动（<=50ms），避免因源歌词个别字微倒退导致整行丧失逐字高亮
      if (prev - st <= 50) st = prev;
      else return null;
    }
    prev = st;
    frags.push({ start: st, text: w.text, _dur: w.dur || 0 });
  }

  for (let i = 0; i < frags.length; i++) {
    const f = frags[i];
    const nextStart = (i + 1 < frags.length) ? frags[i + 1].start : null;
    let fEnd = null;
    if (f._dur > 0) {
      fEnd = f.start + Math.round(f._dur);
      if (nextStart != null && fEnd > nextStart) fEnd = nextStart;
      if (hasLineEnd && fEnd > rec.end) fEnd = rec.end;
    } else if (nextStart != null && nextStart >= f.start) {
      fEnd = nextStart;
    } else if (hasLineEnd && rec.end >= f.start) {
      fEnd = rec.end;
    }
    delete f._dur;
    if (fEnd != null && fEnd >= f.start) f.end = fEnd;
  }
  return frags;
}

// ---------- 竖排 / 单字行歌词重排 ----------
function tokenLen(text) {
  let n = 0;
  for (const ch of (text || "")) n++;
  return n;
}
function isCompactToken(text) {
  const s = (text || "").trim();
  if (!s) return false;
  return tokenLen(s) <= 1;
}
function isLatinFragment(text) {
  const s = (text || "").trim();
  if (!s) return false;
  if (tokenLen(s) > 18) return false;
  if (/[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/.test(s)) return false;
  return /[A-Za-z]/.test(s);
}

function reconstructVerticalLines(records) {
  if (!records || records.length < 4) return records;
  const out = [];
  const MAX_CHARS = 20;
  const MAX_GAP = 6000;
  let i = 0;

  while (i < records.length) {
    if (!isCompactToken(records[i].text)) {
      out.push(records[i]);
      i++;
      continue;
    }
    const frags = [];
    let curText = "";
    let curLen = 0;
    let lastAdj = null;
    let compactCount = 0;
    let j = i;

    while (j < records.length) {
      const rec = records[j];
      const compact = isCompactToken(rec.text);
      const latin = compactCount >= 2 && isLatinFragment(rec.text);
      if (!compact && !latin) break;
      if (lastAdj !== null && rec.adj - lastAdj > MAX_GAP) break;
      const n = tokenLen(rec.text);
      if (frags.length > 0 && curLen + n > MAX_CHARS) break;
      frags.push({ ms: rec.ms, adj: rec.adj, dur: 0, text: rec.text });
      curText += rec.text;
      curLen += n;
      lastAdj = rec.adj;
      if (compact) compactCount++;
      j++;
    }

    if (compactCount >= 4 && frags.length >= compactCount) {
      out.push({ ms: frags[0].ms, adj: frags[0].adj, ridx: records[i].ridx, text: curText, words: frags, end: null });
      i = j;
    } else {
      out.push(records[i]);
      i++;
    }
  }
  return out.length ? out : records;
}

function stripLrcMetaLines(text) {
  return text.split("\n").filter(function (l) {
    const t = l.trim();
    if (!t) return false;
    return !/^\[(ti|ar|al|by|tool|hash|re|ve|length|kana|language|offset|id|au|sign|total|qq)\s*[:：]/i.test(t);
  }).join("\n").trim();
}

function stripLrcTimestamps(rawLrc) {
  if (!rawLrc) return "";
  return rawLrc
    .replace(/\[\d{1,3}:\d{1,2}(?:\.\d+)?\]/g, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function processLyric(raw, userOffsetSetting, includeStructured) {
  if (!raw) return { rawLrc: "" };
  const wantStructured = (includeStructured !== undefined) ? !!includeStructured : isStructuredLyricSupported();

  const text = String(raw)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u0085\u2028\u2029\u200B]/g, "")
    .replace(/<br\s*\/?>/gi, "")
    .replace(/\u00A0/g, " ");

  let baseOffset = 0;
  const offM = text.match(/\[offset\s*:\s*([+-]?\d+)\]/i);
  if (offM) baseOffset = parseInt(offM[1], 10) || 0;
  const user = parseInt(userOffsetSetting, 10) || 0;
  const finalOffset = -baseOffset - user; // [offset:] 标准正值=提前；全局 offset 正数=提前

  const physLines = text.split("\n");
  let records = [];

  for (let i = 0; i < physLines.length; i++) {
    const line = physLines[i].trim();
    if (!line) continue;
    if (/^\[(ti|ar|al|by|tool|hash|re|ve|length|kana|language|offset|id|au|sign|total|qq)\s*[:：]/i.test(line)) continue;
    const parsed = parseLyricLine(line);
    if (!parsed) continue;
    for (let k = 0; k < parsed.length; k++) {
      const p = parsed[k];
      if (p && p.text) {
        p.ridx = records.length;
        records.push(p);
      }
    }
  }

  // 无时间轴的纯文本歌词：按协议直接通过 rawLrc 返回，不生成 lines
  if (records.length === 0) {
    const plain = stripLrcMetaLines(text);
    return { rawLrc: plain };
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    rec.adj = Math.max(0, Math.round(rec.ms + finalOffset));
    if (rec.end != null) rec.end = Math.max(rec.adj, Math.round(rec.end + finalOffset));
    if (rec.words) {
      for (let j = 0; j < rec.words.length; j++) {
        rec.words[j].adj = Math.max(0, Math.round(rec.words[j].ms + finalOffset));
      }
    }
  }

  // LDDC 会把罗马音行的时间写成「上一句的结束时间」：
  // 仅当整首歌确实存在成规模的罗马音伴随行（而非日文歌中偶发的英文句）时才归位
  let kanaCount = 0;
  let romajiAfterNonRomaji = 0;
  for (let i = 0; i < records.length; i++) {
    if (RE_KANA.test(records[i].text)) kanaCount++;
    if (i > 0 && isLikelyRomaji(records[i].text) && !isLikelyRomaji(records[i - 1].text)) {
      const gap = records[i].adj - records[i - 1].adj;
      if (gap >= 0 && gap <= 12000) romajiAfterNonRomaji++;
    }
  }
  if (kanaCount >= 3 && romajiAfterNonRomaji >= 3 && romajiAfterNonRomaji >= kanaCount * 0.25) {
    let lastStart = null;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (isLikelyRomaji(r.text) && !(r.words && r.words.length)) {
        if (lastStart != null && r.adj >= lastStart && r.adj - lastStart <= 12000) {
          r.adj = lastStart;
        }
        continue;
      }
      lastStart = r.adj;
    }
  }

  // 修复 LDDC 行内逐字双语格式的「译文错位」：译文行落在下一句原文前 1~60ms 时归回上一句
  {
    const hasWordsAny = records.some(function (r) { return r.words && r.words.length; });
    if (hasWordsAny) {
      let shifted = 0;
      let wordLines = 0;
      for (let i = 0; i < records.length; i++) {
        if (records[i].words && records[i].words.length) wordLines++;
        if (i < records.length - 1) {
          const cur = records[i], nxt = records[i + 1];
          if (!(cur.words && cur.words.length) && nxt.words && nxt.words.length) {
            const g = nxt.adj - cur.adj;
            if (g > 0 && g <= 60) shifted++;
          }
        }
      }
      if (shifted >= 3 || (shifted >= 2 && wordLines <= 4)) {
        let lastWordsStart = null;
        for (let i = 0; i < records.length; i++) {
          const cur = records[i];
          if (cur.words && cur.words.length) {
            lastWordsStart = cur.adj;
            continue;
          }
          if (lastWordsStart == null) continue;
          const nxt = i + 1 < records.length ? records[i + 1] : null;
          const isShiftedBeforeNext = nxt && nxt.words && nxt.words.length && (nxt.adj - cur.adj > 0) && (nxt.adj - cur.adj <= 60);
          const isTrailingAfterLast = !nxt && cur.adj >= lastWordsStart && (cur.adj - lastWordsStart <= 15000);
          if (isShiftedBeforeNext || isTrailingAfterLast) {
            cur.adj = lastWordsStart;
          }
        }
      }
    }
  }

  records.sort(function (a, b) { return a.adj - b.adj || (a.ridx || 0) - (b.ridx || 0); });
  records = reconstructVerticalLines(records);

  // 按时间聚组（同句的原文/译文/罗马音落在同一组）
  const groups = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!groups.length) {
      groups.push([rec]);
    } else {
      const g = groups[groups.length - 1];
      if (Math.abs(g[0].adj - rec.adj) <= 10) g.push(rec);
      else groups.push([rec]);
    }
  }

  const entries = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const uniq = [];
    const seen = {};
    for (let k = 0; k < g.length; k++) {
      if (!seen[g[k].text]) {
        seen[g[k].text] = 1;
        uniq.push(g[k]);
      }
    }
    if (uniq.length === 1) {
      entries.push({ orig: uniq[0], trans: "", rom: "" });
    } else {
      // 组内优先选择带逐字时间轴的行；若同有或同无，按原始文件行序 ridx 选最先出现的一行（避免 5ms 抖动误选译文）
      let best = 0;
      for (let k = 1; k < uniq.length; k++) {
        const curHasW = !!(uniq[k].words && uniq[k].words.length);
        const bestHasW = !!(uniq[best].words && uniq[best].words.length);
        if (curHasW && !bestHasW) {
          best = k;
        } else if (curHasW === bestHasW && (uniq[k].ridx || 0) < (uniq[best].ridx || 0)) {
          best = k;
        }
      }
      const origScore = textScore(uniq[best].text);
      const transArr = [];
      const romArr = [];
      for (let k = 0; k < uniq.length; k++) {
        if (k === best) continue;
        if (origScore >= 3 && isLikelyRomaji(uniq[k].text)) romArr.push(uniq[k].text);
        else transArr.push(uniq[k].text);
      }
      entries.push({ orig: uniq[best], trans: transArr.join(" "), rom: romArr.join(" ") });
    }
  }

  const rawLines = [];
  const transLines = [];
  const romLines = [];
  let hasWord = false;
  for (let i = 0; i < entries.length; i++) {
    const o = entries[i].orig;
    rawLines.push(msToLrcTag(o.adj) + o.text);
    if (entries[i].trans) transLines.push(msToLrcTag(o.adj) + entries[i].trans);
    if (entries[i].rom) romLines.push(msToLrcTag(o.adj) + entries[i].rom);
    if (o.words && o.words.length) hasWord = true;
  }

  const out = { rawLrc: rawLines.join("\n") };
  if (transLines.length) out.translation = transLines.join("\n");
  if (romLines.length) out.romanization = romLines.join("\n");

  if (wantStructured && hasWord && entries.length > 0 && entries.length <= 3000) {
    const lines = [];
    for (let i = 0; i < entries.length; i++) {
      const o = entries[i].orig;
      const item = { start: o.adj };
      if (o.end != null && o.end >= o.adj) item.end = o.end;
      if (o.words && o.words.length) {
        const frags = buildFragments(o);
        item.original = frags ? frags : o.text;
      } else {
        item.original = o.text;
      }
      if (entries[i].trans) item.translation = entries[i].trans;
      if (entries[i].rom) item.romanization = entries[i].rom;
      lines.push(item);
    }
    if (lines.length) out.lines = lines;
  }

  return out;
}

/* ==================== WebDAV 客户端与目录缓存 ==================== */

function getAuthHeader() {
  const userVars = getUserVars();
  const username = userVars.username != null ? String(userVars.username) : "";
  const password = userVars.password != null ? String(userVars.password) : "";
  if (!username && !password) return null;
  return "Basic " + toBase64(username + ":" + password);
}

function getClient() {
  const userVars = getUserVars();
  const url = String(userVars.url || "").trim();
  const username = userVars.username != null ? String(userVars.username) : "";
  const password = userVars.password != null ? String(userVars.password) : "";
  const searchPath = userVars.searchPath != null ? String(userVars.searchPath) : "";

  if (!url) return null;

  const configChanged = (
    cachedData.url !== url ||
    cachedData.username !== username ||
    cachedData.password !== password ||
    cachedData.searchPath !== searchPath
  );

  if (configChanged || !cachedData.client) {
    const parsedPaths = searchPath
      ? searchPath.split(",").map(function (p) { return p.trim(); }).filter(Boolean).map(normalizeWebdavPath)
      : ["/"];
    // 去重
    const uniquePaths = [];
    const seenPath = {};
    for (let i = 0; i < parsedPaths.length; i++) {
      if (!seenPath[parsedPaths[i]]) {
        seenPath[parsedPaths[i]] = 1;
        uniquePaths.push(parsedPaths[i]);
      }
    }

    cachedData = createEmptyCache();
    scanLimit.setLimit(getScanConcurrency());
    cachedData.url = url;
    cachedData.username = username;
    cachedData.password = password;
    cachedData.searchPath = searchPath;
    cachedData.searchPathList = uniquePaths.length ? uniquePaths : ["/"];

    try {
      const opts = (username || password)
        ? { authType: AuthType.Password, username: username, password: password }
        : { authType: AuthType.None };
      cachedData.client = createClient(url, opts);
    } catch (error) {
      return null;
    }
  }

  return cachedData.client;
}

function getScanConcurrency() {
  const v = getUserVars();
  const n = parseInt(v && v.scanConcurrency, 10);
  if (!isFinite(n) || n < 1) return SCAN_CONCURRENCY;
  return Math.min(SCAN_MAX_CONCURRENCY, n);
}

// 自适应并发限流器：默认 8 并发（支持 scanConcurrency 1-32）；遇限流/超时自动降级避免打垮服务器
function makeAdaptiveLimiter(initialLimit, minLimit) {
  let limit = initialLimit;
  let floorLimit = minLimit;
  let active = 0;
  const queue = [];
  function runNext() {
    while (active < limit && queue.length) {
      const job = queue.shift();
      active++;
      Promise.resolve()
        .then(job.fn)
        .then(function (v) { job.resolve(v); }, function (e) { job.reject(e); })
        .then(function () { active--; runNext(); });
    }
  }
  function schedule(fn) {
    return new Promise(function (resolve, reject) {
      queue.push({ fn: fn, resolve: resolve, reject: reject });
      runNext();
    });
  }
  schedule.throttle = function () {
    if (limit > floorLimit) {
      limit = Math.max(floorLimit, Math.floor(limit / 2));
    }
  };
  schedule.setLimit = function (n) {
    const target = Math.max(1, Math.min(SCAN_MAX_CONCURRENCY, parseInt(n, 10) || initialLimit));
    limit = target;
    floorLimit = Math.min(minLimit, target);
    runNext();
  };
  return schedule;
}
const scanLimit = makeAdaptiveLimiter(SCAN_CONCURRENCY, SCAN_MIN_CONCURRENCY);

function isNonRetryableScanError(err) {
  const st = err && (err.status || (err.response && err.response.status));
  return st === 401 || st === 403 || st === 404;
}

function delayMs(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function isAudioItem(item) {
  return (item.mime && item.mime.indexOf("audio") === 0) ||
    /\.(mp3|flac|m4a|aac|wav|ogg|opus|ape|wma)$/i.test(item.filename || item.basename || "");
}

function isLrcItem(item) {
  return /\.lrc$/i.test(item.filename || item.basename || "");
}

function fileTimeMs(file) {
  if (file && typeof file._mtimeMs === "number") return file._mtimeMs;
  const raw = file && (file.lastmod || file.mtime || file.modified || file.lastModified);
  if (!raw) return 0;
  if (typeof raw === "number") return raw;
  const t = Date.parse(raw);
  return isNaN(t) ? 0 : t;
}

// 递归扫描：自适应并发 + 目录去重 + 失败降速重试；顺带索引 .lrc 并预计算 _mtimeMs
async function getAudioFilesFromDirectory(client, path, recursive, lrcMapOut, throwOnRootError) {
  const out = [];
  const visitedDirs = new Set();
  const rootPath = normalizeWebdavPath(path);

  async function fetchDirOnce(p) {
    return await scanLimit(function () { return client.getDirectoryContents(p); });
  }

  async function walk(p, isRoot) {
    const normDir = normalizeWebdavPath(p);
    if (visitedDirs.has(normDir)) return;
    visitedDirs.add(normDir);

    let items = [];
    try {
      items = await fetchDirOnce(p);
    } catch (e) {
      if (isNonRetryableScanError(e)) {
        if (isRoot && throwOnRootError) throw e;
        return;
      }
      // 遇限流/瞬时异常：自动降低并发并退避重试一次
      scanLimit.throttle();
      try {
        await delayMs(300);
        items = await fetchDirOnce(p);
      } catch (e2) {
        if (isRoot && throwOnRootError) throw e2;
        return;
      }
    }
    if (!Array.isArray(items)) return;
    const dirs = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      if (item.type === "directory") {
        if (recursive && item.filename) {
          const childNorm = normalizeWebdavPath(item.filename);
          if (!visitedDirs.has(childNorm)) dirs.push(item.filename);
        }
      } else if (item.type === "file") {
        if (isAudioItem(item)) {
          item._mtimeMs = fileTimeMs(item);
          if (item.filename) item.filename = normalizeWebdavPath(item.filename);
          out.push(item);
        } else if (lrcMapOut && isLrcItem(item) && item.filename) {
          const norm = normalizeWebdavPath(item.filename);
          lrcMapOut.set(norm.toLowerCase(), norm);
        }
      }
    }
    if (dirs.length) {
      await Promise.all(dirs.map(function (d) { return walk(d, false); }));
    }
  }

  await walk(rootPath, true);
  return out;
}

// ---------- 排序 ----------
function getSortMode() {
  const v = getUserVars();
  const raw = String((v && v.sortOrder) || "").trim().toLowerCase();
  const map = { "1": "mtime-desc", "2": "mtime-asc", "3": "name", "4": "name-desc", "5": "path" };
  return map[raw] || raw || "mtime-desc";
}

function naturalCompare(a, b) {
  const re = /(\d+)|(\D+)/g;
  const ax = String(a).match(re) || [];
  const bx = String(b).match(re) || [];
  const n = Math.min(ax.length, bx.length);
  for (let i = 0; i < n; i++) {
    const ca = ax[i], cb = bx[i];
    const na = parseInt(ca, 10), nb = parseInt(cb, 10);
    if (!isNaN(na) && !isNaN(nb)) {
      if (na !== nb) return na - nb;
    } else {
      const c = ca.localeCompare(cb);
      if (c !== 0) return c;
    }
  }
  return ax.length - bx.length;
}

function sortFiles(files, mode) {
  const arr = (files || []).slice();
  const m = String(mode || "").toLowerCase();
  if (!m || m === "path" || m === "server") return arr;
  const byName = function (f) { return (f && (f.basename || (f.filename || "").split("/").pop())) || ""; };
  if (m.indexOf("name") === 0) {
    arr.sort(function (a, b) { return naturalCompare(byName(a), byName(b)); });
    if (m.indexOf("desc") !== -1) arr.reverse();
  } else {
    arr.sort(function (a, b) { return fileTimeMs(b) - fileTimeMs(a); });
    if (m.indexOf("asc") !== -1) arr.reverse();
  }
  return arr;
}

// 根据目录结构生成带层级编号（1 / 1.1 / 1.1.2）的歌单列表
function buildTreeSheets(spList, files) {
  const roots = (spList && spList.length ? spList : ["/"]).map(normalizeWebdavPath);
  const multiRoot = roots.length > 1;
  const out = [];
  let counter = 0;

  roots.forEach(function (sp, rootIdx) {
    const prefix = sp === "/" ? "/" : sp + "/";
    const dirSet = {};
    let hasDirectFiles = false;

    (files || []).forEach(function (f) {
      if (!f.filename) return;
      if (f.filename.indexOf(prefix) !== 0) return;
      const segs = f.filename.slice(prefix.length).split("/");
      segs.pop();
      if (segs.length === 0) {
        hasDirectFiles = true;
        return;
      }
      let cur = sp === "/" ? "" : sp;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (!s) continue;
        cur = cur + "/" + s;
        dirSet[cur] = 1;
      }
    });

    const childrenMap = {};
    Object.keys(dirSet).forEach(function (dir) {
      const i = dir.lastIndexOf("/");
      const parent = i <= 0 ? "/" : dir.slice(0, i);
      if (!childrenMap[parent]) childrenMap[parent] = [];
      childrenMap[parent].push(dir);
    });

    function walk(path, numPrefix) {
      const kids = (childrenMap[path] || []).slice().sort(function (a, b) {
        return naturalCompare(a.split("/").pop(), b.split("/").pop());
      });
      for (let k = 0; k < kids.length; k++) {
        const child = kids[k];
        const num = numPrefix ? (numPrefix + "." + (k + 1)) : String(k + 1);
        const name = child.split("/").pop();
        out.push({ id: child, title: num + " " + name, order: counter++ });
        walk(child, num);
      }
    }

    if (multiRoot) {
      const rootNum = String(rootIdx + 1);
      const rootName = sp === "/" ? "根目录" : sp.split("/").pop();
      if (hasDirectFiles || Object.keys(dirSet).length > 0) {
        out.push({ id: sp, title: rootNum + " " + rootName, order: counter++ });
        walk(sp, rootNum);
      }
    } else {
      if (hasDirectFiles) {
        const rootName = sp === "/" ? "根目录" : sp.split("/").pop();
        out.push({ id: sp, title: "0 " + rootName, order: counter++ });
      }
      walk(sp, "");
    }
  });

  out.sort(function (a, b) { return a.order - b.order; });
  return out;
}

function buildAlbumString(ext, size, parsedAlbum) {
  const parts = [ext || "AUDIO", formatFileSize(size)];
  if (parsedAlbum && parsedAlbum.trim()) parts.push(parsedAlbum.trim());
  return parts.join(" | ");
}

function mapFileToMusicItem(file, fmt) {
  const fullPathId = file.filename || file.basename;
  const pureName = file.basename || (file.filename ? file.filename.split("/").pop() : "unknown");
  const info = formatMusicInfo(pureName, fmt);
  const size = file.size || (file.data && file.data.size) || 0;

  const prev = cachedData.fileMetaMap[fullPathId];
  const parsedAlbum = (prev && prev.album) || null;
  cachedData.fileMetaMap[fullPathId] = {
    ext: info.ext,
    size: size || (prev && prev.size) || 0,
    album: parsedAlbum
  };

  return {
    title: info.title,
    id: fullPathId,
    artist: info.artist,
    album: buildAlbumString(info.ext, cachedData.fileMetaMap[fullPathId].size, parsedAlbum)
  };
}

function mapFilesToMusicItems(files) {
  const fmt = getFilenameFormat();
  return (files || []).map(function (f) { return mapFileToMusicItem(f, fmt); });
}

// ---------- 搜索匹配（别名 + 多关键词 + 忽略全半角/括号） ----------
function normSearchText(s) {
  if (s == null) return "";
  let t = String(s).toLowerCase();
  t = t.replace(/[\uFF01-\uFF5E]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
  t = t.replace(/\u3000/g, " ");
  return t;
}

function stripSearchBrackets(s) {
  return normSearchText(s)
    .replace(/\([^)]*\)/g, " ")
    .replace(/（[^）]*）/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/【[^】]*】/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildSearchMatcher(query) {
  const q = stripSearchBrackets(query);
  if (!q) return function () { return true; };
  const uv = getUserVars();
  const aliasRaw = String((uv && uv.searchAliases) || "");
  const groups = [];
  aliasRaw.split(/[;\n]+/).forEach(function (part) {
    part = part.trim();
    if (!part) return;
    const eq = part.split(/[=＝]/);
    let members;
    if (eq.length >= 2) {
      members = [eq[0]].concat(eq.slice(1).join("=").split(/[|,，、\/]/));
    } else {
      members = part.split(/[|,，、\/]/);
    }
    members = members.map(function (m) { return stripSearchBrackets(m); }).filter(Boolean);
    if (members.length >= 2) groups.push(members);
  });

  const tokens = q.split(/\s+/).filter(Boolean);
  // 预计算每个 token 的别名展开列表，避免对每首歌重复计算
  const expandedTokens = tokens.map(function (token) {
    const set = {};
    set[token] = 1;
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      let hit = false;
      for (let k = 0; k < g.length; k++) {
        if (g[k].indexOf(token) !== -1 || token.indexOf(g[k]) !== -1) { hit = true; break; }
      }
      if (hit) {
        for (let k = 0; k < g.length; k++) set[g[k]] = 1;
      }
    }
    return Object.keys(set);
  });

  return function (text) {
    const hay = normSearchText(text);
    for (let ti = 0; ti < expandedTokens.length; ti++) {
      const syns = expandedTokens[ti];
      let ok = false;
      for (let si = 0; si < syns.length; si++) {
        if (hay.indexOf(syns[si]) !== -1) { ok = true; break; }
      }
      if (!ok) return false;
    }
    return true;
  };
}

function filterByQuery(list, query, getText) {
  const q = String(query == null ? "" : query).trim();
  if (!q) return list;
  const uv = getUserVars();
  const aliasRaw = String((uv && uv.searchAliases) || "").trim();
  if (!aliasRaw) {
    const low = q.toLowerCase();
    return list.filter(function (x) { return String(getText(x)).toLowerCase().indexOf(low) !== -1; });
  }
  try {
    const match = buildSearchMatcher(q);
    return list.filter(function (x) { return match(getText(x)); });
  } catch (e) {
    const low = q.toLowerCase();
    return list.filter(function (x) { return String(getText(x)).toLowerCase().indexOf(low) !== -1; });
  }
}

function paginate(list, page, size) {
  const p = page && page > 0 ? page : 1;
  const pageSize = size || PAGE_SIZE;
  const start = (p - 1) * pageSize;
  const slice = list.slice(start, start + pageSize);
  return {
    data: slice,
    isEnd: start + pageSize >= list.length
  };
}

async function ensureFileCache() {
  const client = getClient();
  if (!client) return [];
  const now = Date.now();
  const cacheExpired = now - cachedData.lastFetchTime > CACHE_TTL;

  if (!cachedData.cacheFileList || cachedData.cacheFileList.length === 0 || cacheExpired) {
    if (!cachedData.fetchPromise) {
      scanLimit.setLimit(getScanConcurrency());
      const cacheRef = cachedData;
      cacheRef.fetchPromise = (async function () {
        const searchPaths = cacheRef.searchPathList && cacheRef.searchPathList.length > 0
          ? cacheRef.searchPathList
          : ["/"];
        const lrcMap = new Map();
        const results = await Promise.allSettled(searchPaths.map(function (path) {
          return getAudioFilesFromDirectory(client, path, true, lrcMap, true);
        }));

        const fulfilled = results.filter(function (r) { return r.status === "fulfilled"; });
        if (fulfilled.length === 0 && results.length > 0) {
          cacheRef.cacheFileList = null;
          cacheRef.lastFetchTime = 0;
          throw results[0].reason || new Error("WebDAV 目录扫描失败");
        }

        const list = fulfilled.reduce(function (acc, r) { return acc.concat(r.value); }, []);
        cacheRef.lrcMap = lrcMap;
        cacheRef.sortedMode = null;
        cacheRef.treeCache = null;
        if (list.length === 0) {
          cacheRef.cacheFileList = [];
          cacheRef.lastFetchTime = 0;
        } else {
          cacheRef.cacheFileList = list;
          cacheRef.lastFetchTime = Date.now();
        }
        return cacheRef.cacheFileList;
      })();
      cacheRef.fetchPromise.then(
        function () { cacheRef.fetchPromise = null; },
        function () { cacheRef.fetchPromise = null; }
      );
    }
    await cachedData.fetchPromise;
  }

  const mode = getSortMode();
  if (cachedData.sortedMode !== mode || !cachedData.sortedMode) {
    cachedData.cacheFileList = sortFiles(cachedData.cacheFileList || [], mode);
    cachedData.sortedMode = mode;
    cachedData.treeCache = null;
  }
  return cachedData.cacheFileList || [];
}

function isPathWithinSearchPaths(folderPath) {
  const norm = normalizeWebdavPath(folderPath);
  const spList = cachedData.searchPathList || ["/"];
  for (let i = 0; i < spList.length; i++) {
    const sp = normalizeWebdavPath(spList[i]);
    if (sp === "/" || norm === sp || norm.indexOf(sp + "/") === 0) return true;
  }
  return false;
}

function filterCachedFolderFiles(files, folderPath, recursive) {
  const norm = normalizeWebdavPath(folderPath);
  const prefix = norm === "/" ? "/" : norm + "/";
  return (files || []).filter(function (f) {
    if (!f.filename) return false;
    if (f.filename.indexOf(prefix) !== 0) return false;
    if (recursive) return true;
    const rest = f.filename.slice(prefix.length);
    return rest.indexOf("/") === -1;
  });
}

async function getFolderFiles(folderId, recursive) {
  const client = getClient();
  if (!client || !folderId) return [];
  const norm = normalizeWebdavPath(folderId);

  // 优先复用目录缓存，避免每次打开歌单/专辑或翻页都重新扫描 WebDAV
  if (isPathWithinSearchPaths(norm)) {
    try {
      const all = await ensureFileCache();
      return filterCachedFolderFiles(all, norm, recursive);
    } catch (e) {
      // 回退直接请求单目录
    }
  }
  try {
    return sortFiles(await getAudioFilesFromDirectory(client, norm, recursive, null, false), getSortMode());
  } catch (error) {
    return [];
  }
}

/* ==================== HTTP 拉取（自适应 Range / 超时 / 防无效重试） ==================== */

function toArrayBuffer(d) {
  if (!d) return null;
  if (d instanceof ArrayBuffer) return d;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(d)) return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
  if (d && d.buffer && d.byteLength != null) return d.buffer.slice(d.byteOffset || 0, (d.byteOffset || 0) + d.byteLength);
  return null;
}

function normalizeUrl(u) {
  try { return new URL(u).toString(); } catch (e) {
    try { return encodeURI(u); } catch (e2) { return u; }
  }
}

function stripUrlCredentials(u) {
  try {
    const parsed = new URL(u);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    return parsed.toString();
  } catch (e) {
    try { return encodeURI(u).replace(/^(https?:\/\/)[^/@]+@/i, "$1"); } catch (e2) { return u; }
  }
}

function buildDirectEncodedUrl(baseUrl, fullPath) {
  if (!baseUrl || !fullPath) return null;
  try {
    const base = stripUrlCredentials(baseUrl).replace(/\/+$/, "");
    const norm = normalizeWebdavPath(fullPath);
    const encodedPath = norm.split("/").map(function (seg) { return encodeURIComponent(seg); }).join("/");
    return base + encodedPath;
  } catch (e) {
    return null;
  }
}

function buildRequestCandidates(url, fullPath) {
  const candidates = [];
  const seen = {};
  function add(u) {
    if (u && !seen[u]) { seen[u] = 1; candidates.push(u); }
  }
  // 优先去掉 URL 中 webdav 库嵌入的 user:pass@（避免 WHATWG fetch 直接抛 TypeError: URL includes credentials）
  add(stripUrlCredentials(url));
  if (fullPath && cachedData.url) add(buildDirectEncodedUrl(cachedData.url, fullPath));
  if (!candidates.length) add(normalizeUrl(url));
  return candidates;
}

function isTerminalHttpStatus(status) {
  return status === 401 || status === 403 || status === 404 || status === 410 || status === 416;
}

// 服务器不支持 Range（返回 200 全文件）时，流式只读前 limit 字节并取消
async function readCappedBody(res, limit) {
  try {
    if (!res || !res.body || typeof res.body.getReader !== "function") return null;
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < limit) {
      const r = await reader.read();
      if (!r || r.done) break;
      const v = r.value;
      if (!v || !v.byteLength) continue;
      chunks.push(v);
      total += v.byteLength;
    }
    try { reader.cancel(); } catch (e) {}
    const size = Math.min(total, limit);
    const out = new Uint8Array(size);
    let off = 0;
    for (let i = 0; i < chunks.length && off < size; i++) {
      const c = chunks[i];
      const take = Math.min(c.byteLength, size - off);
      out.set(c.subarray(0, take), off);
      off += take;
    }
    return out.buffer;
  } catch (e) {
    return null;
  }
}

async function fetchBinaryOnce(u, headers, limit, timeoutMs) {
  let ac = null;
  let timer = null;
  let timedOut = false;
  try {
    if (typeof AbortController !== "undefined") {
      ac = new AbortController();
      timer = setTimeout(function () {
        timedOut = true;
        try { ac.abort(); } catch (e) {}
      }, timeoutMs);
    }
    const res = await fetch(u, { method: "GET", headers: headers, signal: ac ? ac.signal : undefined });
    if (res && (res.ok || res.status === 206)) {
      let ab = null;
      if (res.status !== 206) ab = await readCappedBody(res, limit);
      if (!ab && typeof res.arrayBuffer === "function") ab = await res.arrayBuffer();
      if (ab && ab.byteLength) return { ok: true, buffer: ab, status: res.status };
      return { ok: false, status: res.status, timedOut: false };
    }
    return { ok: false, status: res ? res.status : 0, timedOut: false };
  } catch (e) {
    return { ok: false, status: 0, timedOut: timedOut };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function httpGetBinary(url, headers, capBytes, fullPath, deadline) {
  const candidates = buildRequestCandidates(url, fullPath);
  const limit = capBytes || HEAD_MAX_BYTES;
  const endAt = deadline || (Date.now() + HTTP_TOTAL_BUDGET_MS);

  for (let ci = 0; ci < candidates.length; ci++) {
    const u = candidates[ci];
    if (typeof fetch === "function") {
      const remain1 = endAt - Date.now();
      if (remain1 < 400) break;
      const t1 = Math.min(ci === 0 ? HTTP_PRIMARY_TIMEOUT_MS : HTTP_FALLBACK_TIMEOUT_MS, remain1);
      const r1 = await fetchBinaryOnce(u, headers, limit, t1);
      if (r1.ok) return r1.buffer;
      if (r1.status === 401 || r1.status === 403 || r1.status === 416) return null;
      if (r1.status === 404 || r1.status === 410) continue;

      // 若 Alist/网盘冷链接在切歌瞬间快速报错（如 500/502/连接重置），短暂退避 350ms 后重试一次（此时播放器通常已预热 302）
      if (!r1.timedOut && ci === 0 && (endAt - Date.now() >= 1500)) {
        await delayMs(350);
        const remainRetry = endAt - Date.now();
        if (remainRetry >= 800) {
          const rRetry = await fetchBinaryOnce(u, headers, limit, Math.min(HTTP_FALLBACK_TIMEOUT_MS, remainRetry));
          if (rRetry.ok) return rRetry.buffer;
          if (rRetry.status === 401 || rRetry.status === 403 || rRetry.status === 416) return null;
          if (rRetry.status === 404 || rRetry.status === 410) continue;
        }
      }
    }

    if (axios) {
      const remain = endAt - Date.now();
      if (remain < 800) break;
      const attemptMs = Math.min(HTTP_FALLBACK_TIMEOUT_MS, remain);
      try {
        const resp = await axios.get(u, {
          headers: headers,
          responseType: "arraybuffer",
          timeout: attemptMs,
          validateStatus: function (st) { return st >= 200 && st < 300; }
        });
        const ab = toArrayBuffer(resp.data);
        if (ab && ab.byteLength) return ab;
      } catch (e) {
        const st = e && e.response && e.response.status;
        if (st === 401 || st === 403 || st === 416) return null;
        if (st === 404 || st === 410) continue;
      }
    }
    // 非 404 错误时不再盲试其他编码候选 URL（避免无效消耗时间预算）
    break;
  }
  return null;
}

async function httpGetText(url, headers, fullPath, deadline) {
  const candidates = buildRequestCandidates(url, fullPath);
  const endAt = deadline || (Date.now() + HTTP_TOTAL_BUDGET_MS);

  for (let ci = 0; ci < candidates.length; ci++) {
    const u = candidates[ci];
    if (typeof fetch === "function") {
      const remain = endAt - Date.now();
      if (remain < 400) break;
      const attemptMs = Math.min(ci === 0 ? HTTP_PRIMARY_TIMEOUT_MS : HTTP_FALLBACK_TIMEOUT_MS, remain);
      let ac = null;
      let timer = null;
      try {
        if (typeof AbortController !== "undefined") {
          ac = new AbortController();
          timer = setTimeout(function () { try { ac.abort(); } catch (e) {} }, attemptMs);
        }
        const res = await fetch(u, { method: "GET", headers: headers, signal: ac ? ac.signal : undefined });
        if (res && (res.ok || res.status === 206) && typeof res.text === "function") {
          const txt = await res.text();
          if (txt) return txt;
        } else if (res && isTerminalHttpStatus(res.status)) {
          if (res.status === 401 || res.status === 403) return null;
          continue;
        }
      } catch (e) {} finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (axios) {
      const remain = endAt - Date.now();
      if (remain < 800) break;
      const attemptMs = Math.min(HTTP_FALLBACK_TIMEOUT_MS, remain);
      try {
        const resp = await axios.get(u, {
          headers: headers,
          responseType: "text",
          timeout: attemptMs,
          validateStatus: function (st) { return st >= 200 && st < 300; }
        });
        if (typeof resp.data === "string") return resp.data;
      } catch (e) {
        const st = e && e.response && e.response.status;
        if (st === 401 || st === 403) return null;
        if (st === 404 || st === 410) continue;
      }
    }
    break;
  }
  return null;
}

async function fetchRangeBuffer(client, fullPath, rangeHeader, capBytes, deadline) {
  const headers = { "Range": rangeHeader };
  const auth = getAuthHeader();
  if (auth) headers["Authorization"] = auth;
  const downloadUrl = client.getFileDownloadLink(fullPath);
  return await httpGetBinary(downloadUrl, headers, capBytes, fullPath, deadline);
}

// 同目录同名 .lrc 旁挂歌词：优先用扫描索引精确查找（0 次无效 404），冷启动再回退探测
async function fetchSidecarLrc(client, fullPath, deadline) {
  const norm = normalizeWebdavPath(fullPath);
  const slash = norm.lastIndexOf("/");
  const dot = norm.lastIndexOf(".");
  const base = (dot > slash) ? norm.slice(0, dot) : norm;

  const headers = {};
  const auth = getAuthHeader();
  if (auth) headers["Authorization"] = auth;

  if (cachedData.lrcMap) {
    const exact = cachedData.lrcMap.get((base + ".lrc").toLowerCase());
    if (!exact) return null;
    try {
      const url = client.getFileDownloadLink(exact);
      const txt = await httpGetText(url, headers, exact, deadline);
      return (txt && txt.trim()) ? txt : null;
    } catch (e) {
      return null;
    }
  }

  // 冷启动（未扫描目录直接续播）时探测 .lrc / .LRC
  const candidates = [base + ".lrc", base + ".LRC"];
  for (let i = 0; i < candidates.length; i++) {
    if (deadline && deadline - Date.now() < 400) break;
    try {
      const url = client.getFileDownloadLink(candidates[i]);
      const txt = await httpGetText(url, headers, candidates[i], deadline);
      if (txt && txt.trim()) return txt;
    } catch (e) {}
  }
  return null;
}

// 统一的元数据加载与请求合并：getMusicInfo 与 getLyric 共享单次网络请求与缓存
async function fetchAndParseMeta(client, fullPath, needSidecar) {
  const normPath = normalizeWebdavPath(fullPath);
  const existing = cachedData.metaCache.get(normPath);

  // 已命中缓存：如果不需要旁挂歌词、或已有内嵌歌词、或已经查过旁挂歌词，直接返回
  if (existing && (!needSidecar || existing.rawLyric || existing.sidecarChecked)) {
    return existing;
  }

  const deadline = Date.now() + HTTP_TOTAL_BUDGET_MS;

  // 若头部元数据尚未解析，复用并发中的 Promise
  let baseEntry = existing;
  if (!baseEntry) {
    let inflight = cachedData.metaInFlight.get(normPath);
    if (!inflight) {
      inflight = (async function () {
        const entry = { album: null, rawLyric: null, sidecarChecked: false, fetched: false };
        try {
          const headBuf = await fetchRangeBuffer(client, normPath, "bytes=0-" + (HEAD_INIT_BYTES - 1), HEAD_INIT_BYTES, deadline);
          if (headBuf && headBuf.byteLength) {
            entry.fetched = true;
            let parsed = parseEmbeddedMetadata(headBuf);
            entry.album = parsed.album || null;
            entry.rawLyric = parsed.lyric || null;

            // 自适应补拉：遇到超大内嵌封面导致标签超过 128KB 时，在剩余时间预算内补拉一次
            if (!entry.rawLyric && parsed.needMoreHeadBytes > headBuf.byteLength && (deadline - Date.now() >= 800)) {
              const targetBytes = Math.min(HEAD_MAX_BYTES, parsed.needMoreHeadBytes);
              const bigBuf = await fetchRangeBuffer(client, normPath, "bytes=0-" + (targetBytes - 1), targetBytes, deadline);
              if (bigBuf && bigBuf.byteLength > headBuf.byteLength) {
                parsed = parseEmbeddedMetadata(bigBuf);
                if (parsed.album) entry.album = parsed.album;
                if (parsed.lyric) entry.rawLyric = parsed.lyric;
              }
            }

            // 尾部读取：APE 文件或 moov 在末尾的 MP4/M4A
            if ((!entry.rawLyric || !entry.album) && parsed.needTail && (deadline - Date.now() >= 800)) {
              const tailBuf = await fetchRangeBuffer(client, normPath, "bytes=-" + TAIL_BYTES, TAIL_BYTES, deadline);
              if (tailBuf && tailBuf.byteLength) {
                const tailParsed = parseTailMetadata(tailBuf, { album: entry.album, lyric: entry.rawLyric });
                if (tailParsed.album) entry.album = tailParsed.album;
                if (tailParsed.lyric) entry.rawLyric = tailParsed.lyric;
              }
            }
          }
        } catch (e) {}

        if (entry.album) {
          if (!cachedData.fileMetaMap[normPath]) cachedData.fileMetaMap[normPath] = {};
          cachedData.fileMetaMap[normPath].album = entry.album;
        }
        // 仅在真正拉取到文件头字节时才写入缓存；网络超时/失败不写负缓存，避免锁死后续重试
        if (entry.fetched) {
          lruSet(cachedData.metaCache, normPath, entry, META_CACHE_LIMIT);
        }
        return entry;
      })();
      cachedData.metaInFlight.set(normPath, inflight);
      inflight.then(
        function () { cachedData.metaInFlight.delete(normPath); },
        function () { cachedData.metaInFlight.delete(normPath); }
      );
    }
    baseEntry = await inflight;
  }

  // 内嵌无歌词且需要歌词时，查同目录 .lrc（仅在预算充足且头部成功或未查过时）
  if (needSidecar && !baseEntry.rawLyric && !baseEntry.sidecarChecked && (deadline - Date.now() >= 500)) {
    if (baseEntry.fetched) baseEntry.sidecarChecked = true;
    try {
      const sidecar = await fetchSidecarLrc(client, normPath, deadline);
      if (sidecar) {
        baseEntry.rawLyric = sidecar;
        baseEntry.sidecarChecked = true;
        if (!baseEntry.fetched) {
          baseEntry.fetched = true;
          lruSet(cachedData.metaCache, normPath, baseEntry, META_CACHE_LIMIT);
        }
      }
    } catch (e) {}
  }

  return baseEntry;
}

/* ==================== 插件核心方法 ==================== */

async function searchMusic(query, page) {
  const files = await ensureFileCache();
  const filtered = (!query || query.trim() === "")
    ? files
    : filterByQuery(files, query, function (file) { return file.filename || ""; });
  const paged = paginate(filtered, page, PAGE_SIZE);
  return { isEnd: paged.isEnd, data: mapFilesToMusicItems(paged.data) };
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

// 伴奏 / 纯音乐 / inst 判定（随机播放时排除）
const INST_RE = /(伴奏|纯音乐|无人声|伴唱|instrumental|off\s*vocal|karaoke|カラオケ|インスト)|(^|[^a-z])inst([^a-z]|$)/i;
function isInstrumental(name) {
  return INST_RE.test(String(name || ""));
}

async function getTopLists() {
  getClient();
  const spList = cachedData.searchPathList && cachedData.searchPathList.length ? cachedData.searchPathList : ["/"];
  const data = [
    { id: "@recent", title: "最近添加", mode: "recent", artist: PLUGIN_NAME },
    { id: "@random", title: "随机 100", mode: "random", artist: PLUGIN_NAME }
  ];
  spList.forEach(function (p) {
    data.push({ id: p, title: p, mode: "path", artist: PLUGIN_NAME });
  });
  return [{ title: PLUGIN_NAME, data: data }];
}

async function getTopListDetail(topListItem, page) {
  const p = page && page > 0 ? page : 1;
  if (!topListItem || !topListItem.id) return { musicList: [], isEnd: true };

  let mode = topListItem.mode || "";
  const id = topListItem.id;
  if (!mode && id.charAt(0) === "@") mode = id.slice(1);
  if (!mode) mode = "path";

  if (mode === "all" || mode === "recent" || mode === "random") {
    const allFiles = await ensureFileCache();
    if (mode === "random") {
      const pool = allFiles.filter(function (f) { return !isInstrumental(f.filename || f.basename); });
      const files = shuffleArray(pool.slice());
      return { musicList: mapFilesToMusicItems(files.slice(0, PAGE_SIZE)), isEnd: true };
    }
    const files = mode === "recent"
      ? allFiles.slice().sort(function (a, b) { return fileTimeMs(b) - fileTimeMs(a); })
      : allFiles;
    const paged = paginate(files, p, PAGE_SIZE);
    return { musicList: mapFilesToMusicItems(paged.data), isEnd: paged.isEnd };
  }

  // 指定路径：优先复用缓存并分页
  const files = await getFolderFiles(id, true);
  const paged = paginate(files, p, PAGE_SIZE);
  return { musicList: mapFilesToMusicItems(paged.data), isEnd: paged.isEnd };
}

// 歌单：递归包含子目录（支持分页与缓存复用）
async function getPlaylistInfo(playlistItem, page) {
  if (!playlistItem || !playlistItem.id) return { musicList: [], isEnd: true };
  const files = await getFolderFiles(playlistItem.id, true);
  const paged = paginate(files, page, PAGE_SIZE);
  return { musicList: mapFilesToMusicItems(paged.data), isEnd: paged.isEnd };
}

// 专辑：只列该文件夹直属歌曲（支持分页与缓存复用）
async function getAlbumInfo(albumItem, page) {
  if (!albumItem || !albumItem.id) return { musicList: [], isEnd: true };
  const files = await getFolderFiles(albumItem.id, false);
  const paged = paginate(files, page, PAGE_SIZE);
  return { musicList: mapFilesToMusicItems(paged.data), isEnd: paged.isEnd };
}

async function getMediaSource(musicItem) {
  const client = getClient();
  if (!client || !musicItem || !musicItem.id) return null;

  try {
    const rawUrl = client.getFileDownloadLink(musicItem.id);
    const url = normalizeUrl(rawUrl);
    const headers = {};
    const auth = getAuthHeader();
    if (auth) headers["Authorization"] = auth;
    return { url: url, headers: headers };
  } catch (error) {
    return null;
  }
}

async function getMusicInfo(musicItem) {
  if (!musicItem || !musicItem.id) return null;
  const client = getClient();
  if (!client) return null;

  const fullPath = normalizeWebdavPath(musicItem.id);
  const meta = cachedData.fileMetaMap[fullPath] || {};
  if (!meta.ext) meta.ext = formatMusicInfo(fullPath).ext;

  const parsed = await fetchAndParseMeta(client, fullPath, false);
  if (parsed && parsed.album) meta.album = parsed.album;
  cachedData.fileMetaMap[fullPath] = meta;

  // 若冷启动重启续播导致 meta.size 缺失，保留原 musicItem.album 中的格式与大小，仅追加内嵌专辑名
  if (!meta.size && musicItem.album) {
    if (!meta.album) return null;
    const baseParts = String(musicItem.album).split(" | ").slice(0, 2);
    if (baseParts.length === 2) {
      return { album: baseParts.concat([meta.album.trim()]).join(" | ") };
    }
    return { album: meta.album.trim() };
  }

  return { album: buildAlbumString(meta.ext, meta.size, meta.album) };
}

async function getLyric(musicItem) {
  if (!musicItem || !musicItem.id) return null;

  let fullPath = musicItem.id;
  if (fullPath.indexOf("lyr1:") === 0) fullPath = fullPath.slice(5);
  fullPath = normalizeWebdavPath(fullPath);

  const client = getClient();
  if (!client) return null;

  const userVars = getUserVars();
  const globalOffset = parseInt(userVars.globalOffset, 10) || 0;
  const structured = isStructuredLyricSupported();
  const resultCacheKey = fullPath + "\0" + globalOffset + "\0" + (structured ? "1" : "0");

  if (cachedData.lyricResultCache.has(resultCacheKey)) {
    return cachedData.lyricResultCache.get(resultCacheKey);
  }

  const entry = await fetchAndParseMeta(client, fullPath, true);
  if (entry && entry.rawLyric) {
    const result = processLyric(entry.rawLyric, globalOffset, structured);
    if (result && result.rawLrc) {
      lruSet(cachedData.lyricResultCache, resultCacheKey, result, LYRIC_RESULT_CACHE_LIMIT);
      return result;
    }
  }

  return null;
}

// 拆分多人演唱（如 "孙燕姿_蔡健雅" / "周杰伦 / 费玉清" -> 单个歌手数组）
function splitArtists(s) {
  const raw = String(s || "").trim();
  if (!raw) return [];
  const parts = raw.split(/[_\/／、;；,，]+/);
  const out = [];
  const seen = {};
  for (let i = 0; i < parts.length; i++) {
    const n = parts[i].trim();
    if (!n || n === "未知作者") continue;
    const k = n.toLowerCase();
    if (seen[k]) continue;
    seen[k] = 1;
    out.push(n);
  }
  return out;
}

// 作者（歌手）：取搜索命中的歌曲演唱者（来自文件名，可多人）
async function searchArtists(query, page) {
  const files = await ensureFileCache();
  const q = String(query == null ? "" : query).trim();
  const base = q ? filterByQuery(files, q, function (f) { return f.filename || ""; }) : files;
  const fmt = getFilenameFormat();
  const map = new Map();

  for (let idx = 0; idx < base.length; idx++) {
    const f = base[idx];
    const bn = f.basename || (f.filename ? f.filename.split("/").pop() : "");
    const info = formatMusicInfo(bn, fmt);
    const names = splitArtists(info.artist);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const key = name.toLowerCase();
      if (!map.has(key)) map.set(key, { id: name, name: name, worksNum: 0 });
      map.get(key).worksNum++;
    }
  }

  const arr = Array.from(map.values());
  arr.sort(function (x, y) { return naturalCompare(x.name, y.name); });
  return paginate(arr, page, PAGE_SIZE);
}

// 作者作品：music=该歌手全部歌曲(分页)，album=这些歌曲所在专辑文件夹
async function getArtistWorks(artistItem, page, type) {
  const p = page && page > 0 ? page : 1;
  if (!artistItem) return { isEnd: true, data: [] };
  const artistName = artistItem.name || artistItem.id || "";
  if (!artistName) return { isEnd: true, data: [] };

  const allFiles = await ensureFileCache();
  const fmt = getFilenameFormat();
  const key = String(artistName).toLowerCase();
  const files = allFiles.filter(function (f) {
    const bn = f.basename || (f.filename ? f.filename.split("/").pop() : "");
    const names = splitArtists(formatMusicInfo(bn, fmt).artist);
    for (let i = 0; i < names.length; i++) {
      if (names[i].toLowerCase() === key) return true;
    }
    return false;
  });

  if (type === "album") {
    const albumMap = new Map();
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f.filename) continue;
      const idx = f.filename.lastIndexOf("/");
      if (idx <= 0) continue;
      const folder = f.filename.slice(0, idx);
      const name = folder.split("/").pop();
      if (!albumMap.has(folder)) {
        albumMap.set(folder, { id: folder, title: name, artist: artistName });
      }
    }
    const albums = Array.from(albumMap.values());
    albums.sort(function (x, y) { return naturalCompare(x.title, y.title); });
    return paginate(albums, p, PAGE_SIZE);
  }

  const paged = paginate(files, p, PAGE_SIZE);
  return { isEnd: paged.isEnd, data: mapFilesToMusicItems(paged.data) };
}

async function searchPlaylists(query, page) {
  const files = await ensureFileCache();
  const uv = getUserVars();
  const treeMode = String((uv && uv.playlistTree) || "1") !== "0";
  const spList = cachedData.searchPathList && cachedData.searchPathList.length ? cachedData.searchPathList : ["/"];
  const sheetMap = new Map();

  if (treeMode) {
    const treeKey = spList.join(",");
    let treeSheets;
    if (cachedData.treeCache && cachedData.treeCache.ref === files && cachedData.treeCache.key === treeKey) {
      treeSheets = cachedData.treeCache.sheets;
    } else {
      treeSheets = buildTreeSheets(spList, files);
      cachedData.treeCache = { ref: files, key: treeKey, sheets: treeSheets };
    }
    treeSheets.forEach(function (s) {
      sheetMap.set(s.id, { id: s.id, title: s.title, artist: PLUGIN_NAME, __order: s.order });
    });
  } else {
    files.forEach(function (file) {
      if (!file.filename) return;
      const parts = file.filename.split("/");
      parts.pop();
      const folderPath = parts.join("/") || "/";
      const folderName = parts[parts.length - 1] || "根目录";
      if (!sheetMap.has(folderPath)) {
        sheetMap.set(folderPath, { id: folderPath, title: folderName, artist: PLUGIN_NAME });
      }
    });
    spList.forEach(function (rawSp) {
      const sp = normalizeWebdavPath(rawSp);
      const prefix = sp === "/" ? "/" : sp + "/";
      files.forEach(function (file) {
        if (!file.filename || file.filename.indexOf(prefix) !== 0) return;
        const rest = file.filename.slice(prefix.length);
        if (rest.indexOf("/") === -1) return;
        const seg = rest.split("/")[0];
        if (!seg) return;
        const folderPath = sp === "/" ? "/" + seg : sp + "/" + seg;
        if (!sheetMap.has(folderPath)) {
          sheetMap.set(folderPath, { id: folderPath, title: seg, artist: PLUGIN_NAME });
        }
      });
    });
  }

  const allSheets = Array.from(sheetMap.values());
  if (treeMode) {
    allSheets.sort(function (a, b) { return a.__order - b.__order; });
    allSheets.forEach(function (x) { delete x.__order; });
  }
  const filteredSheets = filterByQuery(allSheets, query, function (sheet) { return sheet.title + " " + sheet.id; });
  return paginate(filteredSheets, page, PAGE_SIZE);
}

// 专辑：只列“直接包含音频文件”的文件夹（不含子目录、不列中间层容器）
async function searchAlbums(query, page) {
  const files = await ensureFileCache();
  const folderMap = new Map();
  files.forEach(function (file) {
    if (!file.filename) return;
    const parts = file.filename.split("/");
    parts.pop();
    const folderPath = parts.join("/") || "/";
    const folderName = parts[parts.length - 1] || "根目录";
    if (!folderMap.has(folderPath)) {
      folderMap.set(folderPath, { id: folderPath, title: folderName, artist: PLUGIN_NAME });
    }
  });
  const arr = Array.from(folderMap.values());
  arr.sort(function (a, b) { return naturalCompare(a.title, b.title); });
  const filtered = filterByQuery(arr, query, function (x) { return x.title + " " + x.id; });
  return paginate(filtered, page, PAGE_SIZE);
}

async function search(query, page, type) {
  const p = page && page > 0 ? page : 1;
  if (type === "music") return searchMusic(query, p);
  if (type === "artist") return searchArtists(query, p);
  if (type === "album") return searchAlbums(query, p);
  if (type === "sheet" || type === "playlist") return searchPlaylists(query, p);

  if (type === "lyric") {
    if (p > 1) return { isEnd: true, data: [] };
    const musicRes = await searchMusic(query, 1);
    const candidates = (musicRes.data || []).slice(0, 3);
    const settled = await Promise.all(candidates.map(async function (item) {
      try {
        const lrcObj = await getLyric(item);
        if (lrcObj && lrcObj.rawLrc) {
          return {
            title: item.title,
            artist: item.artist,
            // 合成 id，避免与当前歌曲 id 相同而被 MusicFree 判定为“不能关联到自身”
            id: "lyr1:" + item.id,
            rawLrc: lrcObj.rawLrc,
            rawLrcTxt: stripLrcTimestamps(lrcObj.rawLrc),
            translation: lrcObj.translation || undefined
          };
        }
      } catch (e) {}
      return null;
    }));
    const lyricsList = settled.filter(Boolean).slice(0, 3);
    return { isEnd: true, data: lyricsList };
  }

  return { isEnd: true, data: [] };
}

module.exports = {
  platform: PLUGIN_NAME,
  author: "yiano",
  description: "使用此插件前先配置用户变量",
  userVariables: [
    { key: "url", name: "WebDAV地址", hint: "例如: https://example.com/dav" },
    { key: "username", name: "用户名", hint: "匿名访问可留空" },
    { key: "password", name: "密码", type: "password", hint: "匿名访问可留空" },
    { key: "searchPath", name: "存放歌曲的路径", hint: "多个路径用逗号分隔，例如: /Music,/Audio" },
    { key: "globalOffset", name: "全局歌词偏移(ms)", hint: "例如: 500(提前半秒) 或 -500(推迟半秒)，默认为 0" },
    { key: "sortOrder", name: "排序方式(填数字)", hint: "1=修改时间新→旧(默认)  2=旧→新  3=名称升序  4=名称降序  5=服务器顺序" },
    { key: "filenameFormat", name: "文件名格式(填数字)", hint: "1=歌名-歌手(默认，如 青花瓷 - 周杰伦)  2=歌手-歌名(如 周杰伦 - 青花瓷)" },
    { key: "playlistTree", name: "目录树编号模式", hint: "1=歌单按目录层级编号显示(1 / 1.1 / 1.1.2，默认)；0=旧的平铺模式" },
    { key: "searchAliases", name: "搜索别名(可选)", hint: "格式：夜鹿=ヨルシカ|Yorushika；多组用分号(;)隔开。搜索任一名都能命中彼此" },
    { key: "scanConcurrency", name: "扫描并发数(可选)", hint: "默认 8，范围 1-32；自建 NAS / 宽松网盘可填 12-24，遇限流自动降速重试" }
  ],
  version: "1.0.4",
  srcUrl: "https://raw.githubusercontent.com/yiano/musicfree-webdav-tag/main/webdav_tag.js",
  supportedSearchType: ["music", "lyric", "playlist", "album", "artist"],

  search: search,
  getTopLists: getTopLists,
  getTopListDetail: getTopListDetail,
  getPlaylistInfo: getPlaylistInfo,
  getMusicSheetInfo: getPlaylistInfo,
  getAlbumInfo: getAlbumInfo,
  getArtistWorks: getArtistWorks,
  getMediaSource: getMediaSource,
  getMusicInfo: getMusicInfo,
  getLyric: getLyric
};
