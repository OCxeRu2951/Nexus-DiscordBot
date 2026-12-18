import { EmbedBuilder } from "discord.js";
import { db } from "../utils/db.js";
import { schedulePollEnd } from "../commands/utility/poll.js";
import { restoreRecruits, purgeClosedRecruits } from "../components/recruit/index.js";
import { refreshAllRecruitLists } from "../components/recruit/list.js";
import { startRecruitActionWorker, purgeProcessedRecruitActions } from "../components/recruit/actions.js";
import { purgeExpiredGuilds, reconcileGuildDeletions } from "../utils/guildCleanup.js";
import { registerGuild } from "./guildCreate.js";

// 時報の添付ファイル（hourly_messages.file_url）として取得してよいホスト。
// file_url はダッシュボードからも保存できるため、任意のURL（内部アドレスを含む）をBotのサーバーから取りに行かないよう制限する。
// ダッシュボード側の入力制限と同じ一覧にすること
const HOURLY_FILE_HOSTS      = ["cdn.discordapp.com", "media.discordapp.net"];
const HOURLY_FILE_MAX_BYTES  = 10 * 1024 * 1024; // Discordの通常のアップロード上限
const HOURLY_FILE_TIMEOUT_MS = 10 * 1000;

export default {
  name: "clientReady",
  once: true,
  async execute(client) {
    console.log(`Logged in as ${client.user.tag}`);
    await registerExistingGuilds(client);
    await restoreReminders(client);
    await restorePolls(client);
    await restoreRecruits(client);
    await refreshAllRecruitLists(client);
    startRecruitActionWorker(client);
    await cleanupExpiredData(client);
    setInterval(() => cleanupExpiredData(client), 60 * 60 * 1000);
    await reconcileGuildDeletions(client);
    await purgeExpiredGuilds();
    setInterval(() => purgeExpiredGuilds(), 60 * 60 * 1000);
    scheduleHourlyAnnouncement(client);
  },
};

const SETTING_DEFAULTS = {
  afk_hours: 24,
  poll_days: 7,
  warnings_days: 90,
  application_days: 90,
};

// ダッシュボードの入力範囲と同じ。0 や負数が入っていると削除の基準が現在以降になり、すべて消えてしまうため、
// 範囲外の値のときはそのサーバーではその削除を行わない
const SETTING_RANGES = {
  afk_hours: [1, 720],
  poll_days: [1, 365],
  warnings_days: [1, 365],
  application_days: [1, 365],
};

