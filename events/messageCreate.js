import { randomInt } from "node:crypto";
import { db } from "../utils/db.js";
import { resolveLang, t } from "../utils/i18n.js";
import {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from "discord.js";
import { matchPrefix, normalizeForPrefix, normalizeInput } from "../aspects/normalization.js";
import { isPrefixAllowed } from "../components/prefix/permission.js";
import { rollDiceExpression } from "../components/dice/index.js";
import { performTrpgCheck } from "../components/trpg/index.js";
import { parsePrefixTrpgShorthand } from "../components/trpg/prefixSyntax.js";
import { getTrpgFormatter, getTrpgColor } from "../components/trpg/formatter.js";
import { publishRecruit, displayNameOf, visibilityChannelIdOf } from "../components/recruit/index.js";
import { parseRecruitPrefix } from "../components/recruit/prefixSyntax.js";
import { resolveUserTimezone } from "../utils/userTimezone.js";

// a! = 申請 / r! = 申請取り消し / d! = ダイス / b! = 募集
const PREFIXES = ["a!", "r!", "d!", "b!"];

// Embed の field value は最大1024文字
const EMBED_FIELD_MAX = 1024;
function truncateField(str, max = EMBED_FIELD_MAX) {
  const text = String(str ?? "");
  return text.length > max ? text.slice(0, max - 3) + "..." : text;
}

// a! と b! は運営への通知や募集の投稿を伴うため、同じ人の連投を間隔で制限する
const PREFIX_COOLDOWN_MS = 10 * 1000;
const prefixCooldowns = new Map(); // "a!:<guildId>:<userId>" → { until, warned }

/**
 * 連投制限中かを判定し、使える場合は次の制限を開始する。
 * 制限中の案内は1回だけにして、返信で連投を増やさない。
 */
function takePrefixCooldown(key) {
  const now   = Date.now();
  const entry = prefixCooldowns.get(key);
  if (entry && entry.until > now) {
    const notify = !entry.warned;
    entry.warned = true;
    return { limited: true, notify, seconds: Math.ceil((entry.until - now) / 1000) };
  }
  // 期限切れのエントリが溜まり続けないよう、件数が増えたら掃除する
  if (prefixCooldowns.size >= 1000) {
    for (const [k, v] of prefixCooldowns) if (v.until <= now) prefixCooldowns.delete(k);
  }
  prefixCooldowns.set(key, { until: now + PREFIX_COOLDOWN_MS, warned: false });
  return { limited: false };
}

async function replyCooldown(message, lang, cooldown) {
  if (!cooldown.notify) return;
  await message
    .reply(t(lang, "commands.common.cooldown", { seconds: cooldown.seconds }))
    .then((msg) => setTimeout(() => msg.delete().catch(() => {}), 5000))
    .catch(console.error);
}

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function generateId() {
  const date    = new Date();
  const dateStr = date.toISOString().slice(0, 10).replace(/-/g, "");
  // 末尾4文字は暗号用の乱数で作る（Math.random は推測できるため）
  const rand    = Array.from({ length: 4 }, () => ID_CHARS[randomInt(ID_CHARS.length)]).join("");
  return `APL-${dateStr}-${rand}`;
}

export default {
  name: "messageCreate",
  async execute(message) {
    if (message.author.bot) return;

    // Messageオブジェクトには interaction.locale に相当する情報がないため、
    // 優先順位は ユーザー手動設定 → サーバー手動設定 → en となる
    const lang = await resolveLang({
      userId: message.author.id,
      guildId: message.guildId,
    });

    // ---- AFK検知 ----
    const { rows: selfRows } = await db.execute({
      sql:  `SELECT user_id FROM afk WHERE user_id = ?`,
      args: [message.author.id],
    });
    if (selfRows.length > 0) {
      await db.execute({ sql: `DELETE FROM afk WHERE user_id = ?`, args: [message.author.id] });
      await message.reply(t(lang, "commands.afk.unset")).catch(console.error);
    }

    for (const user of message.mentions.users.values()) {
      const { rows } = await db.execute({
        sql:  `SELECT reason, since FROM afk WHERE user_id = ?`,
        args: [user.id],
      });
      if (rows.length > 0) {
        const { reason, since } = rows[0];
        const elapsed = Math.floor((Date.now() - Number(since)) / 60000);
        await message
          .reply(t(lang, "commands.afk.mention", { username: user.username, elapsed, reason }))
          .catch(console.error);
      }
    }

    // ---- プレフィクスコマンド ----
    // a! = 申請 / r! = 申請取り消し / d! = ダイス / b! = 募集
    // 全角/半角・大文字/小文字を問わず判定する（NFKC正規化）
    const matched = matchPrefix(message.content, PREFIXES);
    if (!matched) return;

    // ---- d! ダイスコマンド ----
    if (matched.prefix === "d!") {
      // Threadの場合は親チャンネルのOverrideも考慮する
      const parentChannelId =
        typeof message.channel?.isThread === "function" && message.channel.isThread()
          ? message.channel.parentId
          : null;

      const allowed = await isPrefixAllowed(message.guildId, message.channelId, parentChannelId);

      // 禁止チャンネルでは何も返信しない（silent ignore）
      if (!allowed) return;

      const expression = normalizeForPrefix(matched.body);

      // ---- TRPG短縮構文（d!coc7 / d!dnd 等）を先に判定 ----
      // 汎用ダイス式と衝突しない構文のみ該当するため、既存挙動には影響しない
      const trpgShorthand = parsePrefixTrpgShorthand(expression);
      if (trpgShorthand) {
        const outcome = performTrpgCheck(
          { system: trpgShorthand.system, params: trpgShorthand.params, lang },
        );

        if (!outcome.ok) {
          await message.reply(outcome.message).catch(console.error);
          return;
        }

        const { systemId, result } = outcome;
        const fmt = getTrpgFormatter(systemId);
        const embed = new EmbedBuilder()
          .setTitle(fmt.title())
          .setColor(getTrpgColor(systemId, result))
          .setDescription(fmt.compact(result, lang))
          .setTimestamp();

        await message.reply({ embeds: [embed] }).catch(console.error);
        return;
      }

      // ---- 汎用ダイス式（既存挙動）----
      // Prefix版は初期実装として set は常に1固定
      const result = rollDiceExpression({ expression, sets: 1, lang });

      if (!result.ok) {
        await message.reply(result.message).catch(console.error);
        return;
      }

      const embed = new EmbedBuilder()
        .setTitle(result.title)
        .setColor(0x5865f2)
        .setDescription(result.description)
        .setTimestamp();

      await message.reply({ embeds: [embed] }).catch(console.error);
      return;
    }

    // ---- b! 募集 ----
    // 構文: b!<タイトル> [@人数] [30分|2時間|~12/24 21:00] [スレなし]（2行目以降は詳細）
    if (matched.prefix === "b!") {
      // 締切日時は本人の /timezone の設定（未設定なら日本時間）で読む
      const timeZone = await resolveUserTimezone(message.author.id);
      const parsed = parseRecruitPrefix(matched.body, Date.now(), timeZone);
      if (!parsed.ok) {
        await message
          .reply(t(lang, `commands.recruit.${parsed.error}`, parsed.vars))
          .catch(console.error);
        return;
      }

      const cooldown = takePrefixCooldown(`b!:${message.guildId}:${message.author.id}`);
      if (cooldown.limited) return replyCooldown(message, lang, cooldown);

      await publishRecruit(message.client, {
        // 募集投稿は b! のメッセージへの返信にする（本人への返信通知は不要）
        send: (payload) =>
          message.reply({ ...payload, allowedMentions: { repliedUser: false } }),
        guildId:     message.guildId,
        channelId:   message.channelId,
        viewChannelId: visibilityChannelIdOf(message.channel),
        authorId:    message.author.id,
        authorName:  displayNameOf(message.member, message.author),
        title:       parsed.title,
        description: parsed.description,
        capacity:    parsed.capacity,
        endAt:       parsed.endAt,
        lang,
        createThread: parsed.thread,
      }).catch(console.error);
      return;
    }

    // ---- a! 申請 ----
    if (matched.prefix === "a!") {
      const { rows: settings } = await db
        .execute({ sql: `SELECT * FROM apply_settings WHERE guild_id = ?`, args: [message.guildId] })
        .catch(() => ({ rows: [] }));

      const setting = settings[0];

      // 申請チャンネル未設定のサーバーでは反応しない
      // （"a!" は短く日常会話と衝突しやすいため、機能を使っていないサーバーで誤反応させない）
      if (!setting?.apply_channel_id) return;

      if (message.channelId !== setting.apply_channel_id) {
        return message
          .reply({ content: t(lang, "commands.apply.wrong_channel") })
          .then((msg) => setTimeout(() => msg.delete().catch(() => {}), 5000));
      }

      // コメント欄は廃止。a! 以降の本文をすべて申請内容とする
      const content_ = matched.body;
      if (!content_) return message.reply(t(lang, "commands.apply.usage"));

      const cooldown = takePrefixCooldown(`a!:${message.guildId}:${message.author.id}`);
      if (cooldown.limited) return replyCooldown(message, lang, cooldown);

      const id  = generateId();
      const now = Date.now();

      await db.execute({
        sql:  `INSERT INTO applications (id, guild_id, channel_id, user_id, username, content, comment, status, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', ?)`,
        args: [id, message.guildId, message.channelId, message.author.id, message.author.username, content_, now],
      });

      // 申請者にDMでID通知
      const dmResult = await message.author
        .send({
          embeds: [
            new EmbedBuilder()
              .setTitle(t(lang, "commands.apply.dm_title"))
              .setColor(0x2ecc71)
              .addFields(
                { name: "ID",                                              value: `\`${id}\``,                                         inline: true },
                { name: t(lang, "commands.apply.field_content"),           value: truncateField(content_) },
              )
              .setDescription(t(lang, "commands.apply.dm_id"))
              .setTimestamp(),
          ],
        })
        .catch((err) => { console.error("Failed to DM applicant:", err.message); return null; });

      if (!dmResult) {
        await message.reply({
          content: t(lang, "commands.apply.accepted_no_dm"),
          components: [
            new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setCustomId(`show_id|${message.author.id}|${id}`)
                .setLabel(t(lang, "commands.apply.show_id_btn"))
                .setStyle(ButtonStyle.Primary),
            ),
          ],
        });
      } else {
        await message.reply(t(lang, "commands.apply.accepted"));
      }

      // 管理者/ロールへの通知
      const applyEmbed = new EmbedBuilder()
        .setTitle(t(lang, "commands.apply.new_title"))
        .setColor(0x5865f2)
        .addFields(
          { name: "ID",                                              value: `\`${id}\``,                    inline: true },
          { name: t(lang, "commands.apply.field_status"),           value: "pending",                       inline: true },
          { name: t(lang, "commands.apply.field_content"),          value: truncateField(content_) },
          { name: t(lang, "commands.apply.field_applicant"),        value: `<@${message.author.id}>`,       inline: true },
          { name: t(lang, "commands.apply.field_server"),           value: message.guild.name,              inline: true },
          { name: t(lang, "commands.apply.field_channel"),          value: `<#${message.channelId}>`,       inline: true },
        )
        .setTimestamp();

      const buttons = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`apply_approve_${id}`)
          .setLabel(t(lang, "commands.apply.approve_btn"))
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`apply_reject_${id}`)
          .setLabel(t(lang, "commands.apply.reject_btn"))
          .setStyle(ButtonStyle.Danger),
      );

      const sentChannels = new Set();

      if (setting.notify_type === "dm" && setting.operator_role_id) {
        const role = message.guild.roles.cache.get(setting.operator_role_id);
        if (role) {
          for (const [, member] of role.members) {
            await member.send({ embeds: [applyEmbed], components: [buttons] }).catch(() => {});
          }
        }
      }

      if (setting.notify_type === "channel" && setting.notify_target) {
        const ch = message.guild.channels.cache.get(setting.notify_target);
        if (ch) {
          await ch.send({ embeds: [applyEmbed], components: [buttons] }).catch(console.error);
          sentChannels.add(setting.notify_target);
        }
      }

      if (setting.admin_channel_id && !sentChannels.has(setting.admin_channel_id)) {
        const adminCh = message.guild.channels.cache.get(setting.admin_channel_id);
        if (adminCh) await adminCh.send({ embeds: [applyEmbed], components: [buttons] }).catch(console.error);
      }
      return;
    }

    // ---- r! 申請取り消し ----
    if (matched.prefix === "r!") {
      // IDも全角/小文字入力を許容する（例: "ａｐｌ－２０２６…" → "APL-2026…"）
      const id = normalizeInput(matched.body).toUpperCase();
      if (!id) return message.reply(t(lang, "commands.apply.revoke_usage"));

      // 取り消せるのは申請者本人が、申請したサーバーで行う場合のみ
      // （他人・他サーバーの申請は存在を明かさないよう not_found と同じ扱いにする）
      const { rows } = await db.execute({
        sql:  `SELECT * FROM applications WHERE id = ? AND guild_id = ? AND user_id = ?`,
        args: [id, message.guildId, message.author.id],
      });
      if (rows.length === 0) return message.reply(t(lang, "commands.apply.not_found"));

      const app = rows[0];
      if (app.status !== "pending") return message.reply(t(lang, "commands.apply.already", { status: app.status }));

      // 承認・拒否と同時に行われた場合に上書きしないよう、pending のときだけ更新する
      const revoked = await db.execute({
        sql:  `UPDATE applications SET status = 'revoked', resolved_at = ? WHERE id = ? AND status = 'pending'`,
        args: [Date.now(), id],
      });
      if (revoked.rowsAffected === 0) {
        const { rows: latest } = await db.execute({ sql: `SELECT status FROM applications WHERE id = ?`, args: [id] });
        return message.reply(t(lang, "commands.apply.already", { status: latest[0]?.status ?? app.status }));
      }
      await message.reply(t(lang, "commands.apply.revoked", { id }));

      const { rows: settings } = await db
        .execute({ sql: `SELECT * FROM apply_settings WHERE guild_id = ?`, args: [message.guildId] })
        .catch(() => ({ rows: [] }));

      const setting = settings[0];

      const revokeEmbed = new EmbedBuilder()
        .setTitle(t(lang, "commands.apply.cancel_title"))
        .setColor(0xe74c3c)
        .addFields(
          { name: "ID",                                              value: `\`${id}\``,                         inline: true },
          { name: t(lang, "commands.apply.field_content"),          value: truncateField(app.content) },
          { name: t(lang, "commands.apply.field_cancelled_by"),     value: `<@${message.author.id}>`,           inline: true },
        )
        .setTimestamp();

      const revokeNotifiedChannels = new Set();

      if (setting?.notify_type === "channel" && setting?.notify_target) {
        const ch = message.guild.channels.cache.get(setting.notify_target);
        if (ch) { await ch.send({ embeds: [revokeEmbed] }).catch(console.error); revokeNotifiedChannels.add(setting.notify_target); }
      }

      if (setting?.admin_channel_id && !revokeNotifiedChannels.has(setting.admin_channel_id)) {
        const adminCh = message.guild.channels.cache.get(setting.admin_channel_id);
        if (adminCh) await adminCh.send({ embeds: [revokeEmbed] }).catch(console.error);
      }

      if (setting?.notify_type === "dm" && setting?.operator_role_id) {
        const role = message.guild.roles.cache.get(setting.operator_role_id);
        if (role) {
          for (const [, member] of role.members) {
            await member.send({ embeds: [revokeEmbed] }).catch(() => {});
          }
        }
      }
    }
  },
};
