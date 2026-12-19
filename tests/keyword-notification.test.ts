import assert from "node:assert/strict";
import test from "node:test";
import { ChannelType, type Message, PermissionFlagsBits } from "discord.js";
import { CommunityStore, onMessage } from "../src/features/community.js";
import { openStore } from "../src/store.js";

test("keyword DMs keep the source link intact and stay within channel permissions", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const store = new CommunityStore(db, "1");
  for (const id of ["can-read", "can't-see", "not-in-thread", "dm-disabled"]) {
    store.toggleKeyword(id, "작품");
  }

  type Notice = { content: string; allowedMentions: { parse: string[] } };
  const delivered: { id: string; notice: Notice }[] = [];
  const attempted: string[] = [];
  let publicPosts = 0;
  const channel = {
    id: "2",
    name: "비공개 스레드",
    type: ChannelType.PrivateThread,
    isThread: () => true,
    permissionsFor: ({ id }: { id: string }) => ({
      has: (permission: bigint) =>
        id !== "can't-see" && permission === PermissionFlagsBits.ViewChannel,
    }),
    members: {
      fetch: async (id: string) => {
        if (id === "not-in-thread") throw new Error("not a thread member");
        return { id };
      },
    },
    send: async () => {
      publicPosts++;
    },
  };
  const url = "https://discord.com/channels/1/2/3";
  const message = {
    inGuild: () => true,
    guildId: "1",
    channelId: "2",
    url,
    guild: {
      name: "테스트 서버",
      channels: { cache: new Map([[channel.id, channel]]) },
      members: {
        fetch: async ({ user }: { user: string }) => ({
          id: user,
          send: async (notice: Notice) => {
            attempted.push(user);
            if (user === "dm-disabled") throw new Error("DM disabled");
            delivered.push({ id: user, notice });
          },
        }),
      },
    },
    channel,
    content: `작품 ${"a".repeat(2300)}`,
    author: { id: "4", username: "test", bot: false },
    mentions: { users: new Set() },
  } as unknown as Message;

  await onMessage(message, store, { guildId: "1", database: ":memory:" });

  assert.deepEqual(attempted.sort(), ["can-read", "dm-disabled"]);
  assert.deepEqual(
    delivered.map(({ id }) => id),
    ["can-read"],
  );
  assert.equal(publicPosts, 0);
  const notice = delivered[0]?.notice;
  assert.ok(notice);
  assert.ok(notice.content.startsWith(`원문: <${url}>\n`));
  assert.ok(notice.content.includes("작품"));
  assert.ok(notice.content.length <= 2000);
  assert.deepEqual(notice.allowedMentions, { parse: [] });
});
