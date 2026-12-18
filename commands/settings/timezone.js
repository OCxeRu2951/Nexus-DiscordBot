import { SlashCommandBuilder, MessageFlags } from "discord.js";
import { t } from "../../utils/i18n.js";
import {
  DEFAULT_TIMEZONE,
  parseTimezone,
  offsetMinutesAt,
  formatOffset,
} from "../../aspects/timezone.js";
import { getUserTimezone, setUserTimezone, clearUserTimezone } from "../../utils/userTimezone.js";

// 既定に戻すときの値（オートコンプリートの先頭に出す）
const RESET_VALUE = "default";
const AUTOCOMPLETE_MAX = 25;

let zoneList = null;
function allZones() {
  if (!zoneList) {
    const zones = Intl.supportedValuesOf("timeZone");
    zoneList = zones.includes("UTC") ? zones : ["UTC", ...zones];
  }
  return zoneList;
}

const currentOffset = (timeZone) => formatOffset(offsetMinutesAt(timeZone, Date.now()));

export default {
  data: new SlashCommandBuilder()
    .setName("timezone")
    .setDescription("Set your time zone for recruitment deadlines (omit to show the current one)")
    .addStringOption((opt) =>
      opt
        .setName("zone")
        .setDescription("Time zone such as Europe/London or UTC+1. \"default\" resets to Asia/Tokyo")
        .setRequired(false)
        .setMaxLength(64)
        .setAutocomplete(true),
    ),

  async execute(interaction, client, lang) {
    const input = interaction.options.getString("zone")?.trim() || null;
    const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

    // ---- 現在の設定を表示 ----
    if (!input) {
      const saved = await getUserTimezone(interaction.user.id);
      const zone  = saved ?? DEFAULT_TIMEZONE;
      return reply(
        t(lang, saved ? "commands.timezone.show" : "commands.timezone.show_default", {
          zone,
          offset: currentOffset(zone),
        }),
      );
    }

    // ---- 既定に戻す ----
    if (input.toLowerCase() === RESET_VALUE) {
      await clearUserTimezone(interaction.user.id);
      return reply(
        t(lang, "commands.timezone.reset", { zone: DEFAULT_TIMEZONE, offset: currentOffset(DEFAULT_TIMEZONE) }),
      );
    }

    // ---- 設定 ----
    const zone = parseTimezone(input);
    if (!zone) {
      return reply(t(lang, "commands.timezone.invalid"));
    }

    await setUserTimezone(interaction.user.id, zone);
    return reply(t(lang, "commands.timezone.set", { zone, offset: currentOffset(zone) }));
  },

  async autocomplete(interaction) {
    const focused = interaction.options.getFocused().trim();
    const query   = focused.normalize("NFKC").toLowerCase().replace(/\s+/g, "_");
    const choices = [];

    if (!query || RESET_VALUE.startsWith(query)) {
      choices.push({ name: `default (${DEFAULT_TIMEZONE})`, value: RESET_VALUE });
    }

    // "UTC+1" などの時差はそのまま候補にする
    const asOffset = query ? parseTimezone(focused) : null;
    if (asOffset && !allZones().includes(asOffset)) {
      choices.push({ name: asOffset, value: asOffset });
    }

    for (const zone of allZones()) {
      if (choices.length >= AUTOCOMPLETE_MAX) break;
      if (query && !zone.toLowerCase().includes(query)) continue;
      choices.push({ name: `${zone} (${currentOffset(zone)})`, value: zone });
    }

    await interaction.respond(choices.slice(0, AUTOCOMPLETE_MAX));
  },
};
