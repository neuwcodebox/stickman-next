import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  type AutocompleteInteraction,
  type ButtonInteraction,
  ChannelType,
  type ChatInputCommandInteraction,
  DiscordAPIError,
  type Guild,
  OverwriteType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord.js";
import type { Config } from "../src/config.js";
import {
  additionalMemberIds,
  guildCommands,
  handleGuildAutocomplete,
  handleGuildInteraction,
} from "../src/guild/index.js";
import { Moderation } from "../src/guild/moderation.js";
import { normalizeChannelName, privateOverwrites, Subchannels } from "../src/guild/subchannels.js";

const config: Config = {
  guildId: "1",
  database: ":memory:",
  memberRoleId: "11",
  staffRoleId: "12",
  punishRoleId: "13",
};

function fixture(
  permissions: { legacyRole?: bigint; everyone?: bigint; targetOverwrite?: bigint } = {},
) {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE punishment (guild TEXT, user TEXT, until TEXT, state TEXT, legacy_raw TEXT, count INTEGER DEFAULT 0, PRIMARY KEY (guild,user))",
  );
  const rank = (position: number) => ({
    comparePositionTo: (role: { position: number }) => position - role.position,
    position,
  });
  const deletedRoles: string[] = [];
  const deletedChannels: string[] = [];
  const roles = new Map([
    ["11", { ...rank(1), id: "11", editable: true }],
    ["13", { ...rank(1), id: "13", editable: true }],
    [
      "14",
      {
        ...rank(1),
        id: "14",
        name: "Sub-room",
        editable: true,
        permissions: { bitfield: permissions.legacyRole ?? 0n },
        delete: async () => {
          deletedRoles.push("14");
        },
      },
    ],
  ]);
  const actorRoles = new Set(["12"]);
  const targetRoles = new Set(["11"]);
  const targetPermissions = new Set<bigint>();
  let calls = 0;
  let fail = false;
  const makeMember = (id: string, position: number, cache: Set<string>) => ({
    id,
    user: { bot: false },
    guild: { ownerId: "42" },
    manageable: true,
    permissions: {
      has: (p: bigint) =>
        id === "2" ? p === PermissionFlagsBits.ManageChannels : targetPermissions.has(p),
    },
    roles: {
      cache,
      highest: rank(position),
      add: async (role: { id: string }) => {
        calls++;
        if (fail) throw new Error("fake failure");
        cache.add(role.id);
      },
      remove: async (role: { id: string } | string) => {
        calls++;
        cache.delete(typeof role === "string" ? role : role.id);
      },
    },
  });
  const actor = makeMember("2", 10, actorRoles);
  const target = makeMember("3", 2, targetRoles);
  const view = { has: (permission: bigint) => permission === PermissionFlagsBits.ViewChannel };
  const roleView = {
    ...view,
    bitfield: permissions.targetOverwrite ?? PermissionFlagsBits.ViewChannel,
  };
  const deny = { has: () => false };
  const overwrites = new Map([
    ["1", { id: "1", deny: view, allow: deny }],
    ["14", { id: "14", deny, allow: roleView }],
  ]);
  const channelMap = new Map<string, object>([
    ["9", { id: "9", type: ChannelType.GuildCategory }],
    [
      "10",
      {
        id: "10",
        name: "room",
        topic: "기존 채널",
        parentId: "9",
        delete: async () => {
          deletedChannels.push("10");
        },
        type: ChannelType.GuildText,
        permissionOverwrites: {
          cache: Object.assign(overwrites, {
            some: (test: (value: unknown) => boolean) => [...overwrites.values()].some(test),
          }),
        },
      },
    ],
  ]);
  let missingChannel: Error | undefined;
  let roleInventoryError: Error | undefined;
  const guild = {
    id: "1",
    roles: {
      everyone: { permissions: { bitfield: permissions.everyone ?? 0n } },
      cache: roles,
      fetch: async (id?: string) => {
        if (!id && roleInventoryError) throw roleInventoryError;
        return id ? roles.get(id) : roles;
      },
    },
    members: {
      me: { id: "15", permissions: { has: () => true } },
      fetch: async ({ user }: { user: string }) => (user === actor.id ? actor : target),
      fetchMe: async () => ({ id: "15", permissions: { has: () => true } }),
    },
    channels: {
      cache: channelMap,
      fetch: async (id?: string) => {
        if (id === "10" && missingChannel) throw missingChannel;
        return id
          ? channelMap.get(id)
          : {
              values: () => channelMap.values(),
              some: (test: (value: unknown) => boolean) => [...channelMap.values()].some(test),
            };
      },
    },
  } as unknown as Guild;
  return {
    db,
    guild,
    actorRoles,
    targetRoles,
    targetPermissions,
    deletedRoles,
    deletedChannels,
    renameChannel: (name: string) => {
      Object.assign(channelMap.get("10") ?? {}, { name });
    },
    renameRole: (name: string) => {
      Object.assign(roles.get("14") ?? {}, { name });
    },
    deleteChannelFromSnapshot: (error?: Error) => {
      channelMap.delete("10");
      missingChannel = error;
    },
    deleteRoleFromSnapshot: () => {
      roles.delete("14");
    },
    failRoleInventory: () => {
      roleInventoryError = new Error("Temporary role API failure");
    },
    addDenyOnlyOverwrite: () => {
      channelMap.set("20", {
        id: "20",
        type: ChannelType.GuildText,
        permissionOverwrites: {
          cache: new Map([
            [
              "14",
              { allow: { bitfield: 0n }, deny: { bitfield: PermissionFlagsBits.ViewChannel } },
            ],
          ]),
        },
      });
    },
    calls: () => calls,
    fail: () => {
      fail = true;
    },
  };
}

