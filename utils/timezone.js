import { db } from "./db.js";
import { DEFAULT_TIMEZONE, parseTimezone } from "../aspects/timezone.js";

// ============================================================
// ユーザー単位のタイムゾーン設定（/timezone）
// 募集の締切日時を読むときに使う。未設定なら日本時間（DEFAULT_TIMEZONE）
// ============================================================

/**
 * ユーザーが設定したタイムゾーン。未設定なら null。
 */
export async function getUserTimezone(userId) {
  if (!userId) return null;
  try {
    const { rows } = await db.execute({
      sql:  `SELECT timezone FROM user_timezone WHERE user_id = ?`,
      args: [userId],
    });
    // 保存済みの値も念のため検証する（読めない値なら未設定扱い）
    return rows[0] ? parseTimezone(rows[0].timezone) : null;
  } catch (error) {
    console.error("[timezone] Failed to get user timezone:", error);
    return null;
  }
}

/** 締切日時を読むタイムゾーン（ユーザー設定 → 日本時間） */
export async function resolveUserTimezone(userId) {
  return (await getUserTimezone(userId)) ?? DEFAULT_TIMEZONE;
}

export async function setUserTimezone(userId, timeZone) {
  await db.execute({
    sql: `INSERT INTO user_timezone (user_id, timezone) VALUES (?, ?)
          ON CONFLICT(user_id) DO UPDATE SET timezone = excluded.timezone`,
    args: [userId, timeZone],
  });
}

// 既定に戻す: レコードを削除することで「未設定」を表す
export async function clearUserTimezone(userId) {
  await db.execute({
    sql:  `DELETE FROM user_timezone WHERE user_id = ?`,
    args: [userId],
  });
}
