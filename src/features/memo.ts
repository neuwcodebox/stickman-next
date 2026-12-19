import type { DatabaseSync } from "node:sqlite";
import {
  AttachmentBuilder,
  type ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
  type User,
} from "discord.js";
import type { Config } from "../config.js";
import { transaction } from "../store.js";
import { memoCard } from "./memo-card.js";
import { startMemoHistory } from "./memo-history.js";

interface MemoRow {
  revision: number;
  body: string;
  deleted: number;
  updated_at: string;
}

const revisionOf = (value: unknown) => value as MemoRow | undefined;

type Recent = { title: string; revision: number; updated_at: string };

export class MemoService {
  private readonly recent: Recent[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly guild: string,
  ) {}

  current(title: string) {
    return revisionOf(
      this.db.prepare("SELECT * FROM memo WHERE guild=? AND title=?").get(this.guild, title),
    );
  }

  revision(title: string, number: number) {
    return revisionOf(
      this.db
        .prepare("SELECT * FROM memo_revision WHERE guild=? AND title=? AND revision=?")
        .get(this.guild, title, number),
    );
  }

  history(title: string, through: number, limit: number, offset: number) {
    return this.db
      .prepare(`SELECT revision, deleted, updated_at FROM memo_revision
      WHERE guild=? AND title=? AND revision<=? ORDER BY revision DESC LIMIT ? OFFSET ?`)
      .all(this.guild, title, through, limit + 1, offset) as Omit<MemoRow, "body">[];
  }

  previousRevision(title: string, revision: number) {
    return revisionOf(
      this.db
        .prepare(`SELECT * FROM memo_revision
        WHERE guild=? AND title=? AND revision<? ORDER BY revision DESC LIMIT 1`)
        .get(this.guild, title, revision),
    );
  }

  resolve(
    title: string,
  ): { kind: "found"; title: string; row: MemoRow } | { kind: "missing" | "cycle" } {
    const visited = new Set<string>();
    while (!visited.has(title)) {
      visited.add(title);
      const row = this.current(title);
      if (!row || row.deleted) return { kind: "missing" };
      if (!row.body.startsWith("!redirect ")) return { kind: "found", title, row };
      title = row.body.slice("!redirect ".length).trim();
    }
    return { kind: "cycle" };
  }

  write(
    title: string,
    body: string,
    mode: "set" | "append" | "append-line" | "delete" | "restore",
    from?: number,
    expected?: Pick<MemoRow, "revision" | "deleted">,
  ) {
    const written = transaction(this.db, () => {
      const current = this.current(title);
      if (
        expected &&
        (!current || current.revision !== expected.revision || current.deleted !== expected.deleted)
      ) {
        return null;
      }
      let deleted = 0;
      switch (mode) {
        case "append":
        case "append-line":
          if (!current || current.deleted) return null;
          body = current.body + (mode === "append-line" ? "\n" : "") + body;
          break;
        case "delete":
          if (!current || current.deleted) return null;
          this.db
            .prepare("UPDATE memo SET deleted=1 WHERE guild=? AND title=?")
            .run(this.guild, title);
          return { title, revision: current.revision, updated_at: current.updated_at };
        case "restore": {
          if (!current) return null;
          const prior =
            from === undefined
              ? revisionOf(
                  this.db
                    .prepare(
                      "SELECT * FROM memo_revision WHERE guild=? AND title=? AND revision<=? AND deleted=0 ORDER BY revision DESC LIMIT 1",
                    )
                    .get(this.guild, title, current.revision - (current.deleted ? 0 : 1)),
                )
              : this.revision(title, from);
          if (!prior) return null;
          body = prior.body;
          deleted = prior.deleted;
          break;
        }
      }
      const max = this.db
        .prepare("SELECT max(revision) AS revision FROM memo_revision WHERE guild=? AND title=?")
        .get(this.guild, title)?.revision;
      const next = Math.max(current?.revision ?? -1, typeof max === "number" ? max : -1) + 1;
      const now = new Date().toISOString();
      this.db
        .prepare("INSERT INTO memo_revision VALUES (?, ?, ?, ?, ?, ?)")
        .run(this.guild, title, next, deleted, body, now);
      this.db
        .prepare(`INSERT INTO memo VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild,title) DO UPDATE SET revision=excluded.revision, deleted=excluded.deleted,
          body=excluded.body, updated_at=excluded.updated_at`)
        .run(this.guild, title, next, deleted, body, now);
      return { title, revision: next, updated_at: now };
    });
    if (written && mode !== "delete") {
      this.recent.push(written);
      if (this.recent.length > 20) this.recent.shift();
    }
    return written?.revision ?? null;
  }

  list(phrase: string, recent: boolean): Recent[] {
    if (recent) return [...this.recent];
    return this.db
      .prepare(`SELECT title, revision, updated_at FROM memo
      WHERE guild=? AND deleted=0 AND instr(title, ?) > 0
      ORDER BY title LIMIT 21`)
      .all(this.guild, phrase) as Recent[];
  }
}

const titled = (description: string, name: string, builder: SlashCommandBuilder) =>
  builder.addSubcommand((s) =>
    s
      .setName(name)
      .setDescription(description)
      .addStringOption((o) =>
        o.setName("title").setDescription("메모 제목").setRequired(true).setMaxLength(120),
      ),
  );