test("non-staff cannot alter roles or write a punishment", async () => {
  const f = fixture();
  f.actorRoles.clear();
  await assert.rejects(() => new Moderation(f.db, config).punish(f.guild, "2", "3", 15), /스태프/);
  assert.equal(f.calls(), 0);
  assert.equal(f.db.prepare("SELECT * FROM punishment").get(), undefined);
  f.db.close();
});

test("moderation updates Discord and uses persisted expiry after restart", async () => {
  const f = fixture();
  await new Moderation(f.db, config).punish(f.guild, "2", "3", 15);
  assert.deepEqual([...f.targetRoles], ["13"]);
  f.db.prepare("UPDATE punishment SET until=?").run("2000-01-01T00:00:00.000Z");
  await new Moderation(f.db, config).reconcile(f.guild);
  assert.deepEqual([...f.targetRoles], ["11"]);
  assert.equal(f.db.prepare("SELECT * FROM punishment").get(), undefined);
  f.db.close();
});

test("suspension revokes existing private roles and expiry restores still-valid memberships", async () => {
  const f = fixture();
  const options = { ...config, subchannelCategoryId: "9" };
  const moderation = new Moderation(f.db, options);
  f.db.exec(
    "INSERT INTO subchannel (guild,id,name,topic,requester,channel_id,role_id,state) VALUES ('1','m','room','topic','2','10','14','active')",
  );
  f.targetRoles.add("14");
  await moderation.punish(f.guild, "2", "3", 15);
  assert.deepEqual([...f.targetRoles], ["13"]);
  assert.equal(f.db.prepare("SELECT role FROM punishment_subchannel").get()?.role, "14");
  f.db.prepare("UPDATE punishment SET until=?").run("2000-01-01T00:00:00.000Z");
  await new Moderation(f.db, options).reconcile(f.guild);
  assert.deepEqual([...f.targetRoles].sort(), ["11", "14"]);
  assert.equal(f.db.prepare("SELECT * FROM punishment_subchannel").get(), undefined);
  f.db.close();
});

function fixtureWithReleaseReadFailure() {
  const f = fixture();
  const fetch = f.guild.members.fetch.bind(f.guild.members);
  return {
    ...f,
    setReadError(error?: Error) {
      f.guild.members.fetch = error
        ? async () => {
            throw error;
          }
        : fetch;
    },
  };
}

test("expiry retries transient reads only after backoff and releases once roles are verified", async () => {
  const f = fixtureWithReleaseReadFailure();
  let now = Date.now();
  const service = new Moderation(f.db, config, () => now);
  await service.punish(f.guild, "2", "3", 0);
  now += 1_000;
  const writes = f.calls();
  const state = () => f.db.prepare("SELECT state FROM punishment").get()?.state;
  f.setReadError(Object.assign(new Error("temporarily unavailable"), { status: 503 }));
  await service.reconcile(f.guild);
  assert.equal(state(), "active");
  assert.equal(f.calls(), writes);

  f.setReadError();
  now += 4_999;
  await service.reconcile(f.guild);
  assert.equal(state(), "active");
  assert.equal(f.calls(), writes);

  now++;
  await service.reconcile(f.guild);
  assert.equal(state(), undefined);
  assert.deepEqual([...f.targetRoles], ["11"]);
  await service.reconcile(f.guild);
  assert.equal(f.calls(), writes + 2);
});

