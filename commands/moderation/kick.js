import { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType } from "discord.js";
import { t } from "../../utils/i18n.js";
import { sendModLog } from "../../utils/modLog.js";
import { getExecutor, outranks } from "../../utils/hierarchy.js";

export default {
  data: new SlashCommandBuilder()
    .setName("kick")
    .setDescription("Kick a user")
    .setContexts(InteractionContextType.Guild)
    .addUserOption((opt) => opt.setName("user").setDescription("Target user").setRequired(true))
    .addStringOption((opt) => opt.setName("reason").setDescription("Reason").setRequired(false).setMaxLength(512))
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),

  async execute(interaction, client, lang) {
    const target = interaction.options.getUser("user");
    const reason = interaction.options.getString("reason") ?? t(lang, "commands.common.no_reason");

    if (target.id === interaction.user.id) return interaction.reply({ content: t(lang, "commands.kick.self"), ephemeral: true });
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) return interaction.reply({ content: t(lang, "commands.kick.not_found"), ephemeral: true });
    if (!member.kickable) return interaction.reply({ content: t(lang, "commands.kick.no_permission"), ephemeral: true });
    if (!outranks(await getExecutor(interaction), member)) {
      return interaction.reply({ content: t(lang, "commands.common.target_higher"), ephemeral: true });
    }

    await target.send(t(lang, "commands.kick.dm", { guild: interaction.guild.name, reason })).catch(() => {});
    await member.kick(reason);
    await interaction.reply(t(lang, "commands.kick.success", { userId: target.id }));
    await sendModLog(interaction.guild, "kick", target, interaction.user, reason);
  },
};
