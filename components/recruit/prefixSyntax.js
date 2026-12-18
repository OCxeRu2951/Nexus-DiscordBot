/**
 * Recruit Prefix Syntax Parser
 * ------------------------------------------------------------
 * 責務: b! 以降の本文を募集パラメータへ変換するだけ。Discord/DBには依存しない。
 *
 * 構文:
 *   b!<タイトル> [@人数] [締切] [スレなし]
 *   <2行目以降は詳細（description）>
 *
 *   - @人数 : "@3" / "＠３" / "@3人"                       → capacity
 *   - 締切（どちらか。後に書いた方が有効）:
 *       締切までの時間: "30m" / "30min" / "30分" / "2h" / "2時間"
 *       締切日時: 日時の前に "~" を付ける（全角の「～」「〜」、英語の "until" も可）
 *         "~12/24 21:00" / "~21:00" / "~12/24" / "~12月24日21時" / "until 12/24 21:00"
 *         ユーザーの /timezone の設定（未設定なら日本時間）で読む。"~12/24 21:00 UTC+1" のように時差も書ける
 *         "~" は日時に続けて書く。"9時 ~ 21時" のような範囲の書き方と区別するため、単独の "~" は印にしない
 *         日本語に限らず使えるよう、印は記号にしている。日時の書き方と省略時の補い方は deadline.js を参照
 *   - スレッドを作らない: "スレなし" / "スレッドなし" / "nothread" → thread: false
 *   - いずれも1行目の「独立したトークン」の場合のみ認識する（位置は自由）。
 *     "30分だけ" のように語の一部になっているものはタイトル扱い。
 *     "~" の無い日付・時刻（"12/24" "21時"）は開催日時として書かれることが多いため、従来どおりタイトル扱い。
 *     "21時〜" のように後ろに付いた「〜」も印ではない（「21時から」の意味で使われるため）。
 *   - 全角入力はトークン単位でNFKC正規化して判定する。タイトル自体は元の文字列のまま。
 *   - メンション（<@id> / <@&id> / <#id> / @everyone / @here）はタイトルから除外する
 *     （Embedのタイトルではメンションが表示されないため）。
 *
 * 例:
 *   "ボドゲ会 @3 60分"              → { title: "ボドゲ会", capacity: 3, endAt: 60分後 }
 *   "APEX ランク @2 1h\n21時〜"     → { title: "APEX ランク", capacity: 2, endAt: 1時間後, description: "21時〜" }
 *   "忘年会 12/24 @5 ~12/20 21:00"  → { title: "忘年会 12/24", capacity: 5, endAt: 12/20 21:00（設定のタイムゾーン） }
 */

import { parseDeadlineDateTime } from "./deadline.js";
import { DEFAULT_TIMEZONE } from "../../aspects/timezone.js";

export const RECRUIT_LIMITS = {
  titleMax:       100,
  descriptionMax: 1000,
  capacityMin:    1,
  capacityMax:    50,
  durationMin:    1,
  durationMax:    525600, // 365日（締切日時もこの範囲内）
};

