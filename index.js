// Metropolitan Police Service bot: shifts and moderation.
import fs from "node:fs";
import {
  ActionRowBuilder, ChannelType, Client, EmbedBuilder, Events, GatewayIntentBits, PermissionFlagsBits as P,
  SlashCommandBuilder, StringSelectMenuBuilder
} from "discord.js";

try { process.loadEnvFile(".env"); } catch { /* the host may set variables itself */ }

// ---------- settings you can edit ----------
const TIERS = { gold: { label: "Duty Gold", max: 2 }, silver: { label: "Duty Silver", max: 2 }, bronze: { label: "Duty Bronze", max: 3 } };
const ATTENDANCE = {
  attending: { label: "Attending", emoji: "✅", hint: "I will be on duty" },
  provisional: { label: "Provisional", emoji: "🟠", hint: "I may be able to make it" },
  unavailable: { label: "Unable to Attend", emoji: "❌", hint: "I cannot make this shift" }
};

// ---------- saved data ----------
const FILE = process.env.DATA_PATH || "data.json";
export const data = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : {};
const save = () => { fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(data)); fs.renameSync(`${FILE}.tmp`, FILE); };
export const guildData = (id) => (data[id] ??= { settings: {}, shifts: {}, warnings: {}, counter: 0 });

// ---------- UK date and time ----------
export function parseUkTime(date, time) {
  const d = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(date.trim());
  const t = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!d || !t) return null;
  const [day, month, year, hour, minute] = [+d[1], +d[2], +d[3] < 100 ? 2000 + +d[3] : +d[3], +t[1], +t[2]];
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(asUtc);
  if (hour > 23 || minute > 59 || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  // Take off the London offset (summer time) for that moment.
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(check).map((p) => [p.type, +p.value]));
  return asUtc - (Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - asUtc);
}

// ---------- shift message ----------
const stamp = (ms, style) => `<t:${Math.floor(ms / 1000)}:${style}>`;
const fit = (text, max) => (text.length > max ? `${text.slice(0, max - 2)} …` : text);
const people = (shift, key) => Object.entries(shift.responses).filter(([, v]) => v === key).map(([id]) => `<@${id}>`);

export function shiftMessage(shift) {
  const closed = shift.cancelled || Date.now() >= shift.start;
  const leadership = Object.entries(TIERS).map(([key, tier]) => {
    const ids = shift.duty[key];
    return `**${tier.label}:** ${ids.map((id) => `<@${id}>`).join(" ")} **${ids.length}/${tier.max}${ids.length >= tier.max ? " [FULL]" : ""}**`;
  }).join("\n");
  const embed = new EmbedBuilder()
    .setColor(shift.cancelled ? 0x992d22 : 0xf5a623)
    .setTitle(`${shift.cancelled ? "CANCELLED: " : ""}Metropolitan Police Shift`)
    .setDescription([
      "This is a scheduled Metropolitan Police Service shift. All the essential information you need is provided below.",
      "```Duty Leadership ↓```", leadership, "```Additional Information ↓```",
      `**Location:** ${shift.location}`,
      `**Date & Time:** ${stamp(shift.start, "f")} (${stamp(shift.start, "R")})`,
      `**Pre-briefing:** ${stamp(shift.start - shift.lead * 60_000, "t")}`,
      `**Shift Host:** <@${shift.host}>`,
      ...(shift.notes ? [`**Notes:** ${shift.notes}`] : [])
    ].join("\n"))
    .addFields(Object.entries(ATTENDANCE).map(([key, option]) => ({
      name: `${option.emoji} ${option.label} (${people(shift, key).length})`, value: fit(people(shift, key).join(" ") || "None", 1024)
    })))
    .setFooter({ text: `Metropolitan Police Service • Shift #${shift.id}` });

  const attend = new StringSelectMenuBuilder().setCustomId(`att:${shift.id}`).setPlaceholder("Confirm your attendance").setDisabled(closed)
    .addOptions(Object.entries(ATTENDANCE).map(([value, o]) => ({ value, label: o.label, description: o.hint, emoji: o.emoji })));
  const duty = new StringSelectMenuBuilder().setCustomId(`duty:${shift.id}`).setPlaceholder("Take a Duty Leadership position").setDisabled(closed)
    .addOptions([...Object.entries(TIERS).map(([value, t]) => ({ value, label: t.label })), { value: "none", label: "Step down from leadership" }]);
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(attend), new ActionRowBuilder().addComponents(duty)] };
}

