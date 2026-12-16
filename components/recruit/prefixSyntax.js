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
 *       締切日時（日本時間）: 日時の後に「まで」を付けるか、前に "until" を置く
 *         "12/24 21:00まで" / "12月24日21時まで" / "24日21時までに" / "21時まで" / "12/24まで"
 *         "until 12/24 21:00" / "until 21:00"
 *         日時の書き方と省略時の補い方は deadline.js を参照
 *   - スレッドを作らない: "スレなし" / "スレッドなし" / "nothread" → thread: false
 *   - いずれも1行目の「独立したトークン」の場合のみ認識する（位置は自由）。
 *     "30分だけ" のように語の一部になっているものはタイトル扱い。
 *     「まで」の無い日付・時刻（"12/24" "21時"）は開催日時として書かれることが多いため、従来どおりタイトル扱い。
 *   - 全角入力はトークン単位でNFKC正規化して判定する。タイトル自体は元の文字列のまま。
 *   - メンション（<@id> / <@&id> / <#id> / @everyone / @here）はタイトルから除外する
 *     （Embedのタイトルではメンションが表示されないため）。
 *
 * 例:
 *   "ボドゲ会 @3 60分"              → { title: "ボドゲ会", capacity: 3, endAt: 60分後 }
 *   "APEX ランク @2 1h\n21時〜"     → { title: "APEX ランク", capacity: 2, endAt: 1時間後, description: "21時〜" }
 *   "忘年会 12/24 @5 12/20 21:00まで" → { title: "忘年会 12/24", capacity: 5, endAt: 12/20 21:00（日本時間） }
 */

import { parseDeadlineDateTime } from "./deadline.js";

export const RECRUIT_LIMITS = {
  titleMax:       100,
  descriptionMax: 1000,
  capacityMin:    1,
  capacityMax:    50,
  durationMin:    1,
  durationMax:    10080, // 7日（締切日時もこの範囲内）
};

const CAPACITY_RE = /^@(\d+)人?$/;
const MINUTES_RE  = /^(\d+)(?:m|min|分)$/;
const HOURS_RE    = /^(\d+)(?:h|hr|時間)$/;
const MENTION_RE  = /^(?:<(?:@[!&]?|#)\d+>|@everyone|@here)$/;
const NO_THREAD_RE = /^(?:nothread|no-thread|スレなし|スレッドなし)$/;
const UNTIL_RE    = /^until$/;
const MADE_RE     = /^(.*?)(?:までに|まで)$/;

const normalize = (s) => s.normalize("NFKC").toLowerCase();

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
 * （末尾の「まで」・先頭の "until" は付いていてもよい）。
 * @param {string} text
 * @param {number} [now]
 * @returns {{ ok: true, endAt: number } | { ok: false, error: string, vars?: object }}
 */
export function parseDeadlineOption(text, now = Date.now()) {
  let n = normalize(text ?? "").trim().replace(/\s+/g, " ");
  n = n.replace(/^until /, "").replace(/(?:までに|まで)$/, "").trim();

  const result = parseDeadlineDateTime(n, now);
  if (result.status !== "ok") {
    return { ok: false, error: "error_deadline_invalid", vars: { text: text.trim() } };
  }
  return checkDeadlineRange(result.endAt, now) ?? { ok: true, endAt: result.endAt };
}

/**
 * @param {string} body "b!" を除いた後の本文（元の文字列、trim済み想定）
 * @param {number} [now] 基準時刻（UNIXミリ秒）
 * @returns {{ ok: true, title: string, description: string|null, capacity: number|null, endAt: number|null, thread: boolean }
 *         | { ok: false, error: string, vars?: object }}
 */
export function parseRecruitPrefix(body, now = Date.now()) {
  const text = (body ?? "").trim();
  if (!text) return { ok: false, error: "prefix_usage" };

  const [header, ...rest] = text.split(/\r?\n/);
  const description = rest.join("\n").trim() || null;

  const tokens = header.split(/\s+/).filter(Boolean);
  const norms  = tokens.map(normalize);

  let capacity = null;
  let deadline = null; // { minutes } | { endAt }
  let thread   = true;
  // タイトル候補。「まで」の前の日付を締切に取り込めるよう、元の位置も持っておく
  const titleTokens = []; // { index, raw }

  // 日時の形をした文字列を締切として読む。日時の形でなければ null（タイトル扱い）
  const readDateTime = (expr, rawText) => {
    const result = parseDeadlineDateTime(expr, now);
    if (result.status === "none") return null;
    if (result.status === "invalid") {
      return { error: { ok: false, error: "error_deadline_invalid", vars: { text: rawText } } };
    }
    return { endAt: result.endAt };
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

    // "until <日付> <時刻>" / "until <日時>"：後ろの1〜2語を締切日時として読む
    if (UNTIL_RE.test(n)) {
      let consumed = 0;
      for (const k of [2, 1]) {
        if (i + k >= tokens.length) continue;
        const read = readDateTime(norms.slice(i + 1, i + 1 + k).join(" "), tokens.slice(i + 1, i + 1 + k).join(" "));
        if (!read) continue;
        if (read.error) return read.error;
        deadline = { endAt: read.endAt };
        consumed = k;
        break;
      }
      if (consumed) { i += consumed; continue; }
    }

    // "<日時>まで" / "<日付> <時刻>まで" / "<日付> <時刻> まで"：直前のタイトル候補の日付も取り込む
    if ((m = n.match(MADE_RE))) {
      const before = m[1];
      const rawBefore = token.replace(/(?:までに|まで)$/, "");
      // 直前に続けて書かれたタイトル候補（間に @3 などが挟まっていないもの）
      const adjacent = [];
      for (let j = titleTokens.length - 1, idx = i - 1; j >= 0 && adjacent.length < 2; j--, idx--) {
        if (titleTokens[j].index !== idx) break;
        adjacent.unshift(titleTokens[j]);
      }

      // 長い組み合わせから試す（日付 + 時刻まで → 時刻まで）
      const tries = [];
      for (let k = before ? 1 : 2; k >= 0; k--) {
        if (k > adjacent.length) continue;
        const prev = adjacent.slice(adjacent.length - k);
        const normParts = [...prev.map((p) => norms[p.index]), ...(before ? [before] : [])];
        const rawParts  = [...prev.map((p) => p.raw), ...(before ? [rawBefore] : [])];
        if (normParts.length === 0) continue;
        tries.push({ k, expr: normParts.join(" "), raw: rawParts.join(" ") });
      }

      let matched = false;
      for (const { k, expr, raw } of tries) {
        const read = readDateTime(expr, raw);
        if (!read) continue;
        if (read.error) return read.error;
        deadline = { endAt: read.endAt };
        titleTokens.splice(titleTokens.length - k, k);
        matched = true;
        break;
      }
      if (matched) continue;
    }

    titleTokens.push({ index: i, raw: token });
  }

  const title = titleTokens.map((t) => t.raw).join(" ");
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