function settingValue(row, key) {
  const raw = row?.[key];
  if (raw === null || raw === undefined) return SETTING_DEFAULTS[key];
  const value = Number(raw);
  const [min, max] = SETTING_RANGES[key];
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

async function loadSetting(guildId) {
  const { rows } = await db
    .execute({
      sql: `SELECT * FROM guild_settings WHERE guild_id = ?`,
      args: [guildId],
    })
    .catch(() => ({ rows: [] }));

  return {
    afk_hours: settingValue(rows[0], "afk_hours"),
    poll_days: settingValue(rows[0], "poll_days"),
    warnings_days: settingValue(rows[0], "warnings_days"),
    application_days: settingValue(rows[0], "application_days"),
  };
}

// 期限切れの AFK を本人に通知して解除する
async function expireAfk(client, rows, hours) {
  for (const row of rows) {
    const user = await client.users.fetch(row.user_id).catch(() => null);
    if (user) {
      await user
        .send(
          `AFKを設定してから **${hours}時間** が経過したため、自動的に解除しました。\n理由: ${row.reason}`,
        )
        .catch(() => {});
    }
    // 通知の間に設定し直された AFK は消さない
    await db
      .execute({
        sql: `DELETE FROM afk WHERE user_id = ? AND since = ?`,
        args: [row.user_id, row.since],
      })
      .catch(console.error);
  }
}

async function cleanupExpiredData(client) {
  for (const [guildId] of client.guilds.cache) {
    const config = await loadSetting(guildId);
    const now = Date.now();

    // AFK はユーザー単位だが、自動解除の時間は AFK を設定したサーバーの設定だけで決める
    if (config.afk_hours) {
      const { rows: expiredAfk } = await db
        .execute({
          sql: `SELECT * FROM afk WHERE guild_id = ? AND since < ?`,
          args: [guildId, now - config.afk_hours * 60 * 60 * 1000],
        })
        .catch(() => ({ rows: [] }));
      await expireAfk(client, expiredAfk, config.afk_hours);
    }

    if (config.poll_days) {
      await db
        .execute({
          sql: `DELETE FROM polls WHERE guild_id = ? AND end_at IS NOT NULL AND end_at < ?`,
          args: [guildId, now - config.poll_days * 24 * 60 * 60 * 1000],
        })
        .catch(console.error);
    }

    if (config.warnings_days) {
      await db
        .execute({
          sql: `DELETE FROM warnings WHERE guild_id = ? AND issued_at < ?`,
          args: [guildId, now - config.warnings_days * 24 * 60 * 60 * 1000],
        })
        .catch(console.error);
    }

    if (config.application_days) {
      await db
        .execute({
          sql: `DELETE FROM applications WHERE guild_id = ? AND created_at < ?`,
          args: [guildId, now - config.application_days * 24 * 60 * 60 * 1000],
        })
        .catch(console.error);
    }
  }
  // 設定したサーバーが分からない AFK（列の追加前に設定されたもの）と、Bot が抜けたサーバーで設定された AFK は既定の時間で解除する
  const { rows: staleAfk } = await db
    .execute({
      sql: `SELECT * FROM afk WHERE since < ?`,
      args: [Date.now() - SETTING_DEFAULTS.afk_hours * 60 * 60 * 1000],
    })
    .catch(() => ({ rows: [] }));
  await expireAfk(
    client,
    staleAfk.filter((row) => !row.guild_id || !client.guilds.cache.has(String(row.guild_id))),
    SETTING_DEFAULTS.afk_hours,
  );

  // 締切から一定期間が経過した募集を削除（全サーバー共通）
  await purgeClosedRecruits();
  await purgeProcessedRecruitActions();

  console.log("Cleanup completed.");
}

async function registerExistingGuilds(client) {
  let count = 0;
  for (const [guildId] of client.guilds.cache) {
    await registerGuild(guildId);
    count++;
  }
  console.log(`Registered ${count} existing guild(s).`);
}

async function restoreReminders(client) {
  try {
    const { rows } = await db.execute(
      `SELECT * FROM reminders WHERE fire_at > ?`,
      [Date.now()],
    );
    for (const row of rows) {
      try {
        const user = await client.users.fetch(row.user_id).catch(() => null);
        if (user) {
          await user
            .send(
              `Bot再起動により **${row.label}** のタイマーがキャンセルされました。再度設定してください。`,
            )
            .catch(() => {});
        }
      } catch (err) {
        console.error("Failed to notify reminder cancellation:", err);
      }
    }
    await db.execute(`DELETE FROM reminders WHERE fire_at > ?`, [Date.now()]);
    if (rows.length > 0)
      console.log(`Cancelled ${rows.length} reminder(s) and notified users.`);
  } catch (err) {
    console.error("Failed to process reminders on restart:", err);
  }
}

async function restorePolls(client) {
  try {
    const { rows } = await db.execute(
      `SELECT * FROM polls WHERE end_at IS NOT NULL AND end_at > ?`,
      [Date.now()],
    );
    for (const row of rows) {
      schedulePollEnd(client, row);
    }
    if (rows.length > 0) console.log(`Restored ${rows.length} poll(s).`);
  } catch (err) {
    console.error("Failed to restore polls:", err);
  }
}

function replacePlaceholders(str, hour, minute) {
  if (!str) return str;
  return str
    .replace(/{hour}/g, String(hour).padStart(2, "0"))
    .replace(/{minute}/g, String(minute).padStart(2, "0"));
}

function isAllowedHourlyFileUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    (url.port === "" || url.port === "443") &&
    HOURLY_FILE_HOSTS.includes(url.hostname)
  );
}

/**
 * 時報の添付ファイルを取得する。許可外のURL・失敗・上限超過の場合は null。
 */