// Returns an error message, or null when the choice was saved.
export function choose(shift, userId, menu, value) {
  if (shift.cancelled || Date.now() >= shift.start) return "Sign-ups for this shift are closed.";
  const stepDown = () => Object.values(shift.duty).forEach((ids) => { const n = ids.indexOf(userId); if (n >= 0) ids.splice(n, 1); });
  if (menu === "att") {
    shift.responses[userId] = value;
    if (value === "unavailable") stepDown();
    return null;
  }
  if (value === "none") { stepDown(); return null; }
  if (shift.duty[value].includes(userId)) return null;
  if (shift.duty[value].length >= TIERS[value].max) return `${TIERS[value].label} is full.`;
  stepDown();
  shift.duty[value].push(userId);
  shift.responses[userId] = "attending";
  return null;
}

// ---------- commands ----------
const user = (o, text = "Member") => o.setName("member").setDescription(text).setRequired(true);
const reason = (o) => o.setName("reason").setDescription("Reason").setRequired(true).setMaxLength(400);
const command = (name, description, permission) => new SlashCommandBuilder().setName(name).setDescription(description).setDefaultMemberPermissions(permission ?? null).setContexts(0);
const id = (o) => o.setName("id").setDescription("Shift number (bottom of the shift post)").setRequired(true);

