/* ⚠️ AI 生成插件（AI-generated plugin）：本插件由 AI 辅助编写，仅供学习与自用，请自行评估风险。 */
/* MusicFree WebDAV 插件（读取内嵌标签歌词 / 专辑名）
 * 仅适用于 <歌曲名 - 歌手.扩展名> 的文件名格式，否则可能歌名歌手位置相反
 * 专辑名与歌词优先读取音频文件内嵌标签，读取不到时建议再装一个音源来搜歌词
 * 全局 offset 填正数提前、负数推迟
 *
 * 基于 [https://gitee.com/maotoumao/MusicFreePlugins] 及 [https://gitee.com/mcck-tools/other/raw/master/musicfree/webdav.js] 修改
 *
 * V0.4.0 更新（适配 MusicFree 1.0.1+ 逐字歌词）:
 * 1. 新歌词引擎 processLyric：解析后同时产出 行级原始歌词 rawLrc、译文 translation 与结构化逐字歌词 lines
 * 2. 逐字解析支持：行内逐字 LRC（[mm:ss.xxx]桃[mm:ss.xxx]花…，QQ/酷狗导出常见）、增强型 LRC（<mm:ss.xx> 逐字标签）、QRC（(start,dur) 逐字）、KRC（<off,dur,0> 逐字）、标准 LRC
 * 3. 逐字时间全部换算成"从曲目 0ms 起的绝对毫秒"，并已把 [offset:] 与全局 offset 一并算入（符合插件协议）
 * 4. 仅当确实解析到逐字时间轴时才返回 lines；只有行级歌词时照常只返回 rawLrc，避免旧版/降级体验变差
 * 5. 译文自动识别：日文/韩文/中文原文与纯拉丁译文自动区分（修正旧版中英对照颠倒的问题）
 * 6. rawLrc 不再依赖 [offset:] 标签，偏移直接写入每行时间戳，兼容性更好
 * 7. 其余能力保留：纯文件名或完整路径作 ID、歌单/专辑 TAB 搜索、专辑名从标签读取
 *
 * V0.9.1 更新（适配 MusicFree 1.0.2）:
 * 1. 修复 LDDC 行内逐字双语歌词「译文错位」：译文行时间比下一句原文早 10ms 会被归到下一句，
 *    检测到这种模式后按文件顺序把译文行归回上一句原文
 * 2. 原文/译文按文件行序判定（双语 LRC 原文在前、译文在后），中/英/日都正确
 * 3. 罗马音：支持与原文同一时间戳、或写在上一句结束时间（LDDC 写法）的纯拉丁行
 */

"use strict";

const { createClient, AuthType } = require("webdav");
let axios = null;
try { axios = require("axios"); } catch (e) { axios = null; }
let lastHttpError = "";
let FILENAME_FORMAT = "title-artist";

let cachedData = {
  client: null,
  url: null,
  username: null,
  password: null,
  searchPath: null,
  searchPathList: null,
  cacheFileList: null,
  lastFetchTime: 0,
  lyric: {},
  fileMetaMap: {}
};

const CACHE_TTL = 60 * 60 * 1000;
const RANGE_BYTES = 1048575; // 读取文件头部 1MB 用于解析标签

function toBase64(str) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
  let output = "";
  let block = 0, charCode, idx = 0, map = chars;

  let utf8Str = "";
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c < 128) {
      utf8Str += String.fromCharCode(c);
    } else if (c > 127 && c < 2048) {
      utf8Str += String.fromCharCode((c >> 6) | 192);
      utf8Str += String.fromCharCode((c & 63) | 128);
    } else {
      utf8Str += String.fromCharCode((c >> 12) | 224);
      utf8Str += String.fromCharCode(((c >> 6) & 63) | 128);
      utf8Str += String.fromCharCode((c & 63) | 128);
    }
  }

  for (let i = 0; utf8Str.charAt(i | 0) || (map = "=", i % 1); output += map.charAt(63 & block >> 8 - i % 1 * 8)) {
    charCode = utf8Str.charCodeAt(i += 3 / 4);
    block = block << 8 | charCode;
  }
  return output;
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

function smartDecode(bytes, defaultEncoding) {
  if (!bytes || !bytes.length) return "";
  defaultEncoding = defaultEncoding || "utf-8";

  let enc = defaultEncoding;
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

  const slice = bytes.subarray(start);

  try {
    if (typeof TextDecoder !== "undefined") {
      const decoder = new TextDecoder(enc, { fatal: false, ignoreBOM: true });
      const decoded = decoder.decode(slice);
      return cleanDecodedString(decoded);
    }
  } catch (e) {}

  let text = "";
  if (enc === "utf-16le") {
    for (let i = 0; i + 1 < slice.length; i += 2) {
      text += String.fromCharCode(slice[i] | (slice[i + 1] << 8));
    }
  } else if (enc === "utf-16be") {
    for (let i = 0; i + 1 < slice.length; i += 2) {
      text += String.fromCharCode((slice[i] << 8) | slice[i + 1]);
    }
  } else {
    for (let i = 0; i < slice.length;) {
      const b1 = slice[i++];
      if (b1 < 0x80) {
        text += String.fromCharCode(b1);
      } else if ((b1 >> 5) === 0x06 && i < slice.length) {
        text += String.fromCharCode(((b1 & 0x1F) << 6) | (slice[i++] & 0x3F));
      } else if ((b1 >> 4) === 0x0E && i + 1 < slice.length) {
        text += String.fromCharCode(((b1 & 0x0F) << 12) | ((slice[i++] & 0x3F) << 6) | (slice[i++] & 0x3F));
      } else if (i < slice.length) {
        i++;
      }
    }
  }

  return cleanDecodedString(text);
}