test("expiry reports permanent read failures and exhausted transient reads for review", async () => {
  for (const status of [403, 503]) {
    const f = fixtureWithReleaseReadFailure();
    let now = Date.now();
    const service = new Moderation(f.db, config, () => now);
    await service.punish(f.guild, "2", "3", 0);
    now += 1_000;
    const writes = f.calls();
    const state = () => f.db.prepare("SELECT state FROM punishment").get()?.state;
    f.setReadError(Object.assign(new Error("role lookup failed"), { status }));
    if (status === 503) {
      for (const delay of [5_000, 15_000, 60_000]) {
        await service.reconcile(f.guild);
        assert.equal(state(), "active");
        now += delay;
      }
    }
    await service.reconcile(f.guild);
    assert.equal(state(), "needs_review");
    assert.equal(f.calls(), writes);
  }
});

test("an imported or failed punishment is never replayed automatically", async () => {
  const f = fixture();
  f.db
    .prepare(
      "INSERT INTO punishment(guild,user,until,state) VALUES ('1','3',NULL,'pending_review')",
    )
    .run();
  const service = new Moderation(f.db, config);
  await service.reconcile(f.guild);
  assert.equal(f.calls(), 0);
  f.db.exec("DELETE FROM punishment");
  f.fail();
  await assert.rejects(() => service.punish(f.guild, "2", "3", null), /확인 대기/);
  assert.equal(f.db.prepare("SELECT state FROM punishment").get()?.state, "needs_review");
  await service.reconcile(f.guild);
  assert.equal(f.calls(), 2);
  f.db.close();
});

test("private channel metadata separates visibility from display and rejects another guild", () => {
  const f = fixture();
  const channels = new Subchannels(f.db, config);
  assert.deepEqual(channels.list(f.guild), []);
  assert.throws(() => channels.list({ id: "9" } as Guild), /설정된 서버/);
  assert.equal(normalizeChannelName(" 반짝 Star "), "반짝-star");
  assert.throws(() => normalizeChannelName("@all"), /채널|이름/);
  const v = PermissionFlagsBits.ViewChannel;
  assert.deepEqual(privateOverwrites("1", "7", "8"), [
    { id: "1", type: OverwriteType.Role, deny: [v] },
    { id: "7", type: OverwriteType.Role, allow: [v] },
    { id: "8", type: OverwriteType.Member, allow: [v] },
  ]);
  f.db.close();
});

test("staff approval creates the channel private in the initial request; duplicate approval cannot create another", async () => {
  const f = fixture();
  const all = new Map();
  const applicants = new Set(["11"]);
  const staff = new Set(["12"]);
  const calls: unknown[] = [];
  const permissions = { has: () => true };
  const effectiveView = { has: () => true };
  const noView = { has: () => false };
  all.set("9", { id: "9", type: ChannelType.GuildCategory });
  const guild = {
    id: "1",
    channels: {
      fetch: async (id?: string) => (id ? all.get(id) : all),
      create: async (options: { permissionOverwrites: unknown[] }) => {
        calls.push(options.permissionOverwrites);
        const channel = {
          id: "10",
          type: ChannelType.GuildText,
          parentId: "9",
          permissionOverwrites: {
            cache: Object.assign(
              new Map([
                ["1", { id: "1", deny: effectiveView, allow: noView }],
                ["7", { id: "7", deny: noView, allow: effectiveView }],
              ]),
              {
                some: (pred: (rule: { id: string; allow: { has(): boolean } }) => boolean) =>
                  [{ id: "7", allow: effectiveView }].some(pred),
              },
            ),
          },
        };
        all.set("10", channel);
        return channel;
      },
    },
    roles: {
      create: async () => ({ id: "7", editable: true }),
      delete: async () => undefined,
    },
    members: {
      fetchMe: async () => ({ id: "8", permissions }),
      fetch: async ({ user }: { user: string }) => ({
        permissions,
        roles: { cache: user === "2" ? staff : applicants },
      }),
    },
  } as unknown as Guild;
  Object.assign(all, { some: (pred: (x: unknown) => boolean) => [...all.values()].some(pred) });
  const service = new Subchannels(f.db, { ...config, subchannelCategoryId: "9" });
  const item = await service.request(guild, "3", "Lab", "Lab topic");
  await assert.rejects(() => service.decide(guild, "3", item.id, true), /스태프/);
  assert.equal(calls.length, 0);
  assert.deepEqual(service.list(guild), []);
  const dm: { user: string; content: string }[] = [];
  let staffCard: unknown;
  const settings = { ...config, subchannelCategoryId: "9", subchannelApprovalChannelId: "17" };
  service.recordApprovalCard(guild, item.id, { channel: "17", message: "18" });
  const approved = {
    guild,
    user: { id: "2" },
    isButton: () => true,
    customId: `sticksub:approve:${item.id}:17`,
    channelId: "17",
    message: {
      id: "18",
      edit: async (payload: unknown) => {
        staffCard = payload;
      },
    },
    client: {
      users: {
        send: async (user: string, payload: { content: string }) => {
          dm.push({ user, content: payload.content });
        },
      },
    },
    deferReply: async () => undefined,
    editReply: async () => undefined,
  } as unknown as ButtonInteraction;
  assert.equal(await handleGuildInteraction(approved, f.db, settings), true);
  assert.match(JSON.stringify(staffCard), /승인 완료/);
  assert.equal(dm[0]?.user, "3");
  assert.match(dm[0]?.content ?? "", /승인됐어요.*\/subchannel join/);
  await assert.rejects(() => service.decide(guild, "2", item.id, true), /이미 처리/);
  assert.deepEqual(calls, [privateOverwrites("1", "7", "8")]);
  assert.deepEqual(
    service.list(guild).map((x) => ({ ...x })),
    [{ name: "lab", topic: "Lab topic" }],
  );
  f.db.close();
});

