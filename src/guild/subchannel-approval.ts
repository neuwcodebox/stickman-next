import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  DiscordAPIError,
  type Guild,
  RESTJSONErrorCodes,
} from "discord.js";
import type { Config } from "../config.js";
import { fetchMember, GuildActionError } from "./access.js";
import { withMemberLock } from "./member-lock.js";
import { type ApprovalCard, normalizeChannelName, type Subchannels } from "./subchannels.js";

async function cardMissing(guild: Guild, card: ApprovalCard | undefined) {
  // Old deployments did not save message IDs. Replacing such a pending record
  // issues a new request ID so any old card can no longer change its state.
  if (!card) return true;
  try {
    const channel = await guild.channels.fetch(card.channel, { force: true });
    if (!channel?.isTextBased()) {
      throw new GuildActionError("기존 승인 메시지를 확인할 수 없어요. 잠시 뒤 다시 신청하세요.");
    }
    await channel.messages.fetch({ message: card.message, force: true });
    return false;
  } catch (error) {
    // Missing access, transient errors and unknown outcomes are not deletion.
    if (
      error instanceof DiscordAPIError &&
      (error.code === RESTJSONErrorCodes.UnknownMessage ||
        error.code === RESTJSONErrorCodes.UnknownChannel)
    )
      return true;
    throw new GuildActionError("기존 승인 메시지를 확인할 수 없어요. 잠시 뒤 다시 신청하세요.");
  }
}

export function requestSubchannel(
  interaction: ChatInputCommandInteraction,
  guild: Guild,
  config: Config,
  subchannels: Subchannels,
) {
  const user = interaction.user.id;
  const name = normalizeChannelName(interaction.options.getString("name", true));
  const topic = interaction.options.getString("topic", true);
  return withMemberLock(guild.id, `approval:${name}`, async () => {
    const applicant = await fetchMember(guild, user);
    const item = await subchannels.request(guild, user, name, topic, (card) =>
      cardMissing(guild, card),
    );
    if (config.staffRoleId && applicant.roles.cache.has(config.staffRoleId)) {
      try {
        return await subchannels.decide(guild, user, item.id, true);
      } catch (error) {
        await subchannels.abandonUnpublished(guild, item.id).catch(() => undefined);
        throw error;
      }
    }

    const configured = config.subchannelApprovalChannelId;
    try {
      const approval = configured
        ? await guild.channels.fetch(configured, { force: true })
        : interaction.channel;
      if (!approval?.isSendable()) throw new Error("Approval channel is not writable.");
      const staff = config.staffRoleId;
      const card = await approval.send({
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
      subchannels.recordApprovalCard(guild, item.id, { channel: approval.id, message: card.id });
    } catch {
      await subchannels.abandonUnpublished(guild, item.id).catch(() => undefined);
      throw new GuildActionError(
        "승인 요청을 보낼 수 없어요. 메시지를 보낼 수 있는 채널에서 다시 신청하세요.",
      );
    }
    return "신청을 보냈습니다. 스태프 승인 후 참여할 수 있습니다.";
  });
}

export async function decideSubchannel(
  interaction: ButtonInteraction,
  guild: Guild,
  subchannels: Subchannels,
  id: string,
  approve: boolean,
) {
  const card = subchannels.approvalCard(guild, id);
  if (card && (card.channel !== interaction.channelId || card.message !== interaction.message.id)) {
    throw new GuildActionError("현재 승인 메시지에서만 처리할 수 있어요.");
  }
  const actor = interaction.user.id;
  const result = await subchannels.decide(guild, actor, id, approve);
  const { name, requester } = subchannels.approvalApplicant(guild, id);
  const label = approve ? "승인" : "거절";
  const applicantMessage = approve
    ? `서브채널 ‘${name}’ 신청이 승인됐어요. /subchannel join에서 ${name}을 입력하면 참여할 수 있어요.`
    : `서브채널 ‘${name}’ 신청이 거절됐어요.`;
  const allowedMentions = { parse: [] as [] };
  const [edit, dm] = await Promise.allSettled([
    interaction.message.edit({
      embeds: [{ description: `**${label} 완료** · <@${actor}>` }],
      components: [],
      allowedMentions,
    }),
    interaction.client.users.send(requester, { content: applicantMessage, allowedMentions }),
  ]);
  return [
    result,
    ...(edit.status === "rejected" ? ["승인 메시지에 결과를 표시하지 못했어요."] : []),
    ...(dm.status === "rejected" ? ["신청자에게 DM을 보내지 못했어요."] : []),
  ].join("\n");
}