function cleanDecodedString(str) {
  if (!str) return "";
  return str
    .replace(/^[\uFEFF\uFFFE]+/, "")
    .replace(/\0/g, "").replace(/[\u0085\u2028\u2029\u200B]/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
}

function formatMusicInfo(basename) {
  let name = basename || "";
  const dotIndex = name.lastIndexOf(".");
  let ext = "";
  if (dotIndex !== -1) {
    ext = name.substring(dotIndex + 1).toUpperCase();
    name = name.substring(0, dotIndex);
  }

  name = name.replace(/(_hires|_lossless|\[hires\]|\[flac\])$/i, "").trim();

  let title = name;
  let artist = "未知作者";
  if (name.includes(" - ")) {
    const parts = name.split(" - ");
    if (FILENAME_FORMAT === "artist-title") {
      artist = parts[0].trim();
      title = parts.slice(1).join(" - ").trim();
    } else {
      title = parts[0].trim();
      artist = parts.slice(1).join(" - ").trim();
    }
  }

  return { title: title, artist: artist, ext: ext };
}

function parseEmbeddedMetadata(arrayBuffer) {
  const result = { lyric: null, album: null };
  try {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);

    // 兼容「ID3v2 头 + FLAC」这种不规范文件：定位真正的 fLaC 起始位置
    let flacPos = -1;
    if (bytes.length >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4C && bytes[2] === 0x61 && bytes[3] === 0x43) {
      flacPos = 0;
    } else if (bytes.length >= 14 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      const tagSize = ((bytes[6] & 0x7F) << 21) | ((bytes[7] & 0x7F) << 14) | ((bytes[8] & 0x7F) << 7) | (bytes[9] & 0x7F);
      let pos = 10 + tagSize;
      if (bytes[5] & 0x10) pos += 10;
      if (pos + 4 <= bytes.length && bytes[pos] === 0x66 && bytes[pos + 1] === 0x4C && bytes[pos + 2] === 0x61 && bytes[pos + 3] === 0x43) {
        flacPos = pos;
      }
    }

    function findFromComments(comments) {
      for (let c of comments) {
        if (/^(lyrics|unsyncedlyrics|lyric)=/i.test(c) && !result.lyric) {
          result.lyric = c.replace(/^(lyrics|unsyncedlyrics|lyric)=/i, "").trim();
        }
        if (/^album=/i.test(c) && !result.album) {
          result.album = c.replace(/^album=/i, "").trim();
        }
      }
    }

    if (flacPos >= 0) {
      let offset = flacPos + 4;
      while (offset + 4 <= bytes.length) {
        const isLast = (bytes[offset] & 0x80) !== 0;
        const type = bytes[offset] & 0x7F;
        const len = (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
        offset += 4;
        if (offset + len > bytes.length) break;

        if (type === 4) {
          let p = offset;
          const vendorLen = view.getUint32(p, true);
          p += 4 + vendorLen;
          if (p + 4 <= offset + len) {
            const userCommentsLen = view.getUint32(p, true);
            p += 4;
            const comments = [];
            for (let i = 0; i < userCommentsLen; i++) {
              if (p + 4 > offset + len) break;
              const cLen = view.getUint32(p, true);
              p += 4;
              if (p + cLen > offset + len) break;
              comments.push(smartDecode(bytes.subarray(p, p + cLen), "utf-8"));
              p += cLen;
            }
            findFromComments(comments);
          }
        }
        if (isLast) break;
        offset += len;
      }
      return result;
    }

    if (bytes[0] === 0x4F && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
      for (let i = 0; i < bytes.length - 7; i++) {
        if (bytes[i] === 0x03 && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x6F &&
            bytes[i + 3] === 0x72 && bytes[i + 4] === 0x62 && bytes[i + 5] === 0x69 && bytes[i + 6] === 0x73) {
          let p = i + 7;
          if (p + 4 > bytes.length) break;
          const vendorLen = view.getUint32(p, true);
          p += 4 + vendorLen;
          if (p + 4 > bytes.length) break;
          const count = view.getUint32(p, true);
          p += 4;
          const comments = [];
          for (let k = 0; k < count; k++) {
            if (p + 4 > bytes.length) break;
            const cLen = view.getUint32(p, true);
            p += 4;
            if (p + cLen > bytes.length) break;
            comments.push(smartDecode(bytes.subarray(p, p + cLen), "utf-8"));
            p += cLen;
          }
          findFromComments(comments);
          return result;
        }
      }
    }

    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      const id3Version = bytes[3];
      let offset = 10;
      while (offset + 10 <= bytes.length) {
        let frameID = "";
        for (let fi = 0; fi < 4; fi++) frameID += String.fromCharCode(bytes[offset + fi]);
        if (!/^[A-Z0-9]{4}$/.test(frameID)) break;

        let frameSize = (id3Version === 4)
          ? ((bytes[offset + 4] << 21) | (bytes[offset + 5] << 14) | (bytes[offset + 6] << 7) | bytes[offset + 7])
          : view.getUint32(offset + 4, false);

        offset += 10;
        if (offset + frameSize > bytes.length) break;

        if (frameID === "TALB" && !result.album) {
          const encodingType = bytes[offset];
          const rawPayload = bytes.subarray(offset + 1, offset + frameSize);
          const defaultEnc = (encodingType === 1 || encodingType === 2) ? "utf-16le" : (encodingType === 3 ? "utf-8" : "gbk");
          result.album = smartDecode(rawPayload, defaultEnc);
        } else if (frameID === "USLT" && !result.lyric) {
          const encodingType = bytes[offset];
          const defaultEnc = (encodingType === 1 || encodingType === 2) ? "utf-16le" : (encodingType === 3 ? "utf-8" : "gbk");
          let p = offset + 4;
          while (p < offset + frameSize && bytes[p] !== 0) p++;
          p++;
          if ((encodingType === 1 || encodingType === 2) && bytes[p] === 0) p++;

          if (p < offset + frameSize) {
            result.lyric = smartDecode(bytes.subarray(p, offset + frameSize), defaultEnc);
          }
        }
        offset += frameSize;
      }
      return result;
    }

    for (let i = 0; i < bytes.length - 8; i++) {
      if (bytes[i] === 0xA9 && bytes[i + 1] === 0x6C && bytes[i + 2] === 0x79 && bytes[i + 3] === 0x72) {
        let p = i + 4;
        if (p + 16 <= bytes.length) {
          const dataLen = view.getUint32(p, false);
          if (smartDecode(bytes.subarray(p + 4, p + 8), "ascii") === "data" && dataLen > 16) {
            result.lyric = smartDecode(bytes.subarray(p + 16, p + dataLen), "utf-8");
          }
        }
      }
      if (bytes[i] === 0xA9 && bytes[i + 1] === 0x61 && bytes[i + 2] === 0x6C && bytes[i + 3] === 0x62) {
        let p = i + 4;
        if (p + 16 <= bytes.length) {
          const dataLen = view.getUint32(p, false);
          if (smartDecode(bytes.subarray(p + 4, p + 8), "ascii") === "data" && dataLen > 16) {
            result.album = smartDecode(bytes.subarray(p + 16, p + dataLen), "utf-8");
          }
        }
      }
    }

    if (smartDecode(bytes.subarray(0, 8), "ascii") === "APETAGEX") {
      let p = 32;
      while (p + 8 <= bytes.length) {
        const valLen = view.getUint32(p, true);
        p += 8;
        let keyEnd = p;
        while (keyEnd < bytes.length && bytes[keyEnd] !== 0) keyEnd++;
        const key = smartDecode(bytes.subarray(p, keyEnd), "ascii");
        p = keyEnd + 1;
        if (p + valLen > bytes.length) break;

        if (key.toLowerCase() === "lyrics") {
          result.lyric = smartDecode(bytes.subarray(p, p + valLen), "utf-8");
        } else if (key.toLowerCase() === "album") {
          result.album = smartDecode(bytes.subarray(p, p + valLen), "utf-8");
        }
        p += valLen;
      }
    }

  } catch (e) {
    console.log("[WebDAV Meta] 解析异常:", e);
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
  let latin = 0, other = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) latin++;
    else if (c > 32) other++;
  }
  if (other === 0) return 1;
  return 2;
}