const CAPACITY_RE = /^@(\d+)人?$/;
const MINUTES_RE  = /^(\d+)(?:m|min|分)$/;
const HOURS_RE    = /^(\d+)(?:h|hr|時間)$/;
const MENTION_RE  = /^(?:<(?:@[!&]?|#)\d+>|@everyone|@here)$/;
const NO_THREAD_RE = /^(?:nothread|no-thread|スレなし|スレッドなし)$/;
// 締切日時の印。"~" は日時の前に続けて書き（"~12/24 21:00"）、"until" は単独の語（"until 12/24 21:00"）
const DEADLINE_MARK = "~";
const UNTIL_RE      = /^until$/;

// NFKC で全角の「～」は "~" になるが、日本語入力で出やすい波ダッシュ「〜」は変わらないので揃える
const normalize = (s) => s.normalize("NFKC").toLowerCase().replace(/\u301c/g, "~");

/**
 * 締切日時が「今より後」かつ「最大日数以内」かを確認する。
 * @returns {null | { ok: false, error: string, vars: object }}
 */
function checkDeadlineRange(endAt, now) {
  const L = RECRUIT_LIMITS;
  if (endAt <= now || endAt - now > L.durationMax * 60 * 1000) {
    return { ok: false, error: "error_deadline_range", vars: { days: L.durationMax / 1440 } };
  }
  return null;
}

/**
 * /recruit の deadline オプション用。b! と同じ日時の書き方を受け付ける
 * （先頭の "~" / "until" は付いていてもよい）。
 * @param {string} text
 * @param {number} [now]
 * @param {string} [timeZone] 時差が書かれていないときのタイムゾーン
 * @returns {{ ok: true, endAt: number } | { ok: false, error: string, vars?: object }}
 */
export function parseDeadlineOption(text, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  let n = normalize(text ?? "").trim().replace(/\s+/g, " ");
  n = n.replace(/^(?:~|until )/, "").trim();

  const result = parseDeadlineDateTime(n, now, timeZone);
  if (result.status !== "ok") {
    return { ok: false, error: "error_deadline_invalid", vars: { text: text.trim() } };
  }
  return checkDeadlineRange(result.endAt, now) ?? { ok: true, endAt: result.endAt };
}

/**
 * @param {string} body "b!" を除いた後の本文（元の文字列、trim済み想定）
 * @param {number} [now] 基準時刻（UNIXミリ秒）
 * @param {string} [timeZone] 締切日時に時差が書かれていないときのタイムゾーン
 * @returns {{ ok: true, title: string, description: string|null, capacity: number|null, endAt: number|null, thread: boolean }
 *         | { ok: false, error: string, vars?: object }}
 */
export function parseRecruitPrefix(body, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const text = (body ?? "").trim();
  if (!text) return { ok: false, error: "prefix_usage" };

  const [header, ...rest] = text.split(/\r?\n/);
  const description = rest.join("\n").trim() || null;

  const tokens = header.split(/\s+/).filter(Boolean);
  const norms  = tokens.map(normalize);

  let capacity = null;
  let deadline = null; // { minutes } | { endAt }
  let thread   = true;
  const titleTokens = [];

  // 締切日時の印（i 番目）の後ろを読む。attached は印に続けて書かれた部分（"~12/24" の "12/24"）
  // 日付・時刻・時差の最大3語を、長い組み合わせから試す
  // 戻り値: { consumed: 読んだ後続トークン数, endAt } | { error } | null（日時の形ではない → タイトル扱い）
  const readAfterMark = (i, attached, rawAttached) => {
    for (const k of attached ? [2, 1, 0] : [3, 2, 1]) {
      if (i + k >= tokens.length) continue;
      const normParts = [...(attached ? [attached] : []), ...norms.slice(i + 1, i + 1 + k)];
      const rawParts  = [...(attached ? [rawAttached] : []), ...tokens.slice(i + 1, i + 1 + k)];
      const result = parseDeadlineDateTime(normParts.join(" "), now, timeZone);
      if (result.status === "none") continue;
      if (result.status === "invalid") {
        return { error: { ok: false, error: "error_deadline_invalid", vars: { text: rawParts.join(" ") } } };
      }
      return { consumed: k, endAt: result.endAt };
    }
    return null;
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const n = norms[i];
    let m;

    if ((m = n.match(CAPACITY_RE))) { capacity = Number(m[1]); continue; }
    if ((m = n.match(MINUTES_RE)))  { deadline = { minutes: Number(m[1]) }; continue; }
    if ((m = n.match(HOURS_RE)))    { deadline = { minutes: Number(m[1]) * 60 }; continue; }
    if (NO_THREAD_RE.test(n))        { thread = false; continue; }
    if (MENTION_RE.test(n)) continue;

    const isUntil  = UNTIL_RE.test(n);
    const attached = n.startsWith(DEADLINE_MARK) && n.length > 1;
    if (isUntil || attached) {
      // 全角の「～」「〜」も1文字なので、元の文字列も先頭1文字を除けばよい
      const read = attached ? readAfterMark(i, n.slice(1), token.slice(1)) : readAfterMark(i, null, null);
      if (read?.error) return read.error;
      if (read) {
        deadline = { endAt: read.endAt };
        i += read.consumed;
        continue;
      }
    }

    titleTokens.push(token);
  }

  const title = titleTokens.join(" ");
  const L = RECRUIT_LIMITS;

  if (!title) return { ok: false, error: "prefix_usage" };

  if (title.length > L.titleMax) {
    return { ok: false, error: "error_title_length", vars: { max: L.titleMax } };
  }
  if (description && description.length > L.descriptionMax) {
    return { ok: false, error: "error_description_length", vars: { max: L.descriptionMax } };
  }
  if (capacity !== null && (capacity < L.capacityMin || capacity > L.capacityMax)) {
    return { ok: false, error: "error_capacity_range", vars: { min: L.capacityMin, max: L.capacityMax } };
  }

  let endAt = null;
  if (deadline?.minutes != null) {
    if (deadline.minutes < L.durationMin || deadline.minutes > L.durationMax) {
      return { ok: false, error: "error_duration_range", vars: { min: L.durationMin, max: L.durationMax } };
    }
    endAt = now + deadline.minutes * 60 * 1000;
  } else if (deadline?.endAt != null) {
    const rangeError = checkDeadlineRange(deadline.endAt, now);
    if (rangeError) return rangeError;
    endAt = deadline.endAt;
  }

  return { ok: true, title, description, capacity, endAt, thread };
}