test("automatic spam action requires enablement and never changes staff roles", async () => {
  const f = fixture();
  try {
    assert.equal(
      await new Moderation(f.db, config).punishSpam(f.guild, "3", { seconds: 10, count: 1 }),
      false,
    );
    const moderation = new Moderation(f.db, {
      ...config,
      autoModeration: { quietChannelId: "99" },
    });
    f.targetRoles.add("12");
    assert.equal(await moderation.punishSpam(f.guild, "3", { seconds: 10, count: 1 }), false);
    assert.equal(f.calls(), 0);
    f.targetRoles.delete("12");
    assert.equal(await moderation.punishSpam(f.guild, "3", { seconds: 10, count: 1 }), true);
    assert.equal(f.targetRoles.has("13"), true);
    assert.equal(await moderation.punishSpam(f.guild, "3", { seconds: 24, count: 2 }), true);
    assert.equal(f.db.prepare("SELECT count FROM punishment WHERE user='3'").get()?.count, 2);
  } finally {
    f.db.close();
  }
});

test("legacy subchannel batch previews and adopts once without modifying Discord", async () => {
  const f = fixture();
  const subchannels = new Subchannels(f.db, { ...config, subchannelCategoryId: "9" });
  try {
    assert.deepEqual(await subchannels.adoptLegacy(f.guild, "2", false), ["room: 연결 가능"]);
    assert.deepEqual(subchannels.list(f.guild), []);
    assert.deepEqual(await subchannels.adoptLegacy(f.guild, "2", true), ["room: 연결 완료"]);
    assert.deepEqual(await subchannels.adoptLegacy(f.guild, "2", true), ["room: 이미 연결됨"]);
    assert.equal(f.calls(), 0);
    assert.equal(subchannels.list(f.guild)[0]?.name, "room");
  } finally {
    f.db.close();
  }
});

test("staff can review queued requests even when there is no approval channel", async () => {
  const f = fixture();
  const subchannels = new Subchannels(f.db, { ...config, subchannelCategoryId: "9" });
  try {
    const pending = await subchannels.request(f.guild, "3", "new-room", "새 주제");
    await assert.rejects(() => subchannels.pending(f.guild, "3"), /스태프/);
    assert.equal((await subchannels.pending(f.guild, "2"))[0]?.id, pending.id);
    await subchannels.decide(f.guild, "2", pending.id, false);
    assert.deepEqual(await subchannels.pending(f.guild, "2"), []);
  } finally {
    f.db.close();
  }
});

test("legacy welcome can accept a batch of member mentions beyond the slash picker options", () => {
  const ids = Array.from({ length: 9 }, (_, index) => `12345678901234567${index}`);
  assert.deepEqual(additionalMemberIds(ids.map((id) => `<@${id}>`).join(", ")), ids);
  assert.deepEqual(additionalMemberIds(`<@!${ids[0]}> ${ids[0]}`), [ids[0]]);
  assert.throws(() => additionalMemberIds("@everyone"), /Discord ID/);
});

test("legacy staff can replace the end time of an already suspended member", async () => {
  const f = fixture();
  const moderation = new Moderation(f.db, config);
  try {
    await moderation.punish(f.guild, "2", "3", 15);
    const operations = f.calls();
    await moderation.punish(f.guild, "2", "3", null);
    const state = f.db.prepare("SELECT until,state FROM punishment WHERE user='3'").get();
    assert.equal(state?.until, null);
    assert.equal(state?.state, "active");
    assert.equal(f.calls(), operations);
  } finally {
    f.db.close();
  }
});

