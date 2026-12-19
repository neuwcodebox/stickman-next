import { resolve } from "node:path";

export interface Config {
  guildId: string;
  database: string;
  readyFile?: string;
  staffRoleId?: string;
  memberRoleId?: string;
  punishRoleId?: string;
  autoModeration?: { quietChannelId: string };
  subchannelCategoryId?: string;
  subchannelApprovalChannelId?: string;
  worksChannelId?: string;
  questionsChannelId?: string;
  generalChannelId?: string;
  verificationChannelId?: string;
  verificationUrl?: string;
}

export const databasePath = (env = process.env): string =>
  resolve(env.STICKMAN_DB || "./data/stickman.sqlite");

export function snowflake(value: string, label: string): string {
  if (
    !/^\d{1,20}$/.test(value) ||
    BigInt(value) <= 0n ||
    BigInt(value) > 18_446_744_073_709_551_615n
  ) {
    throw new Error(`${label} must be a valid Discord ID.`);
  }
  return value;
}

export function loadConfig(env = process.env): Config {
  const id = (key: string) => (env[key] ? snowflake(env[key], key) : undefined);
  const guildId = id("DISCORD_GUILD_ID");
  if (!guildId) throw new Error("DISCORD_GUILD_ID is required.");
  const verificationUrl = env.DISCORD_VERIFICATION_URL;
  if (verificationUrl && new URL(verificationUrl).protocol !== "https:") {
    throw new Error("DISCORD_VERIFICATION_URL must use HTTPS.");
  }
  const spamMode = env.DISCORD_AUTO_MODERATION;
  if (spamMode && spamMode !== "off" && spamMode !== "on")
    throw new Error("DISCORD_AUTO_MODERATION must be on or off.");
  const quietChannelId = id("DISCORD_QUIET_CHANNEL_ID");
  if (
    spamMode === "on" &&
    (!quietChannelId ||
      !id("DISCORD_VERIFICATION_CHANNEL_ID") ||
      !id("DISCORD_STAFF_ROLE_ID") ||
      !id("DISCORD_MEMBER_ROLE_ID") ||
      !id("DISCORD_PUNISH_ROLE_ID"))
  )
    throw new Error("Automatic moderation requires the exempt channels and moderation roles.");
  return {
    autoModeration: spamMode === "on" && quietChannelId ? { quietChannelId } : undefined,
    database: databasePath(env),
    readyFile: env.STICKMAN_READY_FILE || undefined,
    guildId,
    staffRoleId: id("DISCORD_STAFF_ROLE_ID"),
    memberRoleId: id("DISCORD_MEMBER_ROLE_ID"),
    punishRoleId: id("DISCORD_PUNISH_ROLE_ID"),
    subchannelCategoryId: id("DISCORD_SUBCHANNEL_CATEGORY_ID"),
    subchannelApprovalChannelId: id("DISCORD_SUBCHANNEL_APPROVAL_CHANNEL_ID"),
    worksChannelId: id("DISCORD_WORKS_CHANNEL_ID"),
    questionsChannelId: id("DISCORD_QUESTIONS_CHANNEL_ID"),
    generalChannelId: id("DISCORD_GENERAL_CHANNEL_ID"),
    verificationChannelId: id("DISCORD_VERIFICATION_CHANNEL_ID"),
    verificationUrl,
  };
}