// 判断是否像罗马音/拼音行（LDDC 写出的罗马音是小写字母+空格/连字符/撇号）
function isLikelyRomaji(t) {
  const x = (t || "").trim();
  if (!x) return false;
  if (!/[a-z]/.test(x)) return false;
  return /^[a-z][a-z\s'’\-]*$/.test(x);
}

// 增强型 LRC：文字在标签之后，如 <00:01.00>你<00:01.50>好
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
  for (let i = 0; i < cuts.length; i++) {
    const startText = cuts[i].index + cuts[i].len;
    const endText = (i + 1 < cuts.length) ? cuts[i + 1].index : content.length;
    segs.push({ ms: cuts[i].ms, text: content.slice(startText, endText) });
  }
  if (pre) {
    if (segs.length) segs[0].text = pre + segs[0].text;
    else segs.push({ ms: lineStartMs, text: pre });
  }
  while (segs.length && segs[segs.length - 1].text === "") segs.pop();
  return segs.length ? segs : null;
}

// KRC：文字在标签之后，如 <0,300,0>你<300,500,0>好（偏移相对行首）
function parseKrcWords(content, lineStartMs) {
  const re = /<(\d+),(\d+),(\d+)>/g;
  const cuts = [];
  let m;
  while ((m = re.exec(content)) !== null) {
    cuts.push({ index: m.index, len: m[0].length, offset: parseInt(m[1], 10) || 0 });
  }
  if (!cuts.length) return null;
  const segs = [];
  const pre = content.slice(0, cuts[0].index);
  for (let i = 0; i < cuts.length; i++) {
    const startText = cuts[i].index + cuts[i].len;
    const endText = (i + 1 < cuts.length) ? cuts[i + 1].index : content.length;
    segs.push({ ms: lineStartMs + cuts[i].offset, text: content.slice(startText, endText) });
  }
  if (pre) {
    if (segs.length) segs[0].text = pre + segs[0].text;
    else segs.push({ ms: lineStartMs, text: pre });
  }
  while (segs.length && segs[segs.length - 1].text === "") segs.pop();
  return segs.length ? segs : null;
}

// QRC：文字在标签之前，如 你(0,300)好(300,500)（偏移相对行首）
function parseQrcWords(content, lineStartMs) {
  const re = /\((\d+),(\d+)\)/g;
  const cuts = [];
  let m;
  while ((m = re.exec(content)) !== null) {
    cuts.push({ index: m.index, len: m[0].length, offset: parseInt(m[1], 10) || 0 });
  }
  if (!cuts.length) return null;
  const segs = [];
  let prevEnd = 0;
  for (let i = 0; i < cuts.length; i++) {
    const txt = content.slice(prevEnd, cuts[i].index);
    segs.push({ ms: lineStartMs + cuts[i].offset, text: txt });
    prevEnd = cuts[i].index + cuts[i].len;
  }
  const tail = content.slice(prevEnd);
  if (tail) {
    if (segs.length) segs[segs.length - 1].text += tail;
    else segs.push({ ms: lineStartMs, text: tail });
  }
  while (segs.length && segs[0].text === "") segs.shift();
  return segs.length ? segs : null;
}

function cleanLyricText(t) {
  if (!t) return "";
  let s = t;
  s = s.replace(/<\d{1,3}:\d{1,2}(?:\.\d+)?>/g, "");
  s = s.replace(/<\d+,\d+,\d+>/g, "");
  s = s.replace(/\(\d+,\d+\)/g, "");
  s = s.replace(/\[\d{1,3}:\d{1,2}(?:\.\d+)?\]/g, "");
  return s.trim();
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
      const w0 = parseEnhancedWords(line, 0);
      if (w0 && w0.length) {
        const txt0 = w0.map(function (w) { return w.text; }).join("");
        if (txt0) return [{ ms: w0[0].ms, text: txt0, words: w0, end: null }];
      }
    }
    return null;
  }

  // 判断是否为"行内逐字"：[00:00.00]桃[00:00.04]花…（标签之间夹着文字）
  let inline = false;
  for (let i = 1; i < tags.length; i++) {
    const between = line.slice(tags[i - 1].index + tags[i - 1].len, tags[i].index);
    if (between !== "" && between.trim() !== "") { inline = true; break; }
  }

  if (inline) {
    const segs = [];
    for (let i = 0; i < tags.length; i++) {
      const startText = tags[i].index + tags[i].len;
      const endText = (i + 1 < tags.length) ? tags[i + 1].index : line.length;
      const txt = line.slice(startText, endText).replace(/<[^>]+>/g, "");
      if (txt === "") continue;
      segs.push({ ms: tags[i].ms, text: txt });
    }
    if (!segs.length) return null;
    const text = segs.map(function (x) { return x.text; }).join("");
    if (!text.trim()) return null;
    return [{ ms: segs[0].ms, text: text, words: segs.length > 1 ? segs : null, end: null }];
  }

  // 行首连续多个标签 => 同一句在多个时间点重复
  const starts = tags.map(function (t) { return t.ms; });
  const last = tags[tags.length - 1];
  let rest = line.slice(last.index + last.len);
  let words = null;
  if (/<\d{1,3}:\d{1,2}(?:\.\d+)?>/.test(rest)) {
    words = parseEnhancedWords(rest, starts[0]);
  }
  let text = words ? words.map(function (w) { return w.text; }).join("") : cleanLyricText(rest);
  if (!text) return null;
  const parts = [];
  for (let i = 0; i < starts.length; i++) parts.push({ ms: starts[i], text: text, words: words, end: null });
  return parts;
}