test("a legacy member's slash subchannel request stays in the original approval channel", async () => {
  const f = fixture();
  try {
    const published: Array<{
      allowedMentions: { roles: string[] };
      content: string;
      components: unknown[];
    }> = [];
    const replies: string[] = [];
    const request = {
      guild: f.guild,
      user: { id: "3" },
      commandName: "subchannel",
      isButton: () => false,
      options: {
        getSubcommand: () => "request",
        getString: (name: string) => (name === "name" ? "testing" : "Topic @everyone"),
      },
      channel: {
        id: "123456789012345678",
        isSendable: () => true,
        send: async (payload: (typeof published)[number]) => {
          published.push(payload);
          return { id: "fixture-card" };
        },
      },
      deferReply: async () => undefined,
      editReply: async (payload: { content: string }) => {
        replies.push(payload.content);
      },
    } as unknown as ChatInputCommandInteraction;
    const settings = { ...config, subchannelCategoryId: "9" };
    assert.equal(await handleGuildInteraction(request, f.db, settings), true);
    assert.deepEqual(published[0]?.allowedMentions.roles, ["12"]);
    assert.match(published[0]?.content ?? "", /<@&12>.*testing/);
    assert.match(
      JSON.stringify(published[0]?.components),
      /sticksub:approve:[^"]+:123456789012345678/,
    );
    assert.match(replies[0] ?? "", /승인 후/);
  } finally {
    f.db.close();
  }
});

test("a deleted approval card can be replaced only by its applicant; stale decisions do not act", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const cards: { id: string; content: string; rejectId: string }[] = [];
  const edited: unknown[] = [];
  const dms: { user: string; content: string }[] = [];
  const replies: string[] = [];
  let lookup: "present" | "missing" | "error" = "present";
  let dmBlocked = false;
  let categoryDeleted = false;
  type ApprovalPayload = {
    content: string;
    components: { toJSON(): { components: { custom_id: string }[] } }[];
  };
  const approvalChannel = {
    id: "approval",
    isSendable: () => true,
    isTextBased: () => true,
    messages: {
      fetch: async () => {
        if (lookup === "error") throw new Error("Discord unavailable");
        if (lookup === "missing") {
          throw new DiscordAPIError(
            { message: "Unknown Message", code: 10008 },
            10008,
            404,
            "GET",
            "",
            {},
          );
        }
        return cards.at(-1);
      },
    },
    send: async (payload: ApprovalPayload) => {
      const rejectId = payload.components[0]?.toJSON().components[1]?.custom_id;
      assert.ok(rejectId);
      const card = { id: String(cards.length + 1), content: payload.content, rejectId };
      cards.push(card);
      return card;
    },
  };
  const original = f.guild.channels.fetch.bind(f.guild.channels);
  const fetch = (id?: string) => {
    if (id === "9" && categoryDeleted) return undefined;
    if (id === approvalChannel.id) return approvalChannel;
    return id === undefined ? original() : original(id);
  };
  Object.assign(f.guild.channels, { fetch });
  const settings = {
    ...config,
    subchannelCategoryId: "9",
    subchannelApprovalChannelId: "approval",
  };
  const shared = {
    guild: f.guild,
    deferReply: async () => undefined,
    editReply: async (payload: { content: string }) => {
      replies.push(payload.content);
    },
  };
  const request = (user: string) =>
    handleGuildInteraction(
      {
        ...shared,
        commandName: "subchannel",
        user: { id: user },
        isButton: () => false,
        options: {
          getSubcommand: () => "request",
          getString: (name: string) => (name === "name" ? "test" : "topic"),
        },
      } as unknown as ChatInputCommandInteraction,
      f.db,
      settings,
    );
  const reject = (card: (typeof cards)[number], user = "2") =>
    handleGuildInteraction(
      {
        ...shared,
        user: { id: user },
        customId: card.rejectId,
        channelId: "approval",
        isButton: () => true,
        message: { ...card, edit: async (payload: unknown) => edited.push(payload) },
        client: {
          users: {
            send: async (user: string, payload: { content: string }) => {
              if (dmBlocked) throw new Error("DM blocked");
              dms.push({ user, content: payload.content });
            },
          },
        },
      } as unknown as ButtonInteraction,
      f.db,
      settings,
    );

  await request("3");
  await request("3");
  assert.equal(cards.length, 1);
  assert.match(replies.at(-1) ?? "", /승인 대기 중/);
  lookup = "error";
  await request("3");
  assert.equal(cards.length, 1);
  assert.match(replies.at(-1) ?? "", /확인할 수 없어요/);
  lookup = "missing";
  await request("4");
  assert.equal(cards.length, 1);
  assert.match(replies.at(-1) ?? "", /이미 사용 중이거나 신청/);
  await request("3");
  assert.equal(cards.length, 2);
  const [oldCard, replacement] = cards;
  assert.ok(oldCard && replacement);
  await reject(oldCard);
  assert.match(replies.at(-1) ?? "", /이미 처리/);
  await reject(replacement, "4");
  assert.match(replies.at(-1) ?? "", /스태프 역할/);
  assert.equal(dms.length, 0);
  await reject(replacement);
  assert.equal(edited.length, 1);
  assert.match(JSON.stringify(edited[0]), /거절 완료/);
  assert.match(JSON.stringify(edited[0]), /"components":\[\]/);
  assert.equal(dms[0]?.user, "3");
  assert.match(dms[0]?.content ?? "", /거절됐어요/);
  await reject(replacement);
  assert.equal(dms.length, 1);

  await request("3");
  const latest = cards.at(-1);
  assert.ok(latest);
  dmBlocked = true;
  categoryDeleted = true;
  await reject(latest);
  assert.equal(edited.length, 2);
  assert.match(replies.at(-1) ?? "", /신청자에게 DM을 보내지 못했어요/);
  assert.equal(
    f.db.prepare("SELECT COUNT(*) AS n FROM subchannel WHERE state='pending'").get()?.n,
    0,
  );
});

