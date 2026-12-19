import assert from "node:assert/strict";
import test from "node:test";
import { type ButtonInteraction, type ChatInputCommandInteraction, MessageFlags } from "discord.js";
import { handleMemo, MemoService } from "../src/features/memo.js";
import { handleMemoHistoryButton } from "../src/features/memo-history.js";
import { openStore } from "../src/store.js";

type Reply = {
  content?: string;
  components?: { toJSON(): { components: { custom_id?: string; label?: string }[] } }[];
  files?: unknown[];
};

function fixture() {
  const db = openStore(":memory:");
  const service = new MemoService(db, "guild");
  const config = { guildId: "guild", database: ":memory:", staffRoleId: "staff" };
  const title = "테스트 메모";
  const user = { id: "reader" };
  let staff = false;
  const guild = {
    id: config.guildId,
    members: { fetch: async () => ({ roles: { cache: new Set(staff ? ["staff"] : []) } }) },
  };
  async function open(revision: number | null = null) {
    let page: Reply = {};
    const interaction = {
      user,
      guild,
      options: {
        getSubcommand: () => "revision",
        getString: (name: string) => (name === "title" ? title : null),
        getInteger: () => revision,
      },
      deferReply: async ({ flags }: { flags: number }) =>
        assert.equal(flags, MessageFlags.Ephemeral),
      editReply: async (reply: Reply) => {
        page = reply;
      },
    } as unknown as ChatInputCommandInteraction;
    await handleMemo(interaction, service, config);
    return page;
  }

  async function press(page: Reply, name: string, actor = user, guildId = guild.id) {
    const key = page.components
      ?.flatMap((row) => row.toJSON().components)
      .find((button) => button.label === name)?.custom_id;
    assert.ok(key, `Expected ${name}`);
    let result: Reply = {};
    const interaction = {
      user: actor,
      guild,
      guildId,
      customId: key,
      deferReply: async () => undefined,
      update: async (reply: Reply) => {
        result = reply;
      },
      reply: async (reply: Reply) => {
        result = reply;
      },
      editReply: async (content: string) => {
        result = { content };
      },
    } as unknown as ButtonInteraction;
    await handleMemoHistoryButton(interaction, service, config);
    return result;
  }
  return {
    db,
    service,
    title,
    open,
    press,
    grantStaff: () => {
      staff = true;
    },
  };
}

test("revision command without a number browses dated pages and previews an actual change", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  for (let i = 0; i < 7; i++) f.service.write(f.title, `same\nline ${i}\nlast`, "set");
  const first = await f.open();
  assert.match(first.content ?? "", /rev 6 · <t:\d+:f>/);
  assert.doesNotMatch(first.content ?? "", /rev 1/);
  const old = await f.press(first, "이전 쪽");
  assert.match(old.content ?? "", /rev 1/);
  assert.doesNotMatch(old.content ?? "", /rev 6/);
  const preview = await f.press(old, "rev 1");
  assert.match(preview.content ?? "", /line 0/);
  assert.match(preview.content ?? "", /line 1/);
  assert.doesNotMatch(preview.content ?? "", /same|last/);
  const exact = await f.open(1);
  assert.equal(exact.content, "rev 1");
  assert.equal(exact.files?.length, 1);
});

test("restore rechecks staff permission and refuses stale writes and foreign screens", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.service.write(f.title, "before", "set");
  f.service.write(f.title, "after", "set");
  const first = await f.open();
  const unauthorized = await f.press(first, "rev 0", { id: "someone else" });
  assert.match(unauthorized.content ?? "", /사용할 수 없어요/);
  const foreign = await f.press(first, "rev 0", undefined, "other guild");
  assert.match(foreign.content ?? "", /사용할 수 없어요/);
  const view = await f.press(first, "rev 0");
  const denied = await f.press(view, "rev 0 복구");
  assert.match(denied.content ?? "", /권한이 없어요/);
  assert.equal(f.service.current(f.title)?.body, "after");
  f.grantStaff();
  f.service.write(f.title, "newer", "set");
  const stale = await f.press(view, "rev 0 복구");
  assert.match(stale.content ?? "", /다른 수정/);
  assert.equal(f.service.current(f.title)?.body, "newer");

  f.service.write(f.title, "", "delete");
  const deleted = await f.open();
  const older = await f.press(deleted, "rev 0");
  const restored = await f.press(older, "rev 0 복구");
  assert.match(restored.content ?? "", /새 rev 3/);
  assert.equal(f.service.current(f.title)?.body, "before");
  assert.equal(f.service.current(f.title)?.deleted, 0);
  const duplicate = await f.press(older, "rev 0 복구");
  assert.match(duplicate.content ?? "", /사용할 수 없어요/);
  assert.equal(f.service.current(f.title)?.revision, 3);
});