async function fetchHourlyFile(guildId, fileUrl) {
  if (!isAllowedHourlyFileUrl(fileUrl)) {
    console.warn(`[hourly] file_url is not allowed: guild=${guildId}`);
    return null;
  }

  // リダイレクト先で許可外のホストへ飛ばされないよう、リダイレクトは失敗扱いにする
  const res = await fetch(fileUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(HOURLY_FILE_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) return null;

  if (Number(res.headers.get("content-length")) > HOURLY_FILE_MAX_BYTES) {
    await res.body.cancel().catch(() => {});
    console.warn(`[hourly] file is too large: guild=${guildId}`);
    return null;
  }

  // Content-Length が無い・実際と違う場合に備えて、読みながら上限を確認する
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > HOURLY_FILE_MAX_BYTES) {
      console.warn(`[hourly] file is too large: guild=${guildId}`);
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function getHourlyPayload(guildId, hour, minute) {
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const dow = jst.getDay(); // 0=日 〜 6=土

  // 優先度1: 曜日+時間帯が一致
  const { rows: r1 } = await db
    .execute({
      sql: `SELECT * FROM hourly_messages WHERE guild_id = ? AND hour = ? AND day_of_week = ? AND enabled = 1 LIMIT 1`,
      args: [guildId, hour, dow],
    })
    .catch(() => ({ rows: [] }));

  // 優先度2: 曜日+デフォルト時間(-1)
  const { rows: r2 } = await db
    .execute({
      sql: `SELECT * FROM hourly_messages WHERE guild_id = ? AND hour = -1 AND day_of_week = ? AND enabled = 1 LIMIT 1`,
      args: [guildId, dow],
    })
    .catch(() => ({ rows: [] }));

  // 優先度3: 全曜日+時間帯が一致
  const { rows: r3 } = await db
    .execute({
      sql: `SELECT * FROM hourly_messages WHERE guild_id = ? AND hour = ? AND day_of_week IS NULL AND enabled = 1 LIMIT 1`,
      args: [guildId, hour],
    })
    .catch(() => ({ rows: [] }));

  // 優先度4: 全曜日+デフォルト(-1)
  const { rows: r4 } = await db
    .execute({
      sql: `SELECT * FROM hourly_messages WHERE guild_id = ? AND hour = -1 AND day_of_week IS NULL AND enabled = 1 LIMIT 1`,
      args: [guildId],
    })
    .catch(() => ({ rows: [] }));

  const entry = r1[0] ?? r2[0] ?? r3[0] ?? r4[0] ?? null;
  if (!entry) return null;

  // 以降は既存の payload 組み立て処理と同じ
  const payload = {};

  if (entry.content) {
    payload.content = replacePlaceholders(entry.content, hour, minute);
    // 時報の本文はサーバー管理者が設定するため、@everyone やロールのメンションも従来どおり通知する
    payload.allowedMentions = { parse: ["users", "roles", "everyone"] };
  }

  if (entry.embed) {
    try {
      const embedData = JSON.parse(entry.embed);
      const embed = new EmbedBuilder();
      if (embedData.title)
        embed.setTitle(replacePlaceholders(embedData.title, hour, minute));
      if (embedData.description)
        embed.setDescription(
          replacePlaceholders(embedData.description, hour, minute),
        );
      if (embedData.color) embed.setColor(embedData.color);
      if (embedData.footer)
        embed.setFooter({
          text: replacePlaceholders(embedData.footer, hour, minute),
        });
      if (embedData.image) embed.setImage(embedData.image);
      if (embedData.thumbnail) embed.setThumbnail(embedData.thumbnail);
      payload.embeds = [embed];
    } catch (err) {
      console.error("Failed to parse embed JSON:", err);
    }
  }

  if (entry.image_url && !entry.embed) {
    payload.embeds = [new EmbedBuilder().setImage(entry.image_url)];
  }

  if (entry.file_url) {
    try {
      const buffer = await fetchHourlyFile(guildId, entry.file_url);
      if (buffer) {
        const fileName = entry.file_url.split("/").pop().split("?")[0];
        payload.files = [{ attachment: buffer, name: fileName }];
      }
    } catch (err) {
      console.error("Failed to attach file:", err);
    }
  }

  return Object.keys(payload).length > 0 ? payload : null;
}

function scheduleHourlyAnnouncement(client) {
  const now = new Date();
  const msUntilNextHour =
    (60 - now.getMinutes()) * 60 * 1000 -
    now.getSeconds() * 1000 -
    now.getMilliseconds();

  setTimeout(() => {
    sendHourlyAnnouncement(client);
    setInterval(() => sendHourlyAnnouncement(client), 60 * 60 * 1000);
  }, msUntilNextHour);
}

async function sendHourlyAnnouncement(client) {
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const hour = jst.getHours();
  const minute = jst.getMinutes();

  for (const [guildId, guild] of client.guilds.cache) {
    const { rows } = await db
      .execute({
        sql: `SELECT hourly_channel_id FROM settings WHERE guild_id = ?`,
        args: [guildId],
      })
      .catch(() => ({ rows: [] }));

    if (!rows.length || !rows[0].hourly_channel_id) continue;

    // チャンネルIDはダッシュボードからも保存できるため、そのサーバーのチャンネルだけを使う
    const channel = guild.channels.cache.get(rows[0].hourly_channel_id);
    if (!channel) continue;

    const payload = await getHourlyPayload(guildId, hour, minute);
    if (!payload) continue;

    await channel.send(payload).catch(console.error);
  }
}
