import type { DatabaseSync } from "node:sqlite";
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  ChannelType,
  type ChatInputCommandInteraction,
  type Guild,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import type { Config } from "../config.js";
import { fetchMember, GuildActionError, requireStaff } from "./access.js";
import { Moderation } from "./moderation.js";
import type { SpamPenalty } from "./spam.js";
import { Subchannels } from "./subchannels.js";

const builders = [
  new SlashCommandBuilder()
    .setName("welcome")
    .setDescription("스태프가 카페 인증 회원을 승인합니다")
    .addUserOption((o) => o.setName("member").setDescription("첫 번째 회원").setRequired(true))
    .addUserOption((o) => o.setName("member2").setDescription("두 번째 회원"))
    .addUserOption((o) => o.setName("member3").setDescription("세 번째 회원"))
    .addUserOption((o) => o.setName("member4").setDescription("네 번째 회원"))
    .addUserOption((o) => o.setName("member5").setDescription("다섯 번째 회원"))
    .addStringOption((o) => o.setName("additional").setDescription("추가 회원 멘션 또는 ID 목록")),
  new SlashCommandBuilder()
    .setName("punish")
    .setDescription("스태프가 회원을 정지합니다")
    .addUserOption((o) => o.setName("member").setDescription("정지할 회원").setRequired(true))
    .addIntegerOption((o) =>
      o.setName("seconds").setDescription("정지 기간(초). 음수 또는 생략은 무기한"),
    ),
  new SlashCommandBuilder()
    .setName("release")
    .setDescription("스태프가 회원 정지를 해제합니다")
    .addUserOption((o) => o.setName("member").setDescription("해제할 회원").setRequired(true)),
  new SlashCommandBuilder()
    .setName("subchannel")
    .setDescription("선택형 비공개 서브채널")
    .addSubcommand((s) =>
      s
        .setName("request")
        .setDescription("채널 개설 신청")
        .addStringOption((o) =>
          o.setName("name").setDescription("채널명").setRequired(true).setMaxLength(20),
        )
        .addStringOption((o) =>
          o
            .setName("topic")
            .setDescription("목록에 공개할 채널 주제")
            .setRequired(true)
            .setMaxLength(500),
        ),
    )
    .addSubcommand((s) => s.setName("pending").setDescription("스태프가 채널 신청을 봅니다"))
    .addSubcommand((s) =>
      s
        .setName("decide")
        .setDescription("스태프가 채널 신청을 승인하거나 거절합니다")
        .addStringOption((o) => o.setName("request").setDescription("신청 ID").setRequired(true))
        .addBooleanOption((o) =>
          o.setName("approve").setDescription("승인 여부").setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s.setName("review").setDescription("스태프가 확인할 채널 및 정지 기록을 봅니다"),
    )
    .addSubcommand((s) => s.setName("list").setDescription("개설된 채널과 주제를 봅니다"))
    .addSubcommand((s) =>
      s
        .setName("join")
        .setDescription("선택한 채널에 참여합니다")
        .addStringOption((o) => o.setName("name").setDescription("채널명").setRequired(true)),
    )
    .addSubcommand((s) =>
      s
        .setName("leave")
        .setDescription("선택한 채널에서 나갑니다")
        .addStringOption((o) => o.setName("name").setDescription("채널명").setRequired(true)),
    )
    .addSubcommand((s) =>
      s
        .setName("close")
        .setDescription("스태프가 기존 채널 폐쇄를 확인합니다")
        .addStringOption((o) =>
          o.setName("name").setDescription("폐쇄할 채널명").setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName("adopt-legacy")
        .setDescription("기존 서브채널 연결을 미리 보거나 적용합니다")
        .addBooleanOption((o) => o.setName("apply").setDescription("연결을 적용합니다")),
    )
    .addSubcommand((s) =>
      s
        .setName("adopt")
        .setDescription("기존 채널·참가 역할을 변경하지 않고 연결합니다")
        .addChannelOption((o) =>
          o
            .setName("channel")
            .setDescription("기존 비공개 채널")
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true),
        )
        .addRoleOption((o) =>
          o.setName("role").setDescription("기존 채널의 참가 역할").setRequired(true),
        ),
    ),
];
export const guildCommands = builders.map((command) => command.toJSON());

const messageOptions = { allowedMentions: { parse: [] as [] } };
const services = new WeakMap<DatabaseSync, { moderation: Moderation; subchannels: Subchannels }>();
const restoring = new WeakMap<DatabaseSync, Promise<{ name: string; topic: string }[]>>();

export function additionalMemberIds(text: string | null): string[] {
  if (!text?.trim()) return [];
  const ids = text
    .trim()
    .split(/[\s,]+/u)
    .map((part) => {
      const id = /^(?:<@!?(\d{17,20})>|(\d{17,20}))$/u.exec(part);
      if (!id) throw new GuildActionError("추가 회원은 멘션 또는 Discord ID로 입력하세요.");
      return id[1] ?? id[2] ?? "";
    });
  return [...new Set(ids)];
}

function getServices(db: DatabaseSync, config: Config) {
  const found = services.get(db);
  if (found) return found;
  const pair = { moderation: new Moderation(db, config), subchannels: new Subchannels(db, config) };
  services.set(db, pair);
  return pair;
}

export function restoreLegacySubchannels(guild: Guild, db: DatabaseSync, config: Config) {
  const inProgress = restoring.get(db);
  if (inProgress) return inProgress;
  const pending = getServices(db, config)
    .subchannels.restoreLegacy(guild)
    .finally(() => restoring.delete(db));
  restoring.set(db, pending);
  return pending;
}

export async function punishSpam(
  guild: Guild,
  db: DatabaseSync,
  config: Config,
  author: string,
  penalty: SpamPenalty,
) {
  return getServices(db, config).moderation.punishSpam(guild, author, penalty);
}

export async function reconcilePunishments(
  guild: Guild,
  db: DatabaseSync,
  config: Config,
): Promise<void> {
  if (guild.id !== config.guildId) return;
  await getServices(db, config).moderation.reconcile(guild);
}

export async function handleGuildInteraction(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  db: DatabaseSync,
  config: Config,
): Promise<boolean> {
  if (
    interaction.isButton()
      ? !interaction.customId.startsWith("sticksub:")
      : !guildCommands.some((command) => command.name === interaction.commandName)
  )
    return false;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const guild = interaction.guild;
    if (!guild || guild.id !== config.guildId)
      throw new GuildActionError("설정된 서버에서만 사용할 수 있습니다.");
    const { moderation, subchannels } = getServices(db, config);
    const user = interaction.user.id;
    let result: string;
    if (interaction.isButton()) {
      const [, action, id, target = ""] = interaction.customId.split(":");
      if (!id || !/^[a-f\d-]{36}$/u.test(id)) throw new GuildActionError("처리할 요청이 없습니다.");
      if (action === "close") {
        if (
          target !== user ||
          (interaction.message.interactionMetadata &&
            interaction.message.interactionMetadata.user.id !== user)
        ) {
          throw new GuildActionError("폐쇄를 요청한 스태프만 확인할 수 있습니다.");
        }
        result = await subchannels.close(guild, user, id);
      } else if (
        (action === "approve" || action === "reject") &&
        interaction.channelId === (target || config.subchannelApprovalChannelId)
      ) {
        result = await subchannels.decide(guild, user, id, action === "approve");
      } else {
        throw new GuildActionError("이 채널에서 승인할 수 없습니다.");
      }
    } else if (interaction.commandName === "welcome") {
      const targets = [interaction.options.getUser("member", true).id];
      for (const n of [2, 3, 4, 5]) {
        const target = interaction.options.getUser(`member${n}`);
        if (target) targets.push(target.id);
      }
      targets.push(...additionalMemberIds(interaction.options.getString("additional")));
      result = await moderation.welcome(guild, user, targets);
    } else if (interaction.commandName === "punish") {
      const seconds = interaction.options.getInteger("seconds");
      result = await moderation.punish(
        guild,
        user,
        interaction.options.getUser("member", true).id,
        seconds !== null && seconds < 0 ? null : seconds,
      );
    } else if (interaction.commandName === "release") {
      result = await moderation.release(
        guild,
        user,
        interaction.options.getUser("member", true).id,
      );
    } else {
      const action = interaction.options.getSubcommand();
      if (action === "request") {
        const applicant = await fetchMember(guild, user);
        const item = await subchannels.request(
          guild,
          user,
          interaction.options.getString("name", true),
          interaction.options.getString("topic", true),
        );
        if (config.staffRoleId && applicant.roles.cache.has(config.staffRoleId)) {
          try {
            result = await subchannels.decide(guild, user, item.id, true);
          } catch (error) {
            await subchannels.abandonUnpublished(guild, item.id).catch(() => undefined);
            throw error;
          }
        } else {
          const configured = config.subchannelApprovalChannelId;
          const approval = configured
            ? await guild.channels.fetch(configured, { force: true })
            : interaction.channel;
          if (approval?.isSendable()) {
            try {
              const staff = config.staffRoleId;
              await approval.send({
                content: `${staff ? `<@&${staff}> ` : ""}서브채널 신청: **${item.name}**\n신청자: <@${user}>\n${item.topic}`,
                components: [
                  new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder()
                      .setCustomId(`sticksub:approve:${item.id}:${approval.id}`)
                      .setLabel("승인")
                      .setStyle(ButtonStyle.Success),
                    new ButtonBuilder()
                      .setCustomId(`sticksub:reject:${item.id}:${approval.id}`)
                      .setLabel("거절")
                      .setStyle(ButtonStyle.Danger),
                  ),
                ],
                allowedMentions: { parse: [], roles: staff ? [staff] : [] },
              });
            } catch {
              // Staff can still decide from the in-guild queue.
            }
          }
          result = "신청을 보냈습니다. 스태프 승인 후 참여할 수 있습니다.";
        }
      } else if (action === "pending") {
        const entries = (await subchannels.pending(guild, user))
          .map((item) => `${item.name} · ${item.id} · ${item.topic}`)
          .join("\n");
        if (entries.length > 1800) {
          await interaction.editReply({
            content: "대기 중인 채널 신청",
            files: [new AttachmentBuilder(Buffer.from(entries), { name: "pending.txt" })],
            ...messageOptions,
          });
          return true;
        }
        result = entries || "대기 중인 신청이 없습니다.";
      } else if (action === "decide") {
        const id = interaction.options.getString("request", true);
        if (!/^[a-f\d-]{36}$/u.test(id)) throw new GuildActionError("올바른 신청 ID가 필요합니다.");
        result = await subchannels.decide(
          guild,
          user,
          id,
          interaction.options.getBoolean("approve", true),
        );
      } else if (action === "review") {
        await requireStaff(guild, user, config.staffRoleId);
        const channels = subchannels
          .reviewEntries(guild)
          .map(
            (item) =>
              `채널 ${item.name}: ${item.state} · 채널 ${item.channel_id ?? "-"} · 역할 ${item.role_id ?? "-"}`,
          );
        const states = db
          .prepare(
            "SELECT user,state FROM punishment WHERE guild=? AND state IN ('needs_review','pending_review') ORDER BY user",
          )
          .all(guild.id)
          .map((row) => `회원 ${String(row.user)}: ${String(row.state)}`);
        const entries = [...channels, ...states].join("\n");
        if (entries.length > 1800) {
          await interaction.editReply({
            content: "확인할 기록",
            files: [new AttachmentBuilder(Buffer.from(entries), { name: "review.txt" })],
            ...messageOptions,
          });
          return true;
        }
        result = entries || "확인이 필요한 기록이 없습니다.";
      } else if (action === "list") {
        const listedOnly = await restoreLegacySubchannels(guild, db, config);
        const list = [
          ...subchannels.list(guild).map(({ name, topic }) => `${name}: ${topic}`),
          ...listedOnly.map(({ name, topic }) => `${name}: ${topic} · 참가 역할 권한 확인 필요`),
        ].join("\n");
        if (list.length > 1800) {
          await interaction.editReply({
            content: "서브채널 목록",
            files: [new AttachmentBuilder(Buffer.from(list), { name: "channels.txt" })],
            ...messageOptions,
          });
          return true;
        }
        result = list || "개설된 채널이 없습니다.";
      } else if (action === "close") {
        await requireStaff(guild, user, config.staffRoleId);
        const item = subchannels.lookup(guild, interaction.options.getString("name", true));
        await interaction.editReply({
          content: `'${item.name}' 채널과 메시지를 영구 삭제합니다. 계속할까요?`,
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setCustomId(`sticksub:close:${item.id}:${user}`)
                .setLabel("영구 삭제")
                .setStyle(ButtonStyle.Danger),
            ),
          ],
          ...messageOptions,
        });
        return true;
      } else if (action === "adopt-legacy") {
        const apply = interaction.options.getBoolean("apply") === true;
        const results = await subchannels.adoptLegacy(guild, user, apply);
        const content = results.join("\n") || "지정 카테고리에 텍스트 채널이 없습니다.";
        if (content.length > 1800) {
          await interaction.editReply({
            content: apply ? "기존 서브채널 연결 결과" : "기존 서브채널 연결 미리보기",
            files: [new AttachmentBuilder(Buffer.from(content), { name: "subchannels.txt" })],
            ...messageOptions,
          });
          return true;
        }
        result = content;
      } else if (action === "adopt") {
        result = await subchannels.adopt(
          guild,
          user,
          interaction.options.getChannel("channel", true).id,
          interaction.options.getRole("role", true).id,
        );
      } else {
        await restoreLegacySubchannels(guild, db, config);
        result = await subchannels.membership(
          guild,
          user,
          interaction.options.getString("name", true),
          action === "join",
        );
      }
    }
    if (interaction.isButton()) {
      await interaction.message.edit({ components: [] }).catch(() => undefined);
    }
    await interaction.editReply({ content: result, ...messageOptions });
  } catch (error) {
    if (!(error instanceof GuildActionError)) throw error;
    await interaction.editReply({ content: error.message, ...messageOptions });
  }
  return true;
}