test("automatic moderation keeps configured staff and Discord permission holders exempt", async () => {
  const f = fixture();
  try {
    const moderation = new Moderation(f.db, {
      ...config,
      autoModeration: { quietChannelId: "99" },
    });
    for (const permission of [
      PermissionFlagsBits.Administrator,
      PermissionFlagsBits.ManageGuild,
      PermissionFlagsBits.ManageRoles,
    ]) {
      f.targetPermissions.add(permission);
      assert.equal(await moderation.punishSpam(f.guild, "3", { seconds: 5, count: 1 }), false);
      f.targetPermissions.delete(permission);
    }
    assert.equal(f.calls(), 0);
  } finally {
    f.db.close();
  }
});

test("closing a legacy channel removes only a role isolated from other allow and deny rules", async () => {
  for (const shared of [false, true]) {
    const f = fixture();
    try {
      const service = new Subchannels(f.db, { ...config, subchannelCategoryId: "9" });
      await service.adopt(f.guild, "2", "10", "14");
      if (shared) f.addDenyOnlyOverwrite();
      const entry = service.lookup(f.guild, "room");
      await service.close(f.guild, "2", entry.id);
      assert.deepEqual(f.deletedChannels, ["10"]);
      assert.deepEqual(f.deletedRoles, shared ? [] : ["14"]);
    } finally {
      f.db.close();
    }
  }
});

test("automatic spam penalties never shorten a staff suspension", async () => {
  for (const duration of [null, 1800]) {
    const f = fixture();
    try {
      const service = new Moderation(f.db, {
        ...config,
        autoModeration: { quietChannelId: "99" },
      });
      await service.punish(f.guild, "2", "3", duration);
      const saved = f.db.prepare("SELECT until FROM punishment WHERE user='3'").get()?.until;
      await service.punishSpam(f.guild, "3", { seconds: 5, count: 1 });
      assert.equal(f.db.prepare("SELECT until FROM punishment WHERE user='3'").get()?.until, saved);
    } finally {
      f.db.close();
    }
  }
});

function topologyFixture() {
  const f = fixture();
  const channels = new Subchannels(f.db, { ...config, subchannelCategoryId: "9" });
  f.db.exec("INSERT INTO subchannel VALUES ('1','mapped','room','topic','2','10','14','active')");
  return { ...f, channels };
}

function channelError(code: number) {
  return new DiscordAPIError(
    { message: "fake channel error", code },
    code,
    code === RESTJSONErrorCodes.UnknownChannel ? 404 : 403,
    "GET",
    "https://discord.com/api/v10/channels/10",
    {},
  );
}

test("a confirmed renamed channel remains joinable under its new name and keeps its mapping", async () => {
  const f = topologyFixture();
  try {
    f.renameChannel("room-after-rename");
    f.renameRole("renamed-role");
    await f.channels.restoreLegacy(f.guild);
    assert.deepEqual(
      f.channels.list(f.guild).map((item) => ({ ...item })),
      [{ name: "room-after-rename", topic: "topic" }],
    );
    assert.equal(f.channels.lookup(f.guild, "room-after-rename").role_id, "14");
    assert.throws(() => f.channels.lookup(f.guild, "room"), /등록된 채널/);
    assert.equal(
      await f.channels.membership(f.guild, "3", "room-after-rename", true),
      "참여 완료.",
    );
    assert.deepEqual(
      { ...f.db.prepare("SELECT event,old_name,new_name FROM subchannel_topology_history").get() },
      { event: "channel_renamed", old_name: "room", new_name: "room-after-rename" },
    );
    await f.channels.restoreLegacy(f.guild);
    assert.equal(
      f.db.prepare("SELECT count(*) AS count FROM subchannel_topology_history").get()?.count,
      1,
    );
  } finally {
    f.db.close();
  }
});