export const commands = [
  command("shiftsetup", "Set up shifts", P.ManageGuild)
    .addChannelOption((o) => o.setName("channel").setDescription("Where shifts are posted").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
    .addRoleOption((o) => o.setName("ping_role").setDescription("Pinged for each shift").setRequired(true))
    .addRoleOption((o) => o.setName("host_role").setDescription("Who can post shifts").setRequired(true))
    .addIntegerOption((o) => o.setName("reminder_minutes").setDescription("Pre-briefing reminder, minutes before (default 15)").setMinValue(5).setMaxValue(120)),
  command("shift", "Manage shifts")
    .addSubcommand((s) => s.setName("post").setDescription("Schedule a shift")
      .addStringOption((o) => o.setName("date").setDescription("DD/MM/YY").setRequired(true))
      .addStringOption((o) => o.setName("time").setDescription("24 hour UK time, e.g. 22:30").setRequired(true))
      .addStringOption((o) => o.setName("location").setDescription("e.g. Croydon Police Station").setRequired(true).setMaxLength(100))
      .addStringOption((o) => o.setName("notes").setDescription("Extra information").setMaxLength(500)))
    .addSubcommand((s) => s.setName("edit").setDescription("Change a shift").addIntegerOption(id)
      .addStringOption((o) => o.setName("date").setDescription("DD/MM/YY"))
      .addStringOption((o) => o.setName("time").setDescription("24 hour UK time"))
      .addStringOption((o) => o.setName("location").setDescription("New location").setMaxLength(100))
      .addStringOption((o) => o.setName("notes").setDescription("New notes").setMaxLength(500)))
    .addSubcommand((s) => s.setName("cancel").setDescription("Cancel a shift").addIntegerOption(id).addStringOption(reason))
    .addSubcommand((s) => s.setName("list").setDescription("Upcoming shifts")),
  command("modlog", "Set the moderation log channel", P.ManageGuild)
    .addChannelOption((o) => o.setName("channel").setDescription("Log channel").addChannelTypes(ChannelType.GuildText).setRequired(true)),
  command("warn", "Warn a member", P.ModerateMembers).addUserOption(user).addStringOption(reason),
  command("warnings", "See a member's warnings", P.ModerateMembers).addUserOption(user),
  command("clearwarnings", "Remove a member's warnings", P.ManageGuild).addUserOption(user),
  command("timeout", "Time out a member", P.ModerateMembers).addUserOption(user)
    .addIntegerOption((o) => o.setName("minutes").setDescription("Length in minutes").setRequired(true).setMinValue(1).setMaxValue(40320)).addStringOption(reason),
  command("untimeout", "Remove a timeout", P.ModerateMembers).addUserOption(user),
  command("kick", "Kick a member", P.KickMembers).addUserOption(user).addStringOption(reason),
  command("ban", "Ban a member", P.BanMembers).addUserOption(user).addStringOption(reason),
  command("unban", "Unban a user", P.BanMembers).addStringOption((o) => o.setName("user_id").setDescription("Their user ID").setRequired(true)),
  command("purge", "Delete recent messages", P.ManageMessages)
    .addIntegerOption((o) => o.setName("amount").setDescription("1 to 100").setRequired(true).setMinValue(1).setMaxValue(100))
];

const quiet = { parse: [] };
const answer = (i, content) => i.editReply({ content, allowedMentions: quiet });

async function refresh(client, shift) {
  const channel = await client.channels.fetch(shift.channelId);
  await channel.messages.edit(shift.messageId, shiftMessage(shift));
}

async function shiftCommand(i, g) {
  const sub = i.options.getSubcommand();
  const { settings } = g;
  if (sub === "list") {
    const upcoming = Object.values(g.shifts).filter((s) => !s.cancelled && s.start > Date.now()).sort((a, b) => a.start - b.start);
    return answer(i, upcoming.slice(0, 15).map((s) => `**#${s.id}** ${stamp(s.start, "f")} • ${s.location}`).join("\n") || "No upcoming shifts.");
  }
  if (!settings.channelId) return answer(i, "An admin needs to run `/shiftsetup` first.");
  if (!i.memberPermissions.has(P.ManageGuild) && !i.member.roles.cache.has(settings.hostRole)) return answer(i, "⛔ Only shift hosts can do that.");

  if (sub === "post") {
    const start = parseUkTime(i.options.getString("date"), i.options.getString("time"));
    if (!start || start <= Date.now()) return answer(i, "Use a future date and time, like `29/12/26` and `22:30`.");
    const shift = { id: ++g.counter, start, location: i.options.getString("location"), notes: i.options.getString("notes"), host: i.user.id,
      lead: settings.lead ?? 15, channelId: settings.channelId, responses: {}, duty: { gold: [], silver: [], bronze: [] } };
    const channel = await i.client.channels.fetch(shift.channelId);
    const message = await channel.send({ content: `<@&${settings.pingRole}>`, allowedMentions: { roles: [settings.pingRole] }, ...shiftMessage(shift) });
    shift.messageId = message.id;
    g.shifts[shift.id] = shift;
    save();
    return answer(i, `✅ Shift #${shift.id} posted in <#${shift.channelId}>.`);
  }

  const shift = g.shifts[i.options.getInteger("id")];
  if (!shift || shift.cancelled) return answer(i, "There is no active shift with that number.");
  const channel = await i.client.channels.fetch(shift.channelId);
  const attendees = [...new Set(Object.entries(shift.responses).filter(([, v]) => v !== "unavailable").map(([u]) => u))];
  if (sub === "cancel") {
    shift.cancelled = true;
    save();
    await refresh(i.client, shift);
    await notify(channel, `❌ **Shift #${shift.id} has been cancelled.** Reason: ${i.options.getString("reason")}`, attendees);
    return answer(i, "Shift cancelled and attendees told.");
  }
  const date = i.options.getString("date"), time = i.options.getString("time");
  if (date || time) {
    if (!date || !time) return answer(i, "To move a shift, give both the date and the time.");
    const start = parseUkTime(date, time);
    if (!start || start <= Date.now()) return answer(i, "Use a future date and time.");
    shift.start = start;
    shift.reminded = false;
  }
  shift.location = i.options.getString("location") ?? shift.location;
  shift.notes = i.options.getString("notes") ?? shift.notes;
  save();
  await refresh(i.client, shift);
  await notify(channel, `📝 **Shift #${shift.id} has been updated.** It starts ${stamp(shift.start, "f")} at ${shift.location}.`, attendees);
  return answer(i, "Shift updated.");
}

// Sends a message that pings the listed members, split so no message is too long.
async function notify(channel, text, ids) {
  for (let n = 0; n === 0 || n < ids.length; n += 60) {
    const batch = ids.slice(n, n + 60);
    await channel.send({ content: `${n === 0 ? text : ""}\n${batch.map((u) => `<@${u}>`).join(" ")}`.trim(), allowedMentions: { users: batch } });
  }
}

export async function sendReminders(client, now = Date.now()) {
  for (const g of Object.values(data)) {
    for (const shift of Object.values(g.shifts)) {
      if (shift.cancelled || shift.closed) continue;
      try {
        if (now >= shift.start) {
          shift.closed = true;
          save();
          await refresh(client, shift); // turns the menus off
        } else if (!shift.reminded && now >= shift.start - shift.lead * 60_000) {
          shift.reminded = true;
          save();
          const ids = Object.entries(shift.responses).filter(([, v]) => v !== "unavailable").map(([u]) => u);
          const channel = await client.channels.fetch(shift.channelId);
          await notify(channel, `🔔 **Pre-briefing reminder:** Shift #${shift.id} starts ${stamp(shift.start, "R")} at **${shift.location}**. Please make your way to the briefing.`, ids);
        }
      } catch (error) {
        console.error(`Shift #${shift.id}:`, error.message);
      }
    }
  }
}

async function moderate(i, g) {
  const name = i.commandName;
  const log = async (text) => {
    const channel = g.settings.modlog && await i.client.channels.fetch(g.settings.modlog).catch(() => null);
    await channel?.send({ embeds: [new EmbedBuilder().setColor(0x1f3a93).setTitle("Moderation log").setDescription(`${text}\n**By:** <@${i.user.id}>`).setTimestamp()] }).catch(() => {});
  };
  if (name === "modlog") { g.settings.modlog = i.options.getChannel("channel").id; save(); return answer(i, "✅ Log channel set."); }
  if (name === "purge") {
    const deleted = await i.channel.bulkDelete(i.options.getInteger("amount"), true);
    await log(`🧹 ${deleted.size} messages deleted in <#${i.channelId}>`);
    return answer(i, `Deleted ${deleted.size} messages. Messages older than 14 days cannot be bulk deleted.`);
  }
  if (name === "unban") {
    const userId = i.options.getString("user_id").trim();
    await i.guild.bans.remove(userId);
    await log(`♻️ Unbanned <@${userId}>`);
    return answer(i, "User unbanned.");
  }
  const target = i.options.getUser("member");
  if (name === "warnings") {
    const list = g.warnings[target.id] ?? [];
    return answer(i, fit(list.map((w, n) => `**${n + 1}.** ${w.reason} • <@${w.by}> • ${stamp(w.at, "d")}`).join("\n") || "No warnings.", 1900));
  }
  if (name === "clearwarnings") { delete g.warnings[target.id]; save(); await log(`🧽 Warnings cleared for <@${target.id}>`); return answer(i, "Warnings cleared."); }

  if (target.id === i.user.id || target.id === i.client.user.id) return answer(i, "You cannot use that on yourself or on me.");
  const member = await i.guild.members.fetch(target.id).catch(() => null);
  if (!member && name !== "ban") return answer(i, "That person is not in the server.");
  if (member && i.user.id !== i.guild.ownerId && (member.id === i.guild.ownerId || member.roles.highest.position >= i.member.roles.highest.position))
    return answer(i, "⛔ Their role is equal to or above yours.");
  const why = name === "untimeout" ? "Timeout removed" : i.options.getString("reason");
  const tell = (text) => target.send(`${text} in **${i.guild.name}**.\nReason: ${why}`).catch(() => {});
  const audit = `${why} (by ${i.user.username})`;

  if (name === "warn") {
    (g.warnings[target.id] ??= []).push({ reason: why, by: i.user.id, at: Date.now() });
    save();
    await tell("You have been warned");
  } else if (name === "timeout") {
    await member.timeout(i.options.getInteger("minutes") * 60_000, audit);
    await tell("You have been timed out");
  } else if (name === "untimeout") {
    await member.timeout(null, audit);
  } else if (name === "kick") {
    await tell("You are being kicked"); // sent first, while we can still reach them
    await member.kick(audit);
  } else if (name === "ban") {
    if (member) await tell("You are being banned");
    await i.guild.bans.create(target.id, { reason: audit });
  }
  await log(`🛡️ **/${name}** <@${target.id}>\n**Reason:** ${why}`);
  return answer(i, `✅ Done: ${name} for <@${target.id}>.`);
}

export async function onInteraction(i) {
  if (!i.guild) return;
  const g = guildData(i.guild.id);
  try {
    if (i.isStringSelectMenu()) {
      const [menu, shiftId] = i.customId.split(":");
      const shift = g.shifts[shiftId];
      if (!shift) return await i.reply({ content: "That shift no longer exists.", ephemeral: true });
      const problem = choose(shift, i.user.id, menu, i.values[0]);
      if (problem) return await i.reply({ content: problem, ephemeral: true });
      save();
      return await i.update(shiftMessage(shift));
    }
    if (!i.isChatInputCommand()) return;
    await i.deferReply({ ephemeral: true });
    if (i.commandName === "shiftsetup") {
      Object.assign(g.settings, { channelId: i.options.getChannel("channel").id, pingRole: i.options.getRole("ping_role").id,
        hostRole: i.options.getRole("host_role").id, lead: i.options.getInteger("reminder_minutes") ?? g.settings.lead ?? 15 });
      save();
      return await answer(i, "✅ Shifts are set up. Use `/shift post`.");
    }
    return await (i.commandName === "shift" ? shiftCommand(i, g) : moderate(i, g));
  } catch (error) {
    console.error(error);
    const content = "⚠️ That did not work. Check my permissions and role position.";
    await (i.deferred || i.replied ? i.editReply({ content }) : i.reply({ content, ephemeral: true })).catch(() => {});
  }
}

if (!process.env.NO_LOGIN) {
  if (!process.env.DISCORD_TOKEN) { console.error("Add DISCORD_TOKEN to your .env file."); process.exit(1); }
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const register = (guild) => guild.commands.set(commands.map((c) => c.toJSON())).catch((e) => console.error("Commands:", e.message));
  client.once(Events.ClientReady, async () => {
    await Promise.all(client.guilds.cache.map(register));
    console.log(`Online as ${client.user.tag}. Commands registered.`);
    setInterval(() => sendReminders(client), 30_000);
  });
  client.on(Events.GuildCreate, register);
  client.on(Events.InteractionCreate, onInteraction);
  client.login(process.env.DISCORD_TOKEN);
}
