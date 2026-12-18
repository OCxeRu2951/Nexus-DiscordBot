import {
  SlashCommandBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";
import { t } from "../../utils/i18n.js";
import { publishRecruit, displayNameOf, visibilityChannelIdOf } from "../../components/recruit/index.js";
import { RECRUIT_LIMITS as L, parseDeadlineOption } from "../../components/recruit/prefixSyntax.js";
import { resolveUserTimezone } from "../../utils/userTimezone.js";

const DEADLINE_TEXT_MAX = 40;

export default {
  data: new SlashCommandBuilder()
    .setName("recruit")
    .setDescription("Create a recruitment post with join buttons")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName("title")
        .setDescription("Recruitment title")
        .setRequired(true)
        .setMaxLength(L.titleMax),
    )
    .addIntegerOption((opt) =>
      opt
        .setName("capacity")
        .setDescription("Number of participants (1-50, unlimited if omitted)")
        .setRequired(false)
        .setMinValue(L.capacityMin)
        .setMaxValue(L.capacityMax),
    )
    .addIntegerOption((opt) =>
      opt
        .setName("duration")
        .setDescription("Minutes until the deadline (1-525600, none if omitted)")
        .setRequired(false)
        .setMinValue(L.durationMin)
        .setMaxValue(L.durationMax),
    )
    .addStringOption((opt) =>
      opt
        .setName("deadline")
        .setDescription("Deadline date and time, e.g. 12/24 21:00 (your /timezone, default JST; UTC+1 also works)")
        .setRequired(false)
        .setMaxLength(DEADLINE_TEXT_MAX),
    )
    .addStringOption((opt) =>
      opt
        .setName("description")
        .setDescription("Details such as date, time and requirements")
        .setRequired(false)
        .setMaxLength(L.descriptionMax),
    )
    .addRoleOption((opt) =>
      opt
        .setName("mention")
        .setDescription("Role to notify when posting")
        .setRequired(false),
    )
    .addBooleanOption((opt) =>
      opt
        .setName("thread")
        .setDescription("Create a thread or forum post for this recruitment (default: on)")
        .setRequired(false),
    ),

  async execute(interaction, client, lang) {
    const title       = interaction.options.getString("title").trim();
    const capacity    = interaction.options.getInteger("capacity");
    const duration    = interaction.options.getInteger("duration");
    const deadlineText = interaction.options.getString("deadline")?.trim() || null;
    const description = interaction.options.getString("description")?.trim() || null;
    const role        = interaction.options.getRole("mention");
    const thread      = interaction.options.getBoolean("thread") ?? true;

    // ---- 締切 ----
    // duration（分）か deadline（日時。/timezone の設定、未設定なら日本時間で読む）のどちらか一方
    if (duration && deadlineText) {
      return interaction.reply({
        content: t(lang, "commands.recruit.error_deadline_both"),
        flags:   MessageFlags.Ephemeral,
      });
    }

    let endAt = duration ? Date.now() + duration * 60 * 1000 : null;
    if (deadlineText) {
      const timeZone = await resolveUserTimezone(interaction.user.id);
      const parsed = parseDeadlineOption(deadlineText, Date.now(), timeZone);
      if (!parsed.ok) {
        return interaction.reply({
          content: t(lang, `commands.recruit.${parsed.error}`, parsed.vars),
          flags:   MessageFlags.Ephemeral,
        });
      }
      endAt = parsed.endAt;
    }

    // ---- メンション権限チェック ----
    // Botの権限を借りて、本人がメンションできないロールや @everyone を鳴らせないようにする
    let mentionContent  = null;
    let allowedMentions = { parse: [] };

    if (role) {
      const canMentionEveryone =
        interaction.memberPermissions?.has(PermissionFlagsBits.MentionEveryone) ?? false;
      const isEveryone = role.id === interaction.guildId;

      if ((isEveryone || !role.mentionable) && !canMentionEveryone) {
        return interaction.reply({
          content: t(lang, "commands.recruit.mention_forbidden"),
          flags:   MessageFlags.Ephemeral,
        });
      }

      if (isEveryone) {
        mentionContent  = "@everyone";
        allowedMentions = { parse: ["everyone"] };
      } else {
        mentionContent  = `<@&${role.id}>`;
        allowedMentions = { roles: [role.id] };
      }
    }

    await interaction.deferReply();

    await publishRecruit(client, {
      send:      (payload) => interaction.editReply(payload),
      edit:      (payload) => interaction.editReply(payload),
      guildId:   interaction.guildId,
      channelId: interaction.channelId,
      viewChannelId: visibilityChannelIdOf(interaction.channel),
      authorId:  interaction.user.id,
      authorName: displayNameOf(interaction.member, interaction.user),
      title,
      description,
      capacity,
      endAt,
      lang,
      createThread: thread,
    });

    // 編集ではメンション通知が飛ばないため、ロール通知は別メッセージで送る
    if (mentionContent) {
      await interaction
        .followUp({
          content: t(lang, "commands.recruit.mention_notice", { mention: mentionContent, title }),
          allowedMentions,
        })
        .catch(console.error);
    }
  },
};