test("closing a renamed channel removes only its recorded, still-isolated role", async () => {
  for (const denyElsewhere of [false, true]) {
    const f = topologyFixture();
    try {
      f.db.exec("INSERT INTO subchannel_created VALUES ('1','mapped')");
      f.renameRole("stickman-room");
      f.renameChannel("renamed");
      await f.channels.restoreLegacy(f.guild);
      if (denyElsewhere) f.addDenyOnlyOverwrite();
      await f.channels.close(f.guild, "2", "mapped");
      assert.deepEqual(f.deletedChannels, ["10"]);
      assert.deepEqual(f.deletedRoles, denyElsewhere ? [] : ["14"]);
    } finally {
      f.db.close();
    }
  }
});

test("a confirmed deleted channel is archived and its name is reusable immediately", async () => {
  const f = topologyFixture();
  try {
    f.deleteChannelFromSnapshot(channelError(RESTJSONErrorCodes.UnknownChannel));
    const request = await f.channels.request(f.guild, "3", "room", "new room");
    assert.ok(request.id !== "mapped");
    assert.deepEqual(f.channels.list(f.guild), []);
    assert.deepEqual(
      {
        ...f.db.prepare("SELECT state,channel_id,role_id FROM subchannel WHERE id='mapped'").get(),
      },
      { state: "closed", channel_id: "10", role_id: "14" },
    );
    assert.equal(
      f.db.prepare("SELECT event FROM subchannel_topology_history").get()?.event,
      "channel_deleted",
    );
    assert.deepEqual([...f.deletedChannels, ...f.deletedRoles], []);
  } finally {
    f.db.close();
  }
});

test("unknown visibility or a failed inventory never retires an active mapping", async () => {
  const f = topologyFixture();
  try {
    f.deleteChannelFromSnapshot(channelError(RESTJSONErrorCodes.MissingAccess));
    await f.channels.restoreLegacy(f.guild);
    await assert.rejects(() => f.channels.request(f.guild, "3", "room", "new"), /이미 사용 중/);
    f.deleteChannelFromSnapshot(new Error("Temporary channel API failure"));
    await f.channels.restoreLegacy(f.guild);
    assert.equal(f.channels.lookup(f.guild, "room").state, "active");
    f.failRoleInventory();
    await assert.rejects(() => f.channels.restoreLegacy(f.guild), /Temporary/);
    assert.equal(f.channels.lookup(f.guild, "room").state, "active");
    assert.equal(f.db.prepare("SELECT event FROM subchannel_topology_history").get(), undefined);
  } finally {
    f.db.close();
  }
});

test("a successful full role inventory records a deleted role without deleting the channel", async () => {
  const f = topologyFixture();
  try {
    f.deleteRoleFromSnapshot();
    await f.channels.restoreLegacy(f.guild);
    assert.deepEqual(f.channels.list(f.guild), []);
    assert.equal(
      f.db.prepare("SELECT event FROM subchannel_topology_history").get()?.event,
      "role_deleted",
    );
    assert.deepEqual([...f.deletedChannels, ...f.deletedRoles], []);
  } finally {
    f.db.close();
  }
});

test("legacy roles with baseline everyone permissions are connected automatically and idempotently", async () => {
  const baseline = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages;
  const f = fixture({ legacyRole: baseline, everyone: baseline });
  try {
    const settings = { ...config, subchannelCategoryId: "9" };
    const service = new Subchannels(f.db, settings);
    assert.deepEqual(service.list(f.guild), []);
    assert.deepEqual(await service.restoreLegacy(f.guild), []);
    assert.equal(service.list(f.guild)[0]?.name, "room");
    assert.deepEqual(await service.restoreLegacy(f.guild), []);
    assert.equal(service.list(f.guild).length, 1);
    assert.equal(f.calls(), 0);
  } finally {
    f.db.close();
  }
});

test("list shows an existing channel but never binds a role that grants unrelated powers", async () => {
  const f = fixture({ legacyRole: PermissionFlagsBits.ManageGuild });
  try {
    const replies: string[] = [];
    const interaction = {
      guild: f.guild,
      user: { id: "3" },
      commandName: "subchannel",
      isButton: () => false,
      options: { getSubcommand: () => "list" },
      deferReply: async () => undefined,
      editReply: async (reply: { content: string }) => {
        replies.push(reply.content);
      },
    } as unknown as ChatInputCommandInteraction;
    const settings = { ...config, subchannelCategoryId: "9" };
    assert.equal(await handleGuildInteraction(interaction, f.db, settings), true);
    assert.match(replies[0] ?? "", /room.*권한 확인 필요/);
    assert.equal(new Subchannels(f.db, settings).list(f.guild).length, 0);
    assert.equal(f.calls(), 0);
  } finally {
    f.db.close();
  }
});