function buildFragments(rec) {
  const ws = rec.words;
  if (!ws || !ws.length || ws.length > 300) return null;
  const frags = [];
  let prev = -1;
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (typeof w.text !== "string") return null;
    let st = Math.round(w.adj);
    if (!isFinite(st)) return null;
    if (st < rec.adj) st = rec.adj;
    if (rec.end && st > rec.end) st = rec.end;
    if (st < prev) return null;
    prev = st;
    frags.push({ start: st, text: w.text });
  }
  for (let i = 0; i < frags.length; i++) {
    if (i + 1 < frags.length && frags[i + 1].start >= frags[i].start) {
      frags[i].end = frags[i + 1].start;
    } else if (rec.end && frags[i].start <= rec.end) {
      frags[i].end = rec.end;
    }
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
// 形如 "Yorushika)" "(" 这类拉丁/符号碎片，可并入正在重排的竖排行
function isLatinFragment(text) {
  const s = (text || "").trim();
  if (!s) return false;
  if (tokenLen(s) > 18) return false;
  if (/[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/.test(s)) return false;
  return /[A-Za-z]/.test(s);
}

// 把"每个字占一行"的竖排歌词重排成一行一句，并把每字时间作为逐字片段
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
      frags.push({ ms: rec.ms, adj: rec.adj, text: rec.text });
      curText += rec.text;
      curLen += n;
      lastAdj = rec.adj;
      if (compact) compactCount++;
      j++;
    }

    if (compactCount >= 4 && frags.length >= compactCount) {
      out.push({ ms: frags[0].ms, adj: frags[0].adj, text: curText, words: frags, end: null });
      i = j;
    } else {
      out.push(records[i]);
      i++;
    }
  }
  return out.length ? out : records;
}

function processLyric(raw, userOffsetSetting) {
  if (!raw) return { rawLrc: "", translation: "", lines: undefined };

  let text = String(raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[\u0085\u2028\u2029\u200B]/g, "").replace(/<br\s*\/?>/gi, "").replace(/\u00A0/g, " ");

  let baseOffset = 0;
  const offM = text.match(/\[offset\s*:\s*([+-]?\d+)\]/i);
  if (offM) baseOffset = parseInt(offM[1], 10) || 0;
  const user = parseInt(userOffsetSetting, 10) || 0;
  const finalOffset = -baseOffset - user; // [offset:] 按标准(正值=歌词提前)；全局 offset 正数=提前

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
      if (p && p.text) { p.ridx = records.length; records.push(p); }
    }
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

  // LDDC 会把罗马音行的时间写成「上一句的结束时间」，这里按文件顺序把它归位到同一句的起始时间
  let hasKanaAny = false;
  for (let i = 0; i < records.length; i++) {
    if (RE_KANA.test(records[i].text)) { hasKanaAny = true; break; }
  }
  if (hasKanaAny) {
    let lastStart = null;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (isLikelyRomaji(r.text)) {
        if (lastStart != null) r.adj = lastStart;
        continue;
      }
      lastStart = r.adj;
    }
  }

  // 修复 LDDC 行内逐字双语格式的「译文错位」：这类文件把译文行写在「下一句原文开始前 10ms」，
  // 按时间分组时会被归到下一句，导致原文/译文整体错位。检测到这种模式后，把译文行归回上一句原文。
  {
    const hasWordsAny = records.some(function (r) { return r.words && r.words.length; });
    if (hasWordsAny) {
      let shifted = 0;
      for (let i = 0; i < records.length - 1; i++) {
        const cur = records[i], nxt = records[i + 1];
        if (!(cur.words && cur.words.length) && nxt.words && nxt.words.length) {
          const g = nxt.adj - cur.adj;
          if (g > 0 && g <= 60) shifted++;
        }
      }
      if (shifted >= 3) {
        let lastWordsStart = null;
        for (let i = 0; i < records.length; i++) {
          const cur = records[i];
          if (cur.words && cur.words.length) { lastWordsStart = cur.adj; continue; }
          if (lastWordsStart != null) cur.adj = lastWordsStart;
        }
      }
    }
  }

  records.sort(function (a, b) { return a.adj - b.adj || (a.ridx || 0) - (b.ridx || 0); });
  records = reconstructVerticalLines(records);

  // 按时间聚组（同句的原文/译文落在同一组）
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

  const entries = []; // { orig, trans, rom }
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const uniq = [];
    const seen = {};
    for (let k = 0; k < g.length; k++) {
      if (!seen[g[k].text]) { seen[g[k].text] = 1; uniq.push(g[k]); }
    }
    if (uniq.length === 1) {
      entries.push({ orig: uniq[0], trans: "", rom: "" });
    } else {
      // 原文取「文件里先出现的那行」：双语 LRC 通例是原文在前、译文在后（中/英/日皆适用）
      const best = 0;
      const origScore = textScore(uniq[best].text);
      const transArr = [];
      const romArr = [];
      for (let k = 0; k < uniq.length; k++) {
        if (k === best) continue;
        // 原文为日/中/韩时，同句的纯拉丁行当作罗马音/拼音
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

  let lines;
  if (hasWord && entries.length > 0 && entries.length <= 3000) {
    lines = [];
    for (let i = 0; i < entries.length; i++) {
      const o = entries[i].orig;
      const item = { start: o.adj };
      if (o.end != null) item.end = o.end;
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
  }

  return {
    rawLrc: rawLines.join("\n"),
    translation: transLines.join("\n"),
    romanization: romLines.join("\n"),
    lines: lines
  };
}

/* ==================== WebDAV 逻辑 ==================== */

function getClient() {
  const userVars = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
  const fmtRaw = String((userVars && userVars.filenameFormat) || "").trim().toLowerCase();
  FILENAME_FORMAT = (fmtRaw === "2" || fmtRaw.indexOf("artist") === 0) ? "artist-title" : "title-artist";
  const url = userVars.url;
  const username = userVars.username;
  const password = userVars.password;
  const searchPath = userVars.searchPath;

  if (!url || !username || !password) return null;

  const configChanged = (
    cachedData.url !== url ||
    cachedData.username !== username ||
    cachedData.password !== password ||
    cachedData.searchPath !== searchPath
  );

  if (configChanged || !cachedData.client) {
    cachedData = {
      client: null,
      url: url,
      username: username,
      password: password,
      searchPath: searchPath || null,
      searchPathList: searchPath ? searchPath.split(",").map(function (p) { return p.trim(); }).filter(Boolean) : ["/"],
      cacheFileList: null,
      lastFetchTime: 0,
      lyric: {},
      fileMetaMap: {}
    };

    try {
      cachedData.client = createClient(url, {
        authType: AuthType.Password,
        username: username,
        password: password
      });
    } catch (error) {
      return null;
    }
  }

  return cachedData.client;
}

// 并发限流器：限制同时进行的目录请求数，避免拖垮服务器
function makeLimiter(n) {
  let active = 0;
  const queue = [];
  function run() {
    while (active < n && queue.length) {
      const job = queue.shift();
      active++;
      Promise.resolve().then(job.fn).then(function (v) { job.resolve(v); }, function (e) { job.reject(e); }).then(function () { active--; run(); });
    }
  }
  return function (fn) {
    return new Promise(function (resolve, reject) {
      queue.push({ fn: fn, resolve: resolve, reject: reject });
      run();
    });
  };
}
const SCAN_CONCURRENCY = 4;
const scanLimit = makeLimiter(SCAN_CONCURRENCY);

function isAudioItem(item) {
  return (item.mime && item.mime.indexOf("audio") === 0) ||
    /\.(mp3|flac|m4a|aac|wav|ogg|opus|ape|wma)$/i.test(item.filename || item.basename || "");
}

// 递归扫描：子目录并发（总并发受 scanLimit 限制）
async function getAudioFilesFromDirectory(client, path, recursive) {
  const out = [];
  async function walk(p) {
    let items = [];
    try {
      items = await scanLimit(function () { return client.getDirectoryContents(p); });
    } catch (e) {
      return;
    }
    const dirs = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type === "directory") {
        if (recursive) dirs.push(item.filename);
      } else if (item.type === "file" && isAudioItem(item)) {
        out.push(item);
      }
    }
    if (dirs.length) {
      await Promise.all(dirs.map(function (d) { return walk(d); }));
    }
  }
  await walk(path);
  return out;
}

