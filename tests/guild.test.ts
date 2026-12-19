import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  ChannelType,
  type ChatInputCommandInteraction,
  DiscordAPIError,
  type Guild,
  OverwriteType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord.js";
import type { Config } from "../src/config.js";
import { additionalMemberIds, handleGuildInteraction } from "../src/guild/index.js";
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
      fetch: async (id?: string) => {
        if (!id && roleInventoryError) throw roleInventoryError;
        return id ? roles.get(id) : roles;
      },
    },
    members: {
      fetch: async ({ user }: { user: string }) => (user === actor.id ? actor : target),
      fetchMe: async () => ({ id: "15", permissions: { has: () => true } }),
    },
    channels: {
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
  await service.decide(guild, "2", item.id, true);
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