test("legacy discovery only lists roles that still carry restrictions on another channel", async () => {
  const f = fixture();
  try {
    f.addDenyOnlyOverwrite();
    const service = new Subchannels(f.db, { ...config, subchannelCategoryId: "9" });
    assert.deepEqual(await service.restoreLegacy(f.guild), [{ name: "room", topic: "기존 채널" }]);
    assert.deepEqual(service.list(f.guild), []);
    assert.equal(f.calls(), 0);
  } finally {
    f.db.close();
  }
});

test("a target-channel moderation grant keeps the legacy channel visible but not joinable", async () => {
  const f = fixture({
    targetOverwrite: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageMessages,
  });
  try {
    const service = new Subchannels(f.db, { ...config, subchannelCategoryId: "9" });
    assert.deepEqual(await service.restoreLegacy(f.guild), [{ name: "room", topic: "기존 채널" }]);
    assert.deepEqual(service.list(f.guild), []);
    await assert.rejects(service.adopt(f.guild, "2", "10", "14"), /참가 역할/);
    assert.equal(f.calls(), 0);
  } finally {
    f.db.close();
  }
});

test("only join and leave advertise subchannel name autocomplete", () => {
  const command = guildCommands.find(({ name }) => name === "subchannel");
  assert.ok(command);
  const options = command.options as {
    name: string;
    options?: { name: string; autocomplete?: boolean }[];
  }[];
  assert.deepEqual(
    options
      .filter((option) => option.options?.some(({ autocomplete }) => autocomplete))
      .map(({ name }) => name),
    ["join", "leave"],
  );
});

test("membership autocomplete suggests eligible names without reading Discord via REST", async () => {
  const f = fixture();
  const options = { ...config, subchannelCategoryId: "9" };
  new Subchannels(f.db, options);
  f.db.exec(
    `INSERT INTO subchannel (guild,id,name,topic,requester,channel_id,role_id,state) VALUES
    ('1','a','room','private details','2','10','14','active'),
    ('1','b','closed','old details','2',NULL,NULL,'closed'),
    ('1','c','unavailable','stale details','2','999','13','active')`,
  );
  const unexpected = () => {
    throw new Error("autocomplete unexpectedly called Discord REST");
  };
  f.guild.members.fetch = unexpected;
  f.guild.members.fetchMe = unexpected;
  f.guild.channels.fetch = unexpected;
  f.guild.roles.fetch = unexpected;
  const suggest = async (action: "join" | "leave", value = "", guildId = "1") => {
    const responses: unknown[] = [];
    const input = {
      guild: f.guild,
      guildId,
      commandName: "subchannel",
      user: { id: "3" },
      member: { roles: [...f.targetRoles] },
      options: {
        getSubcommand: () => action,
        getFocused: () => ({ name: "name", value }),
      },
      respond: async (choices: unknown) => {
        responses.push(choices);
      },
    } as unknown as AutocompleteInteraction;
    await handleGuildAutocomplete(input, f.db, options);
    return responses;
  };
  const room = [[{ name: "room", value: "room" }]];
  assert.deepEqual(await suggest("join", " RO "), room);
  assert.deepEqual(await suggest("join", "no match"), [[]]);
  assert.deepEqual(await suggest("join", "", "different-guild"), []);
  assert.deepEqual(await suggest("leave"), [[]]);
  f.db.exec("INSERT INTO punishment (guild,user,state) VALUES ('1','3','active')");
  assert.deepEqual(await suggest("join"), [[]]);
  f.targetRoles.add("14");
  assert.deepEqual(await suggest("join"), [[]]);
  assert.deepEqual(await suggest("leave"), room);
  f.db.close();
});

test("autocomplete filters out roles with permissions unrelated to their subchannel", () => {
  const f = fixture({
    targetOverwrite: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageMessages,
  });
  const channels = new Subchannels(f.db, { ...config, subchannelCategoryId: "9" });
  f.db.exec("INSERT INTO subchannel VALUES ('1','a','room','topic','2','10','14','active')");
  assert.deepEqual(
    channels.membershipSuggestions(f.guild, "3", (id) => f.targetRoles.has(id), "join", ""),
    [],
  );
  f.db.close();
});
