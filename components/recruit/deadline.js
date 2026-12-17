/**
 * Recruit Deadline Date-Time Parser
 * ------------------------------------------------------------
 * 責務: 締切日時の文字列を UNIX ミリ秒へ変換するだけ。Discord/DBには依存しない。
 *       範囲（未来か・最大日数以内か）の判定は呼び出し側（prefixSyntax.js）で行う。
 *
 * 受け付ける形（NFKC正規化・小文字化した後の文字列）:
 *   日付: "2026/12/24" "2026-12-24" "12/24" "2026年12月24日" "12月24日" "24日"
 *   時刻: "21:00" "21時" "21時30分" "21時半"
 *   日付と時刻は空白1つで区切るか、「日」の直後に続けて書く（"12/24 21:00" / "12月24日21時"）。
 *   最後に空白を空けて時差を書くと、そのタイムゾーンで読む（"12/24 21:00 UTC+1" / "21:00 GMT-5" / "21:00 +09:00"）。
 *
 * 省略時の補い方（いずれも「これから来る直近の日時」になるようにする）:
 *   - 時刻を省略 → その日の 23:59
 *   - 日付を省略 → 今日。その時刻を過ぎていれば明日
 *   - 年を省略   → 今年。過ぎていれば（またはその年に無い日付なら）来年
 *   - 年月を省略 → 今月。過ぎていれば（またはその月に無い日付なら）来月
 *
 * 時差を書かなければ、呼び出し側が渡すタイムゾーン（ユーザーの /timezone の設定、未設定なら日本時間）で読む。
 */

import { DEFAULT_TIMEZONE, parseInlineOffset, zonedDate, zonedToMs } from "../../aspects/timezone.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const DATE_PATTERNS = [
  { re: /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/,      keys: ["year", "month", "day"] },
  { re: /^(\d{4})-(\d{1,2})-(\d{1,2})$/,        keys: ["year", "month", "day"] },
  { re: /^(\d{1,2})\/(\d{1,2})$/,               keys: ["month", "day"] },
  { re: /^(\d{4})年(\d{1,2})月(\d{1,2})日$/,     keys: ["year", "month", "day"] },
  { re: /^(\d{1,2})月(\d{1,2})日$/,              keys: ["month", "day"] },
  { re: /^(\d{1,2})日$/,                         keys: ["day"] },
];
const TIME_COLON_RE = /^(\d{1,2}):(\d{2})$/;
const TIME_JA_RE    = /^(\d{1,2})時(?:(\d{1,2})分|(半))?$/;
// 「日」で終わる日付の直後に時刻が続く形（"12月24日21時" / "24日21:00"）
const DATE_TIME_JOINED_RE = /^(.+日)(\d.*)$/;

function matchDate(s) {
  for (const { re, keys } of DATE_PATTERNS) {
    const m = s.match(re);
    if (!m) continue;
    const fields = {};
    keys.forEach((key, i) => { fields[key] = Number(m[i + 1]); });
    return fields;
  }
  return null;
}

function matchTime(s) {
  let m;
  if ((m = s.match(TIME_COLON_RE))) return { hour: Number(m[1]), minute: Number(m[2]) };
  if ((m = s.match(TIME_JA_RE))) {
    return { hour: Number(m[1]), minute: m[3] ? 30 : m[2] ? Number(m[2]) : 0 };
  }
  return null;
}

/** 日付部分と時刻部分に分ける。日時の形でなければ null */
function splitDateTime(s) {
  const parts = s.split(" ");
  if (parts.length === 2) {
    const date = matchDate(parts[0]);
    const time = matchTime(parts[1]);
    return date && time ? { date, time } : null;
  }
  if (parts.length !== 1) return null;

  const time = matchTime(s);
  if (time) return { date: null, time };

  const date = matchDate(s);
  if (date) return { date, time: null };

  const m = s.match(DATE_TIME_JOINED_RE);
  if (m) {
    const joinedDate = matchDate(m[1]);
    const joinedTime = matchTime(m[2]);
    if (joinedDate && joinedTime) return { date: joinedDate, time: joinedTime };
  }
  return null;
}

/** 存在する日付か（2/30 などを弾く） */
function isValidDate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * @param {string} text NFKC正規化・小文字化済みの日時文字列
 * @param {number} now  基準時刻（UNIXミリ秒）
 * @param {string} [timeZone] 時差が書かれていないときのタイムゾーン（aspects/timezone.js の形）
 * @returns {{ status: "none" } | { status: "invalid" } | { status: "ok", endAt: number }}
 *   none    = 日時の形をしていない（呼び出し側でタイトルとして扱える）
 *   invalid = 日時の形だが存在しない値（13月・25時・2/30・UTC+15 など）
 *   ok      = 解釈できた。過去や遠すぎる日時のこともあるので範囲は呼び出し側で確認する
 */
export function parseDeadlineDateTime(text, now, timeZone = DEFAULT_TIMEZONE) {
  // 最後の語が時差なら、それを外して残りを日時として読む
  let body = text;
  let zone = timeZone;
  let offsetInvalid = false;
  const lastSpace = text.lastIndexOf(" ");
  if (lastSpace > 0) {
    const offset = parseInlineOffset(text.slice(lastSpace + 1));
    if (offset.status !== "none") {
      body = text.slice(0, lastSpace);
      if (offset.status === "ok") zone = offset.timeZone;
      else offsetInvalid = true;
    }
  }

  const parsed = splitDateTime(body);
  if (!parsed) return { status: "none" };
  if (offsetInvalid) return { status: "invalid" };

  const { date, time } = parsed;
  const { hour, minute } = time ?? { hour: 23, minute: 59 };
  if (hour > 23 || minute > 59) return { status: "invalid" };

  const today = zonedDate(zone, now);
  let candidates;

  if (date?.year != null) {
    candidates = [[date.year, date.month, date.day]];
  } else if (date?.month != null) {
    candidates = [
      [today.year,     date.month, date.day],
      [today.year + 1, date.month, date.day],
    ];
  } else if (date?.day != null) {
    const next = today.month === 12 ? [today.year + 1, 1] : [today.year, today.month + 1];
    candidates = [
      [today.year, today.month, date.day],
      [...next, date.day],
    ];
  } else {
    const tomorrow = zonedDate(zone, now + DAY_MS);
    candidates = [
      [today.year, today.month, today.day],
      [tomorrow.year, tomorrow.month, tomorrow.day],
    ];
  }

  let last = null;
  for (const [y, mo, d] of candidates) {
    if (!isValidDate(y, mo, d)) continue;
    const ms = zonedToMs(zone, y, mo, d, hour, minute);
    if (ms > now) return { status: "ok", endAt: ms };
    last = ms;
  }

  // すべて過去（年を書いた過去の日時など）。範囲外として呼び出し側で弾く
  if (last != null) return { status: "ok", endAt: last };
  return { status: "invalid" };
}