// ---------- 排序 ----------
function getSortMode() {
  const v = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
  const raw = String((v && v.sortOrder) || "").trim().toLowerCase();
  const map = { "1": "mtime-desc", "2": "mtime-asc", "3": "name", "4": "name-desc", "5": "path" };
  return map[raw] || raw || "mtime-desc";
}
function fileTimeMs(file) {
  const raw = file && (file.lastmod || file.mtime || file.modified || file.lastModified);
  if (!raw) return 0;
  if (typeof raw === "number") return raw;
  const t = Date.parse(raw);
  return isNaN(t) ? 0 : t;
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
    // mtime：默认新→旧
    arr.sort(function (a, b) { return fileTimeMs(b) - fileTimeMs(a); });
    if (m.indexOf("asc") !== -1) arr.reverse();
  }
  return arr;
}

// 根据目录结构生成带层级编号（1 / 1.1 / 1.1.2）的歌单列表
function buildTreeSheets(spList, files) {
  const out = [];
  let counter = 0;
  (spList || ["/"]).forEach(function (rawSp) {
    let sp = String(rawSp || "/").trim() || "/";
    if (sp.length > 1) sp = sp.replace(/\/+$/, "");
    const prefix = sp === "/" ? "/" : sp + "/";
    const dirSet = {};
    (files || []).forEach(function (f) {
      if (!f.filename) return;
      if (f.filename.indexOf(prefix) !== 0) return;
      const segs = f.filename.slice(prefix.length).split("/");
      segs.pop();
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
    walk(sp, "");
  });
  out.sort(function (a, b) { return a.order - b.order; });
  return out;
}

function buildAlbumString(ext, size, parsedAlbum) {
  const parts = [ext || "AUDIO", formatFileSize(size)];
  if (parsedAlbum && parsedAlbum.trim()) parts.push(parsedAlbum.trim());
  return parts.join(" | ");
}

function mapFileToMusicItem(file) {
  const fullPathId = file.filename || file.basename;
  const pureName = file.basename || (file.filename ? file.filename.split("/").pop() : "unknown");

  const info = formatMusicInfo(pureName);
  const size = file.size || (file.data && file.data.size) || 0;

  cachedData.fileMetaMap[fullPathId] = {
    ext: info.ext,
    size: size,
    album: null
  };

  return {
    title: info.title,
    id: fullPathId,
    artist: info.artist,
    album: buildAlbumString(info.ext, size, null),
    platform: "WebDAV(Tag)"
  };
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
  const uv = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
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
  function expand(token) {
    const set = {};
    set[token] = 1;
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      let hit = false;
      for (let k = 0; k < g.length; k++) {
        if (g[k].indexOf(token) !== -1 || token.indexOf(g[k]) !== -1) { hit = true; break; }
      }
      if (hit) { for (let k = 0; k < g.length; k++) set[g[k]] = 1; }
    }
    return Object.keys(set);
  }
  return function (text) {
    const hay = normSearchText(text);
    for (let ti = 0; ti < tokens.length; ti++) {
      const syns = expand(tokens[ti]);
      let ok = false;
      for (let si = 0; si < syns.length; si++) {
        if (hay.indexOf(syns[si]) !== -1) { ok = true; break; }
      }
      if (!ok) return false;
    }
    return true;
  };
}

// 统一过滤：未配置别名时用最朴素的子串匹配（与旧版行为一致，最稳）；配了别名/多词才走增强匹配
function filterByQuery(list, query, getText) {
  const q = String(query == null ? "" : query).trim();
  if (!q) return list;
  const uv = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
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

async function ensureFileCache() {
  const client = getClient();
  if (!client) return [];
  const now = Date.now();
  const cacheExpired = now - cachedData.lastFetchTime > CACHE_TTL;

  if (!cachedData.cacheFileList || cachedData.cacheFileList.length === 0 || cacheExpired) {
    const searchPaths = cachedData.searchPathList && cachedData.searchPathList.length > 0
      ? cachedData.searchPathList
      : ["/"];

    const filePromises = searchPaths.map(function (path) {
      return getAudioFilesFromDirectory(client, path, true);
    });

    try {
      const results = await Promise.allSettled(filePromises);
      const list = results
        .filter(function (r) { return r.status === "fulfilled"; })
        .reduce(function (acc, r) { return acc.concat(r.value); }, []);
      if (list.length === 0) {
        cachedData.cacheFileList = [];
        cachedData.lastFetchTime = 0;
        cachedData.sortedMode = null;
        cachedData.treeCache = null;
      } else {
        cachedData.cacheFileList = list;
        cachedData.lastFetchTime = now;
        cachedData.sortedMode = null;
        cachedData.treeCache = null;
      }
    } catch (error) {
      cachedData.cacheFileList = [];
    }
  }

  const __mode = getSortMode();
  if (cachedData.sortedMode !== __mode || !cachedData.sortedMode) {
    cachedData.cacheFileList = sortFiles(cachedData.cacheFileList || [], __mode);
    cachedData.sortedMode = __mode;
    cachedData.treeCache = null;
  }
  return cachedData.cacheFileList;
}

async function searchMusic(query) {
  await ensureFileCache();

  if (!query || query.trim() === "") {
    return { isEnd: true, data: (cachedData.cacheFileList || []).map(mapFileToMusicItem) };
  }

  const filteredFiles = filterByQuery(cachedData.cacheFileList || [], query, function (file) { return file.filename || ""; })
    .map(mapFileToMusicItem);

  return { isEnd: true, data: filteredFiles };
}

const TOP_PAGE_SIZE = 100;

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

// 排行榜：提供 全部歌曲 / 随机100 / 各路径 入口
async function getTopLists() {
  getClient();
  const spList = cachedData.searchPathList && cachedData.searchPathList.length ? cachedData.searchPathList : ["/"];
  const data = [
    { id: "@recent", title: "最近添加", mode: "recent", artist: "WebDAV(Tag)" },
    { id: "@random", title: "随机 100", mode: "random", artist: "WebDAV(Tag)" }
  ];
  spList.forEach(function (p) {
    data.push({ id: p, title: p, mode: "path", artist: "WebDAV(Tag)" });
  });
  return [{ title: "WebDAV(Tag)", data: data }];
}

async function getFolderSongs(itemId, recursive) {
  const client = getClient();
  if (!client || !itemId) return [];
  try {
    const fileItems = sortFiles(await getAudioFilesFromDirectory(client, itemId, recursive), getSortMode());
    return fileItems.map(mapFileToMusicItem);
  } catch (error) {
    return [];
  }
}

// 排行榜详情：全部/最近添加/随机100/指定路径，分页每页 100
async function getTopListDetail(topListItem, page) {
  page = page && page > 0 ? page : 1;
  if (!topListItem || !topListItem.id) return { musicList: [], isEnd: true };

  let mode = topListItem.mode || "";
  const id = topListItem.id;
  if (!mode && id.charAt(0) === "@") mode = id.slice(1);
  if (!mode) mode = "path";

  const start = (page - 1) * TOP_PAGE_SIZE;

  if (mode === "all" || mode === "recent" || mode === "random") {
    await ensureFileCache();
    if (mode === "random") {
      const pool = (cachedData.cacheFileList || []).filter(function (f) {
        return !isInstrumental(f.filename || f.basename);
      });
      const files = shuffleArray(pool.slice());
      const slice = files.slice(0, TOP_PAGE_SIZE).map(mapFileToMusicItem);
      return { musicList: slice, isEnd: true };
    }
    const files = (cachedData.cacheFileList || []).slice();
    if (mode === "recent") files.sort(function (a, b) { return fileTimeMs(b) - fileTimeMs(a); });
    const total = files.length;
    const slice = files.slice(start, start + TOP_PAGE_SIZE).map(mapFileToMusicItem);
    return { musicList: slice, isEnd: start + TOP_PAGE_SIZE >= total };
  }

  // 指定路径：递归列出并按排序，分页
  const client = getClient();
  if (!client) return { musicList: [], isEnd: true };
  try {
    const files = sortFiles(await getAudioFilesFromDirectory(client, id, true), getSortMode());
    const total = files.length;
    const slice = files.slice(start, start + TOP_PAGE_SIZE).map(mapFileToMusicItem);
    return { musicList: slice, isEnd: start + TOP_PAGE_SIZE >= total };
  } catch (e) {
    return { musicList: [], isEnd: true };
  }
}

// 歌单：递归包含子目录
async function getPlaylistInfo(playlistItem) {
  if (!playlistItem || !playlistItem.id) return { musicList: [] };
  return { musicList: await getFolderSongs(playlistItem.id, true) };
}

// 专辑：只列该文件夹直属歌曲（不含子目录）
async function getAlbumInfo(albumItem) {
  if (!albumItem || !albumItem.id) return { musicList: [] };
  return { musicList: await getFolderSongs(albumItem.id, false) };
}

function getMediaSource(musicItem) {
  const client = getClient();
  if (!client || !musicItem || !musicItem.id) return null;

  try {
    const url = client.getFileDownloadLink(musicItem.id);
    const userVars = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
    const headers = {};
    if (userVars.username != null && userVars.password != null) {
      headers["Authorization"] = "Basic " + toBase64(userVars.username + ":" + userVars.password);
    }
    return { url: url, headers: headers };
  } catch (error) {
    return null;
  }
}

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

// 服务器不支持 Range（返回 200 全文件）时，流式只读前 limit 字节并取消，避免下载整首导致取词超时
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

// 取文件头部字节：fetch 优先，失败/不可用则 axios；并对非 ASCII/含空格的 URL 自动编码重试
async function httpGetHeadBuffer(url, headers) {
  lastHttpError = "";
  const enc = normalizeUrl(url);
  const candidates = [];
  if (enc && enc !== url) candidates.push(enc);
  candidates.push(url);

  for (let ci = 0; ci < candidates.length; ci++) {
    const u = candidates[ci];
    if (typeof fetch === "function") {
      let ac = null;
      let timer = null;
      try {
        if (typeof AbortController !== "undefined") {
          ac = new AbortController();
          timer = setTimeout(function () { try { ac.abort(); } catch (e) {} }, 9000);
        }
        const res = await fetch(u, { method: "GET", headers: headers, signal: ac ? ac.signal : undefined });
        if (res && (res.ok || res.status === 206)) {
          let ab = null;
          if (res.status !== 206) ab = await readCappedBody(res, RANGE_BYTES + 1);
          if (!ab && typeof res.arrayBuffer === "function") ab = await res.arrayBuffer();
          if (ab && ab.byteLength) return ab;
          lastHttpError += ";fetch-empty";
        } else {
          lastHttpError += ";fetch-status:" + (res && res.status);
        }
      } catch (e) {
        lastHttpError += ";fetch:" + (e && e.message);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      lastHttpError += ";no-fetch";
    }
    if (axios) {
      try {
        const resp = await axios.get(u, {
          headers: headers,
          responseType: "arraybuffer",
          timeout: 8000,
          validateStatus: function (st) { return st >= 200 && st < 300; }
        });
        const ab = toArrayBuffer(resp.data);
        if (ab && ab.byteLength) return ab;
        lastHttpError += ";axios-empty";
      } catch (e) {
        lastHttpError += ";axios:" + ((e && e.response && e.response.status) || (e && e.message));
      }
    }
  }
  return null;
}

async function fetchMetaBuffer(client, fullPath) {
  const userVars = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
  const auth = "Basic " + toBase64(userVars.username + ":" + userVars.password);
  const downloadUrl = client.getFileDownloadLink(fullPath);
  return await httpGetHeadBuffer(downloadUrl, {
    "Authorization": auth,
    "Range": "bytes=0-" + RANGE_BYTES
  });
}

async function httpGetText(url, headers) {
  const enc = normalizeUrl(url);
  const candidates = [];
  if (enc && enc !== url) candidates.push(enc);
  candidates.push(url);
  for (let ci = 0; ci < candidates.length; ci++) {
    const u = candidates[ci];
    if (typeof fetch === "function") {
      try {
        const res = await fetch(u, { method: "GET", headers: headers });
        if (res && (res.ok || res.status === 206) && typeof res.text === "function") {
          const txt = await res.text();
          if (txt) return txt;
        }
      } catch (e) {}
    }
    if (axios) {
      try {
        const resp = await axios.get(u, { headers: headers, responseType: "text", timeout: 8000, validateStatus: function (st) { return st >= 200 && st < 300; } });
        if (typeof resp.data === "string") return resp.data;
      } catch (e) {}
    }
  }
  return null;
}

// 同目录同名 .lrc 旁挂歌词（内嵌标签没有时才用）
async function fetchSidecarLrc(client, fullPath) {
  const slash = fullPath.lastIndexOf("/");
  const dot = fullPath.lastIndexOf(".");
  const base = (dot > slash) ? fullPath.slice(0, dot) : fullPath;
  const uv = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
  const auth = "Basic " + toBase64(uv.username + ":" + uv.password);
  const candidates = [base + ".lrc", base + ".LRC"];
  for (let i = 0; i < candidates.length; i++) {
    try {
      const url = client.getFileDownloadLink(candidates[i]);
      const txt = await httpGetText(url, { "Authorization": auth });
      if (txt && txt.trim()) return txt;
    } catch (e) {}
  }
  return null;
}

async function getMusicInfo(musicItem) {
  if (!musicItem || !musicItem.id) return null;

  const client = getClient();
  if (!client) return null;

  const fullPath = musicItem.id;
  const userVars = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
  const globalOffset = userVars.globalOffset || 0;

  const meta = cachedData.fileMetaMap[fullPath] || {};
  if (!meta.ext) meta.ext = formatMusicInfo(fullPath).ext;

  try {
    const buffer = await fetchMetaBuffer(client, fullPath);
    if (buffer) {
      const parsed = parseEmbeddedMetadata(buffer);
      if (parsed.album) meta.album = parsed.album;
      if (parsed.lyric) {
        cachedData.lyric[fullPath] = processLyric(parsed.lyric, globalOffset);
      }
    }
  } catch (e) {}

  cachedData.fileMetaMap[fullPath] = meta;

  return Object.assign({}, musicItem, {
    album: buildAlbumString(meta.ext, meta.size, meta.album)
  });
}

async function getLyric(musicItem) {
  if (!musicItem || !musicItem.id) return { rawLrc: "" };

  let fullPath = musicItem.id;
  if (fullPath.indexOf("lyr1:") === 0) fullPath = fullPath.slice(5);

  if (cachedData.lyric[fullPath]) return cachedData.lyric[fullPath];

  const client = getClient();
  if (!client) return { rawLrc: "" };

  const userVars = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
  const globalOffset = userVars.globalOffset || 0;

  let lyricText = null;

  try {
    const buffer = await fetchMetaBuffer(client, fullPath);
    if (buffer) {
      const parsed = parseEmbeddedMetadata(buffer);
      if (parsed.album) {
        if (!cachedData.fileMetaMap[fullPath]) cachedData.fileMetaMap[fullPath] = {};
        cachedData.fileMetaMap[fullPath].album = parsed.album;
      }
      if (parsed.lyric) lyricText = parsed.lyric;
    }
  } catch (err) {}

  // 内嵌标签没有歌词时，尝试同目录同名 .lrc 旁挂文件
  if (!lyricText) {
    try { lyricText = await fetchSidecarLrc(client, fullPath); } catch (e) {}
  }

  if (lyricText) {
    const result = processLyric(lyricText, globalOffset);
    cachedData.lyric[fullPath] = result;
    return result;
  }

  return { rawLrc: "" };
}

// 拆分多人演唱（如 "孙燕姿_蔡健雅" -> ["孙燕姿","蔡健雅"]）
function splitArtists(s) {
  const raw = String(s || "").trim();
  if (!raw) return [];
  const parts = raw.split(/[_、;；,，]+/);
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

// 作者（歌手）：取「搜索结果里歌曲」的演唱者（来自文件名，可多人），返回 ArtistItem(name)
async function searchArtists(query) {
  await ensureFileCache();
  const files = cachedData.cacheFileList || [];
  const q = String(query == null ? "" : query).trim();
  const base = q ? filterByQuery(files, q, function (f) { return f.filename || ""; }) : files;
  const map = new Map();
  base.forEach(function (f) {
    const bn = f.basename || (f.filename ? f.filename.split("/").pop() : "");
    const info = formatMusicInfo(bn);
    const names = splitArtists(info.artist);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const key = name.toLowerCase();
      if (!map.has(key)) map.set(key, { id: name, name: name, platform: "WebDAV(Tag)", worksNum: 0 });
      map.get(key).worksNum++;
    }
  });
  let arr = Array.from(map.values());
  arr.sort(function (x, y) { return naturalCompare(x.name, y.name); });
  return { isEnd: true, data: arr };
}

// 作者作品：music=该歌手全部歌曲(分页)，album=这些歌曲所在专辑文件夹
async function getArtistWorks(artistItem, page, type) {
  page = page && page > 0 ? page : 1;
  if (!artistItem) return { isEnd: true, data: [] };
  const artistName = artistItem.name || artistItem.id || "";
  if (!artistName) return { isEnd: true, data: [] };
  await ensureFileCache();
  const key = String(artistName).toLowerCase();
  const files = (cachedData.cacheFileList || []).filter(function (f) {
    const bn = f.basename || (f.filename ? f.filename.split("/").pop() : "");
    const names = splitArtists(formatMusicInfo(bn).artist);
    for (let i = 0; i < names.length; i++) { if (names[i].toLowerCase() === key) return true; }
    return false;
  });

  if (type === "album") {
    const albumMap = new Map();
    files.forEach(function (f) {
      if (!f.filename) return;
      const idx = f.filename.lastIndexOf("/");
      if (idx <= 0) return;
      const folder = f.filename.slice(0, idx);
      const name = folder.split("/").pop();
      if (!albumMap.has(folder)) albumMap.set(folder, { id: folder, title: name, artist: artistName, platform: "WebDAV(Tag)" });
    });
    let albums = Array.from(albumMap.values());
    albums.sort(function (x, y) { return naturalCompare(x.title, y.title); });
    return { isEnd: true, data: albums };
  }

  const sorted = sortFiles(files, getSortMode());
  const start = (page - 1) * TOP_PAGE_SIZE;
  const slice = sorted.slice(start, start + TOP_PAGE_SIZE).map(mapFileToMusicItem);
  return { isEnd: start + TOP_PAGE_SIZE >= sorted.length, data: slice };
}

async function searchPlaylists(query) {
  await ensureFileCache();
  const uv = env.getUserVariables ? env.getUserVariables() : (env.userVariables || {});
  const treeMode = String((uv && uv.playlistTree) || "1") !== "0";
  const spList = cachedData.searchPathList && cachedData.searchPathList.length ? cachedData.searchPathList : ["/"];
  const sheetMap = new Map();

  if (treeMode) {
    const treeKey = spList.join(",");
    let treeSheets;
    if (cachedData.treeCache && cachedData.treeCache.ref === cachedData.cacheFileList && cachedData.treeCache.key === treeKey) {
      treeSheets = cachedData.treeCache.sheets;
    } else {
      treeSheets = buildTreeSheets(spList, cachedData.cacheFileList);
      cachedData.treeCache = { ref: cachedData.cacheFileList, key: treeKey, sheets: treeSheets };
    }
    treeSheets.forEach(function (s) {
      sheetMap.set(s.id, { id: s.id, platform: "WebDAV(Tag)", title: s.title, artist: "WebDAV(Tag)", __order: s.order });
    });
  } else {
    (cachedData.cacheFileList || []).forEach(function (file) {
      if (!file.filename) return;
      const parts = file.filename.split("/");
      parts.pop();
      const folderPath = parts.join("/") || "/";
      const folderName = parts[parts.length - 1] || "根目录";
      if (!sheetMap.has(folderPath)) {
        sheetMap.set(folderPath, { id: folderPath, platform: "WebDAV(Tag)", title: folderName, artist: "WebDAV(Tag)" });
      }
    });
    spList.forEach(function (rawSp) {
      let sp = String(rawSp || "/").trim() || "/";
      if (sp.length > 1) sp = sp.replace(/\/+$/, "");
      const prefix = sp === "/" ? "/" : sp + "/";
      (cachedData.cacheFileList || []).forEach(function (file) {
        if (!file.filename) return;
        if (file.filename.indexOf(prefix) !== 0) return;
        const rest = file.filename.slice(prefix.length);
        if (rest.indexOf("/") === -1) return;
        const seg = rest.split("/")[0];
        if (!seg) return;
        const folderPath = sp === "/" ? "/" + seg : sp + "/" + seg;
        if (!sheetMap.has(folderPath)) {
          sheetMap.set(folderPath, { id: folderPath, platform: "WebDAV(Tag)", title: seg, artist: "WebDAV(Tag)" });
        }
      });
    });
  }

  let allSheets = Array.from(sheetMap.values());
  if (treeMode) {
    allSheets.sort(function (a, b) { return a.__order - b.__order; });
    allSheets.forEach(function (x) { delete x.__order; });
  }
  const filteredSheets = filterByQuery(allSheets, query, function (sheet) { return sheet.title + " " + sheet.id; });
  return { isEnd: true, data: filteredSheets };
}

// 专辑：只列“直接包含音频文件”的文件夹（不含子目录、不列中间层容器）
async function searchAlbums(query) {
  await ensureFileCache();
  const folderMap = new Map();
  (cachedData.cacheFileList || []).forEach(function (file) {
    if (!file.filename) return;
    const parts = file.filename.split("/");
    parts.pop();
    const folderPath = parts.join("/") || "/";
    const folderName = parts[parts.length - 1] || "根目录";
    if (!folderMap.has(folderPath)) {
      folderMap.set(folderPath, { id: folderPath, platform: "WebDAV(Tag)", title: folderName, artist: "WebDAV(Tag)" });
    }
  });
  let arr = Array.from(folderMap.values());
  arr.sort(function (a, b) { return naturalCompare(a.title, b.title); });
  const filtered = filterByQuery(arr, query, function (x) { return x.title + " " + x.id; });
  return { isEnd: true, data: filtered };
}

async function search(query, page, type) {
  if (type === "music") return searchMusic(query);
  if (type === "artist") return searchArtists(query);
  if (type === "album") return searchAlbums(query);
  if (type === "sheet" || type === "playlist") return searchPlaylists(query);

  if (type === "lyric") {
    const musicRes = await searchMusic(query);
    const list = musicRes.data || [];
    const lyricsList = [];
    for (let i = 0; i < Math.min(list.length, 3); i++) {
      const item = list[i];
      const lrcObj = await getLyric(item);
      if (lrcObj && lrcObj.rawLrc) {
        // 用合成 id，避免与当前歌曲 id 完全相同而被 MusicFree 判定为“不能关联到自身”
        lyricsList.push({ title: item.title, artist: item.artist, id: "lyr1:" + item.id, rawLrc: lrcObj.rawLrc, translation: lrcObj.translation || undefined });
      }
    }
    return { isEnd: true, data: lyricsList };
  }

  return { isEnd: true, data: [] };
}

module.exports = {
  platform: "WebDAV(Tag)",
  author: "yiano",
  description: "使用此插件前先配置用户变量",
  userVariables: [
    { key: "url", name: "WebDAV地址", hint: "例如: https://example.com/dav" },
    { key: "username", name: "用户名" },
    { key: "password", name: "密码", type: "password" },
    { key: "searchPath", name: "存放歌曲的路径", hint: "多个路径用逗号分隔，例如: /Music,/Audio" },
    { key: "globalOffset", name: "全局歌词偏移(ms)", hint: "例如: 500(提前半秒) 或 -500(推迟半秒)，默认为 0" },
    { key: "sortOrder", name: "排序方式(填数字)", hint: "1=修改时间新→旧(默认)  2=旧→新  3=名称升序  4=名称降序  5=服务器顺序" },
    { key: "filenameFormat", name: "文件名格式(填数字)", hint: "1=歌名-歌手(默认，如 青花瓷 - 周杰伦)  2=歌手-歌名(如 周杰伦 - 青花瓷)" },
    { key: "playlistTree", name: "目录树编号模式", hint: "1=歌单按目录层级编号显示(1 / 1.1 / 1.1.2，默认)；0=旧的平铺模式" },
    { key: "searchAliases", name: "搜索别名(可选)", hint: "格式：夜鹿=ヨルシカ|Yorushika；多组用分号(;)隔开。搜索任一名都能命中彼此" }
  ],
  version: "0.9.1",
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