const builder = new SlashCommandBuilder().setName("memo").setDescription("공동 메모");
for (const [name, desc] of [
  ["view", "메모 보기"],
  ["raw", "원문 받기"],
  ["delete", "메모 삭제"],
] as const) {
  titled(desc, name, builder);
}
for (const [name, desc] of [
  ["set", "메모 작성·수정"],
  ["append", "이어서 쓰기"],
  ["append-line", "새 줄에 추가"],
] as const) {
  builder.addSubcommand((s) =>
    s
      .setName(name)
      .setDescription(desc)
      .addStringOption((o) =>
        o.setName("title").setDescription("메모 제목").setRequired(true).setMaxLength(120),
      )
      .addStringOption((o) =>
        o.setName("body").setDescription("본문").setRequired(true).setMaxLength(6000),
      ),
  );
}
for (const [name, desc] of [
  ["revision", "수정 이력 보기 또는 지정 리비전 원문 받기"],
  ["restore", "이전 또는 지정 리비전 복구"],
] as const) {
  builder.addSubcommand((s) =>
    s
      .setName(name)
      .setDescription(desc)
      .addStringOption((o) =>
        o.setName("title").setDescription("메모 제목").setRequired(true).setMaxLength(120),
      )
      .addIntegerOption((o) => o.setName("number").setDescription("리비전 번호").setMinValue(0)),
  );
}
builder.addSubcommand((s) =>
  s
    .setName("search")
    .setDescription("제목 검색")
    .addStringOption((o) =>
      o.setName("query").setDescription("검색할 제목 일부").setMaxLength(100),
    ),
);
builder.addSubcommand((s) => s.setName("recent").setDescription("최근에 바뀐 메모"));
export const memoCommand = builder.toJSON();

export type MemoInput =
  | { action: "search" | "recent"; query?: string }
  | {
      action: "view" | "raw" | "delete" | "revision" | "restore" | "set" | "append" | "append-line";
      title: string;
      body?: string;
      revision?: number;
    };

export async function memoReply(
  input: MemoInput,
  author: User,
  service: MemoService,
  config: Config,
  fetchRoles: (authorId: string) => Promise<Set<string>>,
) {
  if (!("title" in input)) {
    const rows = service.list(input.query ?? "", input.action === "recent");
    const listed = rows
      .slice(0, 20)
      .map((r) => {
        const date = Date.parse(r.updated_at);
        const time =
          input.action === "recent" && Number.isFinite(date)
            ? ` · <t:${Math.floor(date / 1000)}:f>`
            : "";
        return `• ${r.title.slice(0, 65)} (rev ${r.revision})${time}`;
      })
      .join("\n");
    if (listed.length > 1950) {
      return {
        content: "최근 수정한 메모",
        files: [new AttachmentBuilder(Buffer.from(listed), { name: "recent-memos.txt" })],
      };
    }
    return {
      content: listed ? listed + (rows.length > 20 ? "\n외 더 있음" : "") : "메모가 없어요.",
    };
  }
  const title = input.title.trim();
  if (!title || title.length > 120 || /[\r\n]/.test(title))
    return { content: "올바른 메모 제목을 입력해주세요." };
  const action = input.action;
  if (action === "view") {
    const result = service.resolve(title);
    if (result.kind !== "found")
      return {
        content: result.kind === "cycle" ? "메모 링크가 서로를 가리키고 있어요." : "메모가 없어요.",
      };
    const { embed, truncated } = memoCard(
      result.title,
      result.row.body,
      result.row.revision,
      result.row.updated_at,
    );
    return truncated ? { embeds: [embed], files: [memoFile(result.row)] } : { embeds: [embed] };
  }
  if (action === "raw" || action === "revision") {
    const row =
      action === "raw" ? service.current(title) : service.revision(title, input.revision ?? -1);
    if (!row || (action === "raw" && row.deleted)) return { content: "해당 원문이 없어요." };
    return {
      content: `rev ${row.revision}${row.deleted ? " · 삭제 상태" : ""}`,
      files: [memoFile(row)],
    };
  }
  const roles = await fetchRoles(author.id);
  const staff = config.staffRoleId && roles.has(config.staffRoleId);
  const member = config.memberRoleId && roles.has(config.memberRoleId);
  if (!staff && (!member || action === "delete" || action === "restore")) {
    return { content: "이 메모를 변경할 권한이 없어요." };
  }
  const body = input.body ?? "";
  if (["set", "append", "append-line"].includes(action) && (!body.trim() || body.length > 6000)) {
    return { content: "본문을 1~6,000자로 입력해주세요." };
  }
  const updated = service.write(title, body, action, input.revision);
  return {
    content: updated === null ? "대상 메모 또는 리비전이 없어요." : `저장했어요. (rev ${updated})`,
  };
}

function memoFile(row: MemoRow) {
  return new AttachmentBuilder(Buffer.from(row.body, "utf8"), {
    name: `memo-rev-${row.revision}.txt`,
  });
}

export async function handleMemo(
  interaction: ChatInputCommandInteraction,
  service: MemoService,
  config: Config,
) {
  const action = interaction.options.getSubcommand();
  const title = interaction.options.getString("title");
  const input = (
    title === null
      ? { action, query: interaction.options.getString("query") ?? undefined }
      : {
          action,
          title,
          body: interaction.options.getString("body") ?? undefined,
          revision: interaction.options.getInteger("number") ?? undefined,
        }
  ) as MemoInput;
  if (!interaction.guild) return;
  const guild = interaction.guild;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if ("title" in input && input.action === "revision" && input.revision === undefined) {
    const name = input.title.trim();
    if (!name || name.length > 120 || /[\r\n]/.test(name)) {
      await interaction.editReply("올바른 메모 제목을 입력해주세요.");
    } else {
      await interaction.editReply(startMemoHistory(service, guild.id, interaction.user.id, name));
    }
    return;
  }
  const reply = await memoReply(
    input,
    interaction.user,
    service,
    config,
    async (id) =>
      new Set((await guild.members.fetch({ user: id, force: true })).roles.cache.keys()),
  );
  await interaction.editReply({ ...reply, allowedMentions: { parse: [] } });
}
