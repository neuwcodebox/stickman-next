import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  escapeMarkdown,
  MessageFlags,
} from "discord.js";
import type { Config } from "../config.js";
import type { MemoService } from "./memo.js";

const prefix = "memo-history:";
const pageSize = 5;
const sessionLifetimeMs = 15 * 60_000;
const maxSessions = 500;

type Session = {
  user: string;
  guild: string;
  title: string;
  head: number;
  deleted: number;
  expires: number;
};

const sessions = new Map<string, Session>();
const noMentions = { parse: [] as [] };

function time(value: string) {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? `<t:${Math.floor(milliseconds / 1000)}:f>` : "날짜 미상";
}

function button(id: string, action: string, page: number, label: string, revision = 0) {
  return new ButtonBuilder()
    .setCustomId(`${prefix}${id}:${action}:${page}:${revision}`)
    .setLabel(label)
    .setStyle(action === "restore" ? ButtonStyle.Danger : ButtonStyle.Secondary);
}

function pageReply(service: MemoService, id: string, session: Session, page: number) {
  const items = service.history(session.title, session.head, pageSize, (page - 1) * pageSize);
  const shown = items.slice(0, pageSize);
  const header = `**${escapeMarkdown(session.title)}** · 수정 이력 · ${page}페이지`;
  const entries = shown.map(
    (item) =>
      `• rev ${item.revision} · ${time(item.updated_at)}${item.deleted ? " · 삭제 상태" : ""}`,
  );
  const components = [];
  if (shown.length) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        shown.map((item) => button(id, "view", page, `rev ${item.revision}`, item.revision)),
      ),
    );
  }
  const navigation = [];
  if (page > 1) navigation.push(button(id, "page", page - 1, "최신 쪽"));
  if (items.length > pageSize) navigation.push(button(id, "page", page + 1, "이전 쪽"));
  if (navigation.length) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(navigation));
  }
  return {
    content: `${header}\n${entries.join("\n") || "기록된 버전이 없어요."}`,
    components,
    allowedMentions: noMentions,
  };
}

function excerpt(lines: string[]) {
  const raw = lines.join("\n");
  return raw ? escapeMarkdown(raw.slice(0, 260)) + (raw.length > 260 ? "…" : "") : "(없음)";
}

function describeChange(before: string | undefined, after: string) {
  if (before === undefined) return `**이전 기록 없음**\n${excerpt(after.split("\n"))}`;
  if (before === after) return "직전 버전과 본문이 같아요.";
  const previous = before.split("\n");
  const current = after.split("\n");
  let start = 0;
  while (start < previous.length && start < current.length && previous[start] === current[start]) {
    start++;
  }
  let endOld = previous.length;
  let endNew = current.length;
  while (endOld > start && endNew > start && previous[endOld - 1] === current[endNew - 1]) {
    endOld--;
    endNew--;
  }
  return [
    `**직전 버전에서 바뀐 구간** · ${start + 1}번째 줄부터`,
    `**이전**\n${excerpt(previous.slice(start, endOld))}`,
    `**이 버전**\n${excerpt(current.slice(start, endNew))}`,
  ].join("\n");
}

export function startMemoHistory(service: MemoService, guild: string, user: string, title: string) {
  const head = service.current(title);
  if (!head) {
    return { content: "해당 메모가 없어요.", components: [], allowedMentions: noMentions };
  }
  const now = Date.now();
  for (const [id, session] of sessions) if (session.expires <= now) sessions.delete(id);
  if (sessions.size >= maxSessions) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) sessions.delete(oldest);
  }
  const id = randomUUID();
  const session = {
    guild,
    user,
    title,
    head: head.revision,
    deleted: head.deleted,
    expires: now + sessionLifetimeMs,
  };
  sessions.set(id, session);
  return pageReply(service, id, session, 1);
}

export async function handleMemoHistoryButton(
  interaction: ButtonInteraction,
  service: MemoService,
  config: Config,
) {
  if (!interaction.customId.startsWith(prefix)) return;
  const [, id, action, pageValue, revisionValue] = interaction.customId.split(":");
  const session = id ? sessions.get(id) : undefined;
  const page = Number(pageValue);
  const revision = Number(revisionValue);
  if (
    !id ||
    !session ||
    session.guild !== interaction.guildId ||
    session.user !== interaction.user.id ||
    session.expires <= Date.now() ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1 + Math.floor(session.head / pageSize) ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    revision > session.head
  ) {
    await interaction.reply({
      content: "이 이력 화면을 사용할 수 없어요. /memo revision 명령으로 다시 열어주세요.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (action === "page") {
    await interaction.update(pageReply(service, id, session, page));
    return;
  }
  const item = service.revision(session.title, revision);
  if (!item) {
    await interaction.reply({ content: "해당 버전이 없어요.", flags: MessageFlags.Ephemeral });
    return;
  }
  const restorable = !item.deleted && (session.deleted || revision !== session.head);
  if (action === "view") {
    const prior = service.previousRevision(session.title, revision);
    const controls = [button(id, "page", page, "이력으로")];
    if (restorable) controls.push(button(id, "restore", page, `rev ${revision} 복구`, revision));
    await interaction.update({
      content:
        `**${escapeMarkdown(session.title)}** · rev ${revision} · ${time(item.updated_at)}` +
        (item.deleted ? " · 삭제 상태" : "") +
        `\n\n${describeChange(prior?.body, item.body)}`,
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(controls)],
      allowedMentions: noMentions,
    });
    return;
  }
  if (action !== "restore" || !restorable || !interaction.guild) return;

  // Membership is checked at click time, not from the old interaction or a cached role list.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const member = await interaction.guild.members.fetch({ user: session.user, force: true });
  if (!config.staffRoleId || !member.roles.cache.has(config.staffRoleId)) {
    await interaction.editReply("이 메모를 변경할 권한이 없어요.");
    return;
  }
  const updated = service.write(session.title, "", "restore", revision, {
    revision: session.head,
    deleted: session.deleted,
  });
  if (updated === null) {
    await interaction.editReply("다른 수정이 생겼어요. /memo revision 명령으로 다시 열어주세요.");
    return;
  }
  sessions.delete(id);
  await interaction.editReply(`rev ${revision}을 복구했어요. (새 rev ${updated})`);
}
