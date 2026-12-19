import { randomInt } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ChannelType,
  type ChatInputCommandInteraction,
  EmbedBuilder,
  type GuildMember,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import type { Config } from "../config.js";
import { transaction } from "../store.js";

interface Profile {
  description: string;
  level: string;
  xp: number;
}
export class CommunityStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly guild: string,
  ) {}

  profile(id: string): Profile {
    return (
      (this.db
        .prepare("SELECT description,level,xp FROM profile WHERE guild=? AND user=?")
        .get(this.guild, id) as Profile | undefined) ?? { description: "", level: "0", xp: 0 }
    );
  }

  setDescription(id: string, description: string) {
    this.db
      .prepare(`INSERT INTO profile VALUES (?, ?, ?, '0', 0)
      ON CONFLICT(guild,user) DO UPDATE SET description=excluded.description`)
      .run(this.guild, id, description);
  }

  award(id: string, amount: number) {
    if (amount <= 0) return;
    transaction(this.db, () => {
      const prior = this.profile(id);
      const xp = prior.xp + amount;
      const level = BigInt(prior.level) + BigInt(Math.floor(xp / 1000));
      this.db
        .prepare(`INSERT INTO profile VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(guild,user) DO UPDATE SET level=excluded.level, xp=excluded.xp`)
        .run(this.guild, id, prior.description, level.toString(), xp % 1000);
    });
  }

  keywords(id: string) {
    return this.db
      .prepare("SELECT word FROM keyword WHERE guild=? AND user=? ORDER BY word")
      .all(this.guild, id)
      .map((row) => String(row.word));
  }

  toggleKeyword(id: string, word: string) {
    return transaction(this.db, () => {
      const saved = this.keywords(id);
      if (saved.includes(word)) {
        this.db
          .prepare("DELETE FROM keyword WHERE guild=? AND user=? AND word=?")
          .run(this.guild, id, word);
        return "removed";
      }
      if (saved.length >= 10) return "limit";
      this.db.prepare("INSERT INTO keyword VALUES (?, ?, ?)").run(this.guild, id, word);
      return "added";
    });
  }

  subscribers(author: string, content: string) {
    return this.db
      .prepare(
        "SELECT DISTINCT user FROM keyword WHERE guild=? AND user<>? AND length(word)>0 AND instr(?,word)>0",
      )
      .all(this.guild, author, content)
      .map((row) => String(row.user));
  }

  presence() {
    return this.db
      .prepare("SELECT text FROM presence WHERE guild=? ORDER BY text")
      .all(this.guild)
      .map((row) => String(row.text));
  }

  setPresence(text: string, enable: boolean) {
    if (enable)
      this.db.prepare("INSERT OR IGNORE INTO presence VALUES (?, ?)").run(this.guild, text);
    else this.db.prepare("DELETE FROM presence WHERE guild=? AND text=?").run(this.guild, text);
  }
}

function choose(input: string) {
  const split = input.includes("\n") ? /\r?\n/ : input.includes(",") ? "," : /\s+/;
  const parts = input
    .split(split)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts[randomInt(parts.length)] : undefined;
}

