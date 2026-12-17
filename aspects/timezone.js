/**
 * Time Zone Aspect
 * ------------------------------------------------------------
 * 責務: タイムゾーン指定の解釈と、ある時刻の UTC からの時差の計算だけ。Discord/DBには依存しない。
 *
 * タイムゾーンは文字列で受け渡す（保存も同じ形）:
 *   - IANA のタイムゾーン名: "Asia/Tokyo" "Europe/London" "America/New_York" / "UTC"
 *   - UTC からの固定の時差: "UTC+09:00" "UTC-05:30"
 *
 * parseTimezone が受け付ける入力:
 *   - IANA 名（大文字小文字は問わない）、"UTC" / "GMT"
 *   - 時差: "UTC+9" "UTC+09:00" "GMT-5" "UTC+5:30" "+09:00" "-0500"（最大 ±14:00）
 *   "JST" "EST" "IST" のような略称は地域によって意味が変わるため受け付けない。
 *
 * IANA 名は夏時間を含めて Intl（Node 同梱の ICU）で計算する。
 */

export const DEFAULT_TIMEZONE = "Asia/Tokyo";

const MAX_OFFSET_MINUTES = 14 * 60;
// 入力の時差（"utc"/"gmt" は省略可。省略時は符号が必須）
const OFFSET_INPUT_RE = /^(?:(?:utc|gmt)\s*)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;
// 日時の後ろに書く時差。"+1" のような短い形は人数などと紛れるので "utc"/"gmt" か "+09:00" の形に限る
const INLINE_OFFSET_RE = /^(?:(?:utc|gmt)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?|([+-])(\d{1,2}):(\d{2}))$/i;
// 正規化後の固定時差
const FIXED_OFFSET_RE = /^UTC([+-])(\d{2}):(\d{2})$/;

const normalize = (s) =>
  String(s ?? "")
    .normalize("NFKC")
    .replace(/−/g, "-") // 数学のマイナス記号
    .trim();

/** 時差（分）→ "UTC" / "UTC+09:00" / "UTC-05:30" */
export function formatOffset(minutes) {
  if (minutes === 0) return "UTC";
  const sign = minutes < 0 ? "-" : "+";
  const abs  = Math.abs(minutes);
  const hh   = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm   = String(abs % 60).padStart(2, "0");
  return `UTC${sign}${hh}:${mm}`;
}

function offsetFromParts(sign, hours, minutes) {
  const h = Number(hours);
  const m = minutes ? Number(minutes) : 0;
  if (m > 59) return null;
  const total = h * 60 + m;
  if (total > MAX_OFFSET_MINUTES) return null;
  return formatOffset(sign === "-" ? -total : total);
}

/**
 * ユーザーの入力をタイムゾーンの文字列にする。読み取れなければ null。
 * @param {string} input
 * @returns {string|null}
 */
export function parseTimezone(input) {
  const s = normalize(input);
  if (!s) return null;
  if (/^(?:utc|gmt)$/i.test(s)) return "UTC";

  const m = s.match(OFFSET_INPUT_RE);
  if (m) return offsetFromParts(m[1], m[2], m[3]);

  // IANA 名は "地域/都市" の形。"/" の無い略称（JST・EST など）は Intl が受け付けても使わない
  if (!s.includes("/") || !/^[a-z0-9/_+-]+$/i.test(s)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: s }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/**
 * 日時の後ろに書かれた時差（"UTC+1" "GMT-5" "UTC" "+09:00"）を読む。
 * @returns {{ status: "none" } | { status: "invalid" } | { status: "ok", timeZone: string }}
 */
export function parseInlineOffset(text) {
  const m = normalize(text).match(INLINE_OFFSET_RE);
  if (!m) return { status: "none" };
  const [, sign1, h1, m1, sign2, h2, m2] = m;
  const tz = sign1 ? offsetFromParts(sign1, h1, m1)
           : sign2 ? offsetFromParts(sign2, h2, m2)
           : "UTC";
  return tz ? { status: "ok", timeZone: tz } : { status: "invalid" };
}

const formatters = new Map();
function formatterFor(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/**
 * その時刻での UTC からの時差（分、東が正）。
 * @param {string} timeZone parseTimezone の戻り値の形
 * @param {number} ms UNIXミリ秒
 */
export function offsetMinutesAt(timeZone, ms) {
  if (timeZone === "UTC") return 0;
  const fixed = timeZone.match(FIXED_OFFSET_RE);
  if (fixed) {
    return (fixed[1] === "-" ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3]));
  }
  const parts = formatterFor(timeZone).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((wall - Math.floor(ms / 1000) * 1000) / 60000);
}

/** そのタイムゾーンでの年月日 */
export function zonedDate(timeZone, ms) {
  const d = new Date(ms + offsetMinutesAt(timeZone, ms) * 60000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * そのタイムゾーンの日時（壁時計の時刻）→ UNIXミリ秒。
 * 夏時間の切り替わりでは、切り替わり後の時差で読み直す。
 */
export function zonedToMs(timeZone, year, month, day, hour, minute) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const first = offsetMinutesAt(timeZone, wall);
  const ms = wall - first * 60000;
  const second = offsetMinutesAt(timeZone, ms);
  return second === first ? ms : wall - second * 60000;
}