export const communityCommands = [
  new SlashCommandBuilder().setName("ping").setDescription("봇 연결 상태 확인"),
  new SlashCommandBuilder()
    .setName("pick")
    .setDescription("목록에서 하나 고르기")
    .addStringOption((o) =>
      o
        .setName("choices")
        .setDescription("줄바꿈, 쉼표 또는 공백으로 구분")
        .setRequired(true)
        .setMaxLength(1800),
    ),
  new SlashCommandBuilder()
    .setName("profile")
    .setDescription("소개와 레벨 보기")
    .addUserOption((o) => o.setName("member").setDescription("볼 회원")),
  new SlashCommandBuilder()
    .setName("introduce")
    .setDescription("내 프로필 소개 수정")
    .addStringOption((o) =>
      o.setName("text").setDescription("한 줄 소개. 비우면 삭제").setMaxLength(1000),
    ),
  new SlashCommandBuilder()
    .setName("keyword")
    .setDescription("개인 키워드 알림 관리")
    .addStringOption((o) =>
      o.setName("word").setDescription("비우면 목록, 입력하면 등록 또는 해제").setMaxLength(160),
    ),
  new SlashCommandBuilder()
    .setName("presence")
    .setDescription("봇 상태 문구 관리")
    .addSubcommand((s) => s.setName("list").setDescription("상태 문구 목록"))
    .addSubcommand((s) =>
      s
        .setName("add")
        .setDescription("상태 문구 추가")
        .addStringOption((o) =>
          o.setName("text").setDescription("상태 문구").setRequired(true).setMaxLength(128),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName("remove")
        .setDescription("상태 문구 삭제")
        .addStringOption((o) =>
          o.setName("text").setDescription("상태 문구").setRequired(true).setMaxLength(128),
        ),
    ),
].map((command) => command.toJSON());

export async function handleCommunity(
  interaction: ChatInputCommandInteraction,
  store: CommunityStore,
): Promise<boolean> {
  const say = (content: string, privateReply = true) =>
    interaction.reply({
      content,
      flags: privateReply ? MessageFlags.Ephemeral : undefined,
      allowedMentions: { parse: [] },
    });
  switch (interaction.commandName) {
    case "ping":
      await say("pong!", false);
      break;
    case "pick":
      await say(
        choose(interaction.options.getString("choices", true)) ?? "후보를 하나 이상 입력해주세요.",
        false,
      );
      break;
    case "profile": {
      const user = interaction.options.getUser("member") ?? interaction.user;
      const member = await interaction.guild?.members.fetch(user.id);
      const { description, level, xp } = store.profile(user.id);
      const embed = new EmbedBuilder()
        .setTitle(member?.displayName ?? user.displayName)
        .setThumbnail(member?.displayAvatarURL() ?? user.displayAvatarURL())
        .setColor(0xffe0a0)
        .setDescription(description.slice(0, 4096) || "\u200B")
        .addFields({ name: "Level", value: `${level} (${xp}/1000 Exp)` });
      await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
      break;
    }
    case "introduce":
      store.setDescription(
        interaction.user.id,
        interaction.options.getString("text")?.trim() ?? "",
      );
      await say("소개를 저장했어요.");
      break;
    case "keyword": {
      const word = interaction.options.getString("word")?.trim();
      if (!word)
        await say(
          store.keywords(interaction.user.id).join("\n").slice(0, 1950) ||
            "등록한 키워드가 없어요.",
        );
      else {
        const state = store.toggleKeyword(interaction.user.id, word);
        await say(
          state === "limit"
            ? "키워드는 10개까지 등록할 수 있어요."
            : state === "added"
              ? "키워드를 등록했어요."
              : "키워드를 해제했어요.",
        );
      }
      break;
    }
    case "presence": {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const app = await interaction.client.application.fetch();
      const owner = app.owner;
      const ownerId = owner && ("ownerId" in owner ? owner.ownerId : owner.id);
      if (ownerId !== interaction.user.id) {
        await interaction.editReply("상태 문구를 관리할 권한이 없어요.");
        break;
      }
      const action = interaction.options.getSubcommand();
      if (action === "list") {
        const lines = store.presence().join("\n");
        if (lines.length > 1950) {
          await interaction.editReply({
            files: [{ attachment: Buffer.from(lines), name: "presence.txt" }],
          });
        } else
          await interaction.editReply({
            content: lines || "등록한 문구가 없어요.",
            allowedMentions: { parse: [] },
          });
      } else {
        const word = interaction.options.getString("text", true).trim();
        if (!word) await interaction.editReply("비어 있지 않은 상태 문구를 입력해주세요.");
        else {
          store.setPresence(word, action === "add");
          await interaction.editReply(
            action === "add" ? "상태 문구를 추가했어요." : "상태 문구를 제거했어요.",
          );
        }
      }
      break;
    }
    default:
      return false;
  }
  return true;
}

const legacyXpChannels = {
  작품: "worksChannelId",
  질문: "questionsChannelId",
  일반: "generalChannelId",
} as const;

export function legacyXpConfig(
  config: Config,
  channel: { id: string; name: string; type: ChannelType },
  channels: Iterable<{ name: string; type: ChannelType }>,
): Config {
  if (!Object.hasOwn(legacyXpChannels, channel.name)) return config;
  const key = legacyXpChannels[channel.name as keyof typeof legacyXpChannels];
  if (!key || config[key] || channel.type !== ChannelType.GuildText) return config;
  let matches = 0;
  for (const candidate of channels) {
    if (
      candidate.type === ChannelType.GuildText &&
      candidate.name === channel.name &&
      ++matches > 1
    )
      return config;
  }
  return matches === 1 ? { ...config, [key]: channel.id } : config;
}

export function experienceFor(message: Pick<Message, "content" | "channelId">, config: Config) {
  if (message.channelId === config.verificationChannelId) return 0;
  if (isCafeWork(message, config)) return 500;
  if (message.channelId === config.questionsChannelId) return 10;
  if (message.channelId === config.generalChannelId) return 4;
  return 1;
}

export function isCafeWork(message: Pick<Message, "content" | "channelId">, config: Config) {
  return (
    message.channelId === config.worksChannelId &&
    /(?:^|[\s<(])https?:\/\/cafe\.naver\.com\/powdertoy\//i.test(message.content)
  );
}

export async function onMessage(message: Message, store: CommunityStore, config: Config) {
  if (
    message.guild?.id !== config.guildId ||
    !message.inGuild() ||
    message.author.bot ||
    message.webhookId ||
    message.system
  )
    return;
  const guild = message.guild;
  const xpConfig = legacyXpConfig(config, message.channel, guild.channels.cache.values());
  store.award(message.author.id, experienceFor(message, xpConfig));
  if (isCafeWork(message, xpConfig)) await message.react("❤️").catch(() => undefined);
  if (
    !message.content ||
    message.mentions.users.size ||
    message.mentions.everyone ||
    message.mentions.roles.size
  )
    return;
  for (const id of store.subscribers(message.author.id, message.content)) {
    try {
      const member = await guild.members.fetch({ user: id, force: true });
      if (!message.channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)) continue;
      if (
        message.channel.isThread() &&
        message.channel.type === ChannelType.PrivateThread &&
        !message.channel.permissionsFor(member)?.has(PermissionFlagsBits.ManageThreads)
      ) {
        // ViewChannel alone does not grant access to a private thread.
        if (!(await message.channel.members.fetch(id).catch(() => null))) continue;
      }
      await member.send({
        content:
          `[${guild.name} / ${message.channel.name}] ${message.author.displayName}\n${message.content.slice(0, 1550)}\n${message.url}`.slice(
            0,
            2000,
          ),
        allowedMentions: { parse: [] },
      });
    } catch {
      // Unknown permissions or disabled DMs are not a reason to disclose content elsewhere.
    }
  }
}

export async function welcomeMessage(member: GuildMember, config: Config) {
  if (member.guild.id !== config.guildId || member.user.bot || !config.verificationUrl) return;
  await member.send({
    content: `TPT & Logisim 서버에 오신 걸 환영해요. Discord 별명을 카페 닉네임과 같게 바꾸고, ${config.verificationUrl} 에 인증 댓글을 남겨주세요. 스태프가 확인한 뒤 회원 역할을 부여해드려요.`,
    allowedMentions: { parse: [] },
  });
}
