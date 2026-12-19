import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ChannelType,
  DiscordAPIError,
  type Guild,
  type GuildBasedChannel,
  OverwriteType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type Role,
  type TextChannel,
} from "discord.js";
import type { Config } from "../config.js";
import { transaction } from "../store.js";
import {
  fetchMember,
  GuildActionError,
  manageableRole,
  requireBotPermissions,
  requireStaff,
} from "./access.js";

import { withMemberLock } from "./member-lock.js";

type Entry = {
  id: string;
  name: string;
  topic: string;
  requester: string;
  channel_id: string | null;
  role_id: string | null;
  state: string;
};
export type ApprovalCard = { channel: string; message: string };

type Adoption = { channel: TextChannel; role: Role; name: string };
const view = PermissionFlagsBits.ViewChannel;
const requestId = () => randomUUID();

export function legacyChannelRole(
  channelName: string,
  roles: Iterable<{ id: string; name: string }>,
) {
  const candidates = [...roles].filter(({ name }) => name === `Sub-${channelName}`);
  return candidates.length === 1 ? candidates[0]?.id : undefined;
}

export function normalizeChannelName(input: string): string {
  const name = input.trim().toLowerCase().replace(/\s+/gu, "-");
  if (!/^[\p{L}\p{N}-]{1,10}$/u.test(name)) {
    throw new GuildActionError(
      "소문자·한글 등 문자, 숫자, 하이픈으로 10자 이내 이름을 입력하세요.",
    );
  }
  return name;
}

export function privateOverwrites(everyoneId: string, roleId: string, botId: string) {
  return [
    { id: everyoneId, type: OverwriteType.Role, deny: [view] },
    { id: roleId, type: OverwriteType.Role, allow: [view] },
    { id: botId, type: OverwriteType.Member, allow: [view] },
  ];
}

export class Subchannels {
  constructor(
    private readonly db: DatabaseSync,
    private readonly config: Config,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS subchannel (
      guild TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, topic TEXT NOT NULL,
      requester TEXT NOT NULL, channel_id TEXT, role_id TEXT, state TEXT NOT NULL,
      PRIMARY KEY (guild,id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS subchannel_live_name ON subchannel(guild,name)
      WHERE state NOT IN ('rejected','closed');
    CREATE UNIQUE INDEX IF NOT EXISTS subchannel_channel ON subchannel(guild,channel_id) WHERE state <> 'closed';
    CREATE UNIQUE INDEX IF NOT EXISTS subchannel_role ON subchannel(guild,role_id) WHERE state <> 'closed';
    CREATE TABLE IF NOT EXISTS subchannel_approval (
      guild TEXT NOT NULL, id TEXT NOT NULL, channel TEXT NOT NULL, message TEXT NOT NULL,
      PRIMARY KEY (guild,id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS subchannel_created (guild TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(guild,id));
    CREATE TABLE IF NOT EXISTS subchannel_topology_history (
      guild TEXT NOT NULL, id TEXT NOT NULL, observed_at TEXT NOT NULL,
      event TEXT NOT NULL, old_name TEXT NOT NULL, new_name TEXT
    ) STRICT;`);
  }

  async request(
    guild: Guild,
    user: string,
    rawName: string,
    topic: string,
    canRetry?: (card: ApprovalCard | undefined) => Promise<boolean>,
  ): Promise<Entry> {
    const category = await this.category(guild);
    const actor = await fetchMember(guild, user);
    if (!this.config.memberRoleId || !actor.roles.cache.has(this.config.memberRoleId)) {
      throw new GuildActionError("회원 역할이 필요합니다.");
    }
    const name = normalizeChannelName(rawName);
    if (this.activeMapping(guild.id, name)) await this.restoreLegacy(guild);
    const previous = this.db
      .prepare(
        "SELECT * FROM subchannel WHERE guild=? AND name=? AND state NOT IN ('rejected','closed')",
      )
      .get(guild.id, name) as Entry | undefined;
    if (previous) {
      if (previous.state !== "pending" || previous.requester !== user || !canRetry) {
        throw new GuildActionError("이미 사용 중이거나 신청된 채널 이름입니다.");
      }
      if (!(await canRetry(this.approvalCard(guild, previous.id)))) {
        throw new GuildActionError("이미 승인 대기 중인 신청입니다.");
      }
    }
    if (
      (await guild.channels.fetch()).some((c) => c?.parentId === category.id && c.name === name)
    ) {
      throw new GuildActionError("이미 같은 이름의 채널이 있습니다.");
    }
    const record = {
      id: requestId(),
      name,
      topic: topic.trim(),
      requester: user,
      channel_id: null,
      role_id: null,
      state: "pending",
    };
    if (!record.topic) throw new GuildActionError("채널 주제를 입력하세요.");
    transaction(this.db, () => {
      if (previous) this.claim(guild.id, previous.id, "pending", "rejected");
      this.checkName(guild, name);
      this.db
        .prepare(
          "INSERT INTO subchannel (guild,id,name,topic,requester,state) VALUES (?,?,?,?,?,'pending')",
        )
        .run(guild.id, record.id, name, record.topic, user);
    });
    return record;
  }

  recordApprovalCard(guild: Guild, id: string, card: ApprovalCard) {
    this.scope(guild);
    this.db
      .prepare("INSERT INTO subchannel_approval (guild,id,channel,message) VALUES (?,?,?,?)")
      .run(guild.id, id, card.channel, card.message);
  }

  approvalCard(guild: Guild, id: string): ApprovalCard | undefined {
    this.scope(guild);
    return this.db
      .prepare("SELECT channel,message FROM subchannel_approval WHERE guild=? AND id=?")
      .get(guild.id, id) as ApprovalCard | undefined;
  }

  approvalApplicant(guild: Guild, id: string) {
    this.scope(guild);
    const { name, requester } = this.find(guild.id, id);
    return { name, requester };
  }

  list(guild: Guild) {
    this.scope(guild);
    return this.db
      .prepare("SELECT name,topic FROM subchannel WHERE guild=? AND state='active' ORDER BY name")
      .all(guild.id) as { name: string; topic: string }[];
  }

  reviewEntries(guild: Guild): Entry[] {
    this.scope(guild);
    return this.db
      .prepare(
        "SELECT * FROM subchannel WHERE guild=? AND state IN ('creating','closing','needs_review') ORDER BY name",
      )
      .all(guild.id) as Entry[];
  }

  async pending(guild: Guild, actor: string): Promise<Entry[]> {
    this.scope(guild);
    await requireStaff(guild, actor, this.config.staffRoleId);
    return this.db
      .prepare("SELECT * FROM subchannel WHERE guild=? AND state='pending' ORDER BY name,id")
      .all(guild.id) as Entry[];
  }

  lookup(guild: Guild, name: string): Entry {
    this.scope(guild);
    // An administrator can give an existing channel a name outside the bot's creation limits.
    const exact = name.trim();
    const normalized = exact.toLowerCase().replace(/\s+/gu, "-");
    const item = this.activeMapping(guild.id, exact) ?? this.activeMapping(guild.id, normalized);
    if (!item) throw new GuildActionError("등록된 채널이 없습니다.");
    return item;
  }

  private activeMapping(guild: string, name: string) {
    return this.db
      .prepare("SELECT * FROM subchannel WHERE guild=? AND name=? AND state='active'")
      .get(guild, name) as Entry | undefined;
  }

  async decide(guild: Guild, actor: string, id: string, approve: boolean) {
    this.scope(guild);
    await requireStaff(guild, actor, this.config.staffRoleId);
    const item = this.find(guild.id, id);
    if (item.state !== "pending") throw new GuildActionError("이미 처리된 신청입니다.");
    if (!approve) {
      this.claim(guild.id, id, "pending", "rejected");
      return "채널 신청을 거절했습니다.";
    }

    const category = await this.category(guild);
    const bot = await requireBotPermissions(guild, true);
    const applicant = await fetchMember(guild, item.requester);
    if (!this.config.memberRoleId || !applicant.roles.cache.has(this.config.memberRoleId)) {
      throw new GuildActionError("신청자가 더 이상 회원이 아닙니다.");
    }
    if (
      (await guild.channels.fetch()).some(
        (c) => c?.parentId === category.id && c.name === item.name,
      )
    ) {
      throw new GuildActionError("같은 이름의 채널이 이미 있어 생성할 수 없습니다.");
    }
    this.claim(guild.id, id, "pending", "creating");
    let roleId: string | null = null;
    let channelId: string | null = null;
    try {
      const role = await guild.roles.create({
        name: `stickman-${item.name}`,
        permissions: [],
        mentionable: false,
        reason: "Approved Stickman subchannel",
      });
      roleId = role.id;
      this.db
        .prepare("UPDATE subchannel SET role_id=? WHERE guild=? AND id=?")
        .run(roleId, guild.id, id);
      if (!role.editable) throw new Error("new role not editable");
      const created = await guild.channels.create({
        name: item.name,
        type: ChannelType.GuildText,
        parent: category.id,
        topic: item.topic,
        permissionOverwrites: privateOverwrites(guild.id, roleId, bot.id),
        reason: "Approved Stickman subchannel",
      });
      channelId = created.id;
      this.db
        .prepare("UPDATE subchannel SET channel_id=? WHERE guild=? AND id=?")
        .run(channelId, guild.id, id);
      await this.channel(guild, channelId, roleId, category.id, bot.id);
      this.db.prepare("INSERT INTO subchannel_created (guild,id) VALUES (?,?)").run(guild.id, id);
      this.claim(guild.id, id, "creating", "active");
      return `채널을 만들었습니다. /subchannel join name:${item.name}으로 참여할 수 있습니다.`;
    } catch {
      // Roll back only IDs returned by this request. If an API outcome is unknown,
      // keep the record unavailable for joining and require staff inspection.
      const knownChannel = channelId;
      if (knownChannel)
        await guild.channels
          .delete(knownChannel, "Rollback incomplete Stickman creation")
          .catch(() => undefined);
      const knownRole = roleId;
      if (knownRole)
        await guild.roles
          .delete(knownRole, "Rollback incomplete Stickman creation")
          .catch(() => undefined);
      this.review(guild.id, id);
      throw new GuildActionError(
        "채널 생성을 확인하지 못했습니다. 운영자 확인 대기 상태로 기록했습니다.",
      );
    }
  }

  async abandonUnpublished(guild: Guild, id: string) {
    this.scope(guild);
    this.claim(guild.id, id, "pending", "rejected");
  }

  membershipSuggestions(
    guild: Guild,
    user: string,
    hasRole: (id: string) => boolean,
    action: "join" | "leave",
    input: string,
  ): { name: string; value: string }[] {
    this.scope(guild);
    const categoryId = this.config.subchannelCategoryId;
    const bot = guild.members.me;
    if (
      !categoryId ||
      guild.channels.cache.get(categoryId)?.type !== ChannelType.GuildCategory ||
      !bot?.permissions.has(PermissionFlagsBits.ManageRoles) ||
      (action === "join" && !this.canJoin(guild.id, user, hasRole))
    )
      return [];

    // Suggestions are a read-only hint from Discord's gateway cache. Executing the
    // command still fetches and validates the live role and channel state.
    const query = input.trim().toLowerCase().replace(/\s+/gu, "-");
    const rows = this.db
      .prepare(
        `SELECT name,channel_id,role_id FROM subchannel
        WHERE guild=? AND state='active' AND instr(name, ?) > 0
        ORDER BY (instr(name, ?) = 1) DESC, name`,
      )
      .all(guild.id, query, query) as Pick<Entry, "name" | "channel_id" | "role_id">[];
    const result: { name: string; value: string }[] = [];
    for (const row of rows) {
      if (!row.role_id || hasRole(row.role_id) !== (action === "leave")) continue;
      const role = guild.roles.cache.get(row.role_id);
      if (!role || role.id === guild.id || role.managed || !role.editable) continue;
      if (action === "join") {
        const channel = guild.channels.cache.get(row.channel_id ?? "") ?? null;
        try {
          const checked = this.checkedChannel(guild, channel, role.id, categoryId, bot.id);
          if (!this.roleHasSafeScope(guild, checked.id, role, false, guild.channels.cache.values()))
            continue;
        } catch (error) {
          if (!(error instanceof GuildActionError)) throw error;
          continue;
        }
      }
      result.push({ name: row.name, value: row.name });
      if (result.length === 25) break;
    }
    return result;
  }

  private canJoin(guild: string, user: string, hasRole: (id: string) => boolean) {
    return Boolean(
      this.config.memberRoleId &&
        hasRole(this.config.memberRoleId) &&
        (!this.config.punishRoleId || !hasRole(this.config.punishRoleId)) &&
        !this.db.prepare("SELECT 1 FROM punishment WHERE guild=? AND user=?").get(guild, user),
    );
  }

  async membership(guild: Guild, user: string, name: string, join: boolean) {
    return withMemberLock(guild.id, user, async () => {
      const category = await this.category(guild);
      const item = this.lookup(guild, name);
      const actor = await fetchMember(guild, user);
      const bot = await requireBotPermissions(guild, false);
      if (join && !this.canJoin(guild.id, user, (id) => actor.roles.cache.has(id))) {
        throw new GuildActionError("정지되지 않은 회원만 참여할 수 있습니다.");
      }
      const role = await manageableRole(guild, item.role_id ?? undefined);
      if (join) {
        const channel = await this.channel(guild, item.channel_id, role.id, category.id, bot.id);
        await this.isolatedRole(guild, channel.id, role);
      }
      if (this.find(guild.id, item.id).state !== "active")
        throw new GuildActionError("채널 변경이 진행 중입니다.");
      if (join) await actor.roles.add(role, "Stickman subchannel join");
      else await actor.roles.remove(role, "Stickman subchannel leave");
      if ((await fetchMember(guild, user)).roles.cache.has(role.id) !== join) {
        throw new GuildActionError("참가 역할을 변경했는지 확인하지 못했습니다.");
      }
      return join ? "참여 완료." : "탈퇴 완료.";
    });
  }

  managedRoleIds(guildId: string): string[] {
    return this.db
      .prepare(
        "SELECT role_id FROM subchannel WHERE guild=? AND role_id IS NOT NULL AND state <> 'closed'",
      )
      .all(guildId)
      .map((row) => String(row.role_id));
  }

  async restorableRoles(guild: Guild, ids: string[]): Promise<Role[]> {
    const rows = this.db
      .prepare("SELECT role_id, channel_id FROM subchannel WHERE guild=? AND state='active'")
      .all(guild.id)
      .filter((row) => ids.includes(String(row.role_id)));
    if (!rows.length) return [];
    const category = await this.category(guild);
    const bot = await requireBotPermissions(guild, false);
    const result: Role[] = [];
    for (const row of rows) {
      const role = await manageableRole(guild, String(row.role_id));
      const channel = await this.channel(
        guild,
        String(row.channel_id),
        role.id,
        category.id,
        bot.id,
      );
      await this.isolatedRole(guild, channel.id, role);
      result.push(role);
    }
    return result;
  }

  private async inspectAdoption(
    guild: Guild,
    actor: string,
    channelId: string,
    roleId: string,
  ): Promise<Adoption | null> {
    const category = await this.category(guild);
    const moderator = await requireStaff(guild, actor, this.config.staffRoleId);
    const bot = await requireBotPermissions(guild, true);
    const role = await manageableRole(guild, roleId);
    if (
      !moderator.permissions.has(PermissionFlagsBits.ManageChannels) ||
      (moderator.id !== guild.ownerId && moderator.roles.highest.comparePositionTo(role) <= 0) ||
      [this.config.memberRoleId, this.config.staffRoleId, this.config.punishRoleId].includes(roleId)
    ) {
      throw new GuildActionError("이 역할과 채널을 가져올 권한이 없습니다.");
    }
    const channel = await this.channel(guild, channelId, roleId, category.id, bot.id);
    await this.isolatedRole(guild, channel.id, role);
    return this.newMapping(guild, channel, role);
  }

  private newMapping(guild: Guild, channel: TextChannel, role: Role): Adoption | null {
    const name = normalizeChannelName(channel.name);
    const same = this.db
      .prepare(
        "SELECT id FROM subchannel WHERE guild=? AND channel_id=? AND role_id=? AND state='active'",
      )
      .get(guild.id, channel.id, role.id);
    if (same) return null;
    if (
      this.db
        .prepare(
          "SELECT id FROM subchannel WHERE guild=? AND state<>'closed' AND (channel_id=? OR role_id=?)",
        )
        .get(guild.id, channel.id, role.id)
    ) {
      throw new GuildActionError("채널 또는 역할이 이미 다른 항목에 연결돼 있습니다.");
    }
    this.checkName(guild, name);
    return { channel, role, name };
  }

  private saveAdoption(guildId: string, actor: string, entry: Adoption) {
    this.db
      .prepare(
        "INSERT INTO subchannel (guild,id,name,topic,requester,channel_id,role_id,state) VALUES (?,?,?,?,?,?,?,'active')",
      )
      .run(
        guildId,
        requestId(),
        entry.name,
        entry.channel.topic ?? "",
        actor,
        entry.channel.id,
        entry.role.id,
      );
  }

  async adopt(guild: Guild, actor: string, channelId: string, roleId: string) {
    const entry = await this.inspectAdoption(guild, actor, channelId, roleId);
    if (!entry) return "이미 연결된 채널과 역할입니다.";
    this.saveAdoption(guild.id, actor, entry);
    return "기존 채널과 역할을 그대로 연결했습니다.";
  }

  async adoptLegacy(guild: Guild, actor: string, apply: boolean): Promise<string[]> {
    const category = await this.category(guild);
    const staff = await requireStaff(guild, actor, this.config.staffRoleId);
    if (!staff.permissions.has(PermissionFlagsBits.ManageChannels)) {
      throw new GuildActionError("채널 관리 권한이 필요합니다.");
    }
    const [channels, roles] = await Promise.all([guild.channels.fetch(), guild.roles.fetch()]);
    const results: string[] = [];
    for (const channel of channels.values()) {
      if (channel?.type !== ChannelType.GuildText || channel.parentId !== category.id) continue;
      const role = legacyChannelRole(channel.name, roles.values());
      if (!role) {
        results.push(`${channel.name}: 정확히 일치하는 기존 참가 역할 없음`);
        continue;
      }
      try {
        const entry = await this.inspectAdoption(guild, actor, channel.id, role);
        if (!entry) results.push(`${channel.name}: 이미 연결됨`);
        else {
          if (apply) this.saveAdoption(guild.id, actor, entry);
          results.push(`${channel.name}: ${apply ? "연결 완료" : "연결 가능"}`);
        }
      } catch (error) {
        if (!(error instanceof GuildActionError)) throw error;
        results.push(`${channel.name}: 건너뜀 (${error.message})`);
      }
    }
    return results;
  }

  async restoreLegacy(guild: Guild): Promise<{ name: string; topic: string }[]> {
    if (!this.config.subchannelCategoryId) return [];
    const category = await this.category(guild);
    const active = this.db
      .prepare("SELECT * FROM subchannel WHERE guild=? AND state='active'")
      .all(guild.id) as Entry[];
    const [channels, roles, bot] = await Promise.all([
      guild.channels.fetch(),
      guild.roles.fetch(),
      guild.members.fetchMe({ force: true }),
    ]);
    await this.reconcileTopology(guild, category.id, active, channels.values(), roles);
    const listedOnly: { name: string; topic: string }[] = [];
    for (const candidate of channels.values()) {
      if (candidate?.type !== ChannelType.GuildText || candidate.parentId !== category.id) continue;
      const roleId = legacyChannelRole(candidate.name, roles.values());
      const role = roleId ? roles.get(roleId) : undefined;
      if (
        !role ||
        [this.config.memberRoleId, this.config.staffRoleId, this.config.punishRoleId].includes(
          role.id,
        )
      )
        continue;
      try {
        const channel = this.checkedChannel(guild, candidate, role.id, category.id, bot.id);
        const entry = this.newMapping(guild, channel, role);
        if (!entry) continue;
        if (
          role.editable &&
          !role.managed &&
          this.roleHasSafeScope(guild, channel.id, role, true, channels.values())
        ) {
          // This writes only the local map; no Discord API action changes permission overwrites or roles.
          this.saveAdoption(guild.id, bot.id, entry);
        } else {
          listedOnly.push({ name: entry.name, topic: channel.topic ?? "" });
        }
      } catch (error) {
        if (!(error instanceof GuildActionError)) throw error;
        // A name or mapping that conflicts with existing state is not guessed or overwritten.
      }
    }
    return listedOnly;
  }

  private async reconcileTopology(
    guild: Guild,
    categoryId: string,
    active: Entry[],
    visibleChannels: Iterable<GuildBasedChannel | null>,
    roles: ReadonlyMap<string, Role>,
  ) {
    const channels = new Map<string, GuildBasedChannel>();
    const names = new Map<string, number>();
    for (const channel of visibleChannels) {
      if (!channel) continue;
      channels.set(channel.id, channel);
      if (channel.type === ChannelType.GuildText && channel.parentId === categoryId) {
        names.set(channel.name, (names.get(channel.name) ?? 0) + 1);
      }
    }

    const changes: { item: Entry; event: string; name: string | null }[] = [];
    for (const item of active) {
      if (!item.channel_id || !item.role_id) continue;
      // Unlike channel inventories, a successful guild role inventory is not visibility-filtered.
      if (!roles.has(item.role_id)) {
        changes.push({ item, event: "role_deleted", name: null });
        continue;
      }
      const channel = channels.get(item.channel_id);
      if (!channel) {
        // The guild inventory can omit channels the bot no longer has access to.
        try {
          await guild.channels.fetch(item.channel_id, { force: true });
        } catch (error) {
          if (
            error instanceof DiscordAPIError &&
            error.code === RESTJSONErrorCodes.UnknownChannel
          ) {
            changes.push({ item, event: "channel_deleted", name: null });
          }
        }
        continue;
      }
      if (
        channel.type === ChannelType.GuildText &&
        channel.parentId === categoryId &&
        channel.name &&
        channel.name !== item.name &&
        names.get(channel.name) === 1
      )
        changes.push({ item, event: "channel_renamed", name: channel.name });
    }

    // Retire mappings before renaming so a deleted entry cannot reserve a live channel's name.
    if (!changes.length) return;
    transaction(this.db, () => {
      const change = this.db.prepare(
        `UPDATE subchannel SET state=?,name=?
        WHERE guild=? AND id=? AND state='active' AND name=? AND channel_id=? AND role_id=?`,
      );
      const occupied = this.db.prepare(
        "SELECT 1 FROM subchannel WHERE guild=? AND name=? AND state NOT IN ('rejected','closed')",
      );
      const log = this.db.prepare("INSERT INTO subchannel_topology_history VALUES (?,?,?,?,?,?)");
      const observed = new Date().toISOString();
      for (const { item, event, name } of changes.sort(
        (a, b) => Number(!!a.name) - Number(!!b.name),
      )) {
        if (name !== null && occupied.get(guild.id, name)) continue;
        if (
          change.run(
            name === null ? "closed" : "active",
            name ?? item.name,
            guild.id,
            item.id,
            item.name,
            item.channel_id,
            item.role_id,
          ).changes
        )
          log.run(guild.id, item.id, observed, event, item.name, name);
      }
    });
  }

  async close(guild: Guild, user: string, id: string) {
    const category = await this.category(guild);
    await requireStaff(guild, user, this.config.staffRoleId);
    const bot = await requireBotPermissions(guild, true);
    const item = this.find(guild.id, id);
    const role = await manageableRole(guild, item.role_id ?? undefined);
    const channel = await this.channel(guild, item.channel_id, role.id, category.id, bot.id);
    const original = this.db
      .prepare(
        "SELECT old_name FROM subchannel_topology_history WHERE guild=? AND id=? AND event='channel_renamed' ORDER BY rowid LIMIT 1",
      )
      .get(guild.id, id)?.old_name;
    const linkedNames = [item.name, original];
    const legacyRole = linkedNames.some(
      (name) => typeof name === "string" && role.name === `Sub-${name}`,
    );
    const currentRole =
      this.createdByBot(guild.id, id) &&
      linkedNames.some((name) => typeof name === "string" && role.name === `stickman-${name}`);
    const deleteRole =
      (legacyRole || currentRole) && (await this.roleIsolated(guild, channel.id, role, true));
    this.claim(guild.id, id, "active", "closing");
    try {
      await channel.delete("Confirmed Stickman subchannel closure");
      // Use the original channel-to-role contract only after verifying it has no other use.
      if (deleteRole) {
        await role.delete("Confirmed Stickman subchannel closure");
      }
      this.claim(guild.id, id, "closing", "closed");
      return (legacyRole || currentRole) && !deleteRole
        ? "채널을 폐쇄했습니다. 참가 역할은 다른 권한에 쓰여 유지했습니다."
        : "채널을 폐쇄했습니다.";
    } catch {
      this.review(guild.id, id);
      throw new GuildActionError(
        "폐쇄를 확인하지 못했습니다. 기록의 채널과 역할 상태를 운영자가 확인해야 합니다.",
      );
    }
  }

  private createdByBot(guild: string, id: string) {
    return Boolean(
      this.db.prepare("SELECT 1 FROM subchannel_created WHERE guild=? AND id=?").get(guild, id),
    );
  }

  private async isolatedRole(guild: Guild, channelId: string, role: Role) {
    if (!(await this.roleIsolated(guild, channelId, role, false))) {
      throw new GuildActionError("참가 역할이 다른 권한도 부여하고 있어 사용할 수 없습니다.");
    }
  }

  private async roleIsolated(guild: Guild, channelId: string, role: Role, includeDenies: boolean) {
    return this.roleHasSafeScope(
      guild,
      channelId,
      role,
      includeDenies,
      (await guild.channels.fetch()).values(),
    );
  }

  private roleHasSafeScope(
    guild: Guild,
    channelId: string,
    role: Role,
    includeDenies: boolean,
    candidates: Iterable<GuildBasedChannel | null>,
  ) {
    const everyone = guild.roles.everyone?.permissions.bitfield ?? 0n;
    if (
      [this.config.memberRoleId, this.config.staffRoleId, this.config.punishRoleId].includes(
        role.id,
      ) ||
      (role.permissions.bitfield & ~everyone) !== 0n
    )
      return false;
    for (const candidate of candidates) {
      if (!candidate || !("permissionOverwrites" in candidate)) continue;
      const overwrite = candidate.permissionOverwrites.cache.get(role.id);
      const allow = overwrite?.allow.bitfield ?? 0n;
      if (candidate.id === channelId) {
        if ((allow & ~view) !== 0n) return false;
      } else if (allow !== 0n || (includeDenies && (overwrite?.deny.bitfield ?? 0n) !== 0n)) {
        return false;
      }
    }
    return true;
  }

  private scope(guild: Guild) {
    if (guild.id !== this.config.guildId)
      throw new GuildActionError("설정된 서버에서만 사용할 수 있습니다.");
  }

  private async category(guild: Guild) {
    this.scope(guild);
    const id = this.config.subchannelCategoryId;
    const channel = id ? await guild.channels.fetch(id, { force: true }) : null;
    if (channel?.type !== ChannelType.GuildCategory)
      throw new GuildActionError("서브채널 카테고리를 먼저 설정하세요.");
    return channel;
  }

  private async channel(
    guild: Guild,
    id: string | null,
    roleId: string,
    categoryId: string,
    botId: string,
  ): Promise<TextChannel> {
    const channel = id ? await guild.channels.fetch(id, { force: true }) : null;
    return this.checkedChannel(guild, channel, roleId, categoryId, botId);
  }

  private checkedChannel(
    guild: Guild,
    channel: GuildBasedChannel | null,
    roleId: string,
    categoryId: string,
    botId: string,
  ): TextChannel {
    if (channel?.type !== ChannelType.GuildText || channel.parentId !== categoryId) {
      throw new GuildActionError("매핑된 채널이 지정 카테고리에 없습니다.");
    }
    const rules = channel.permissionOverwrites.cache;
    if (
      !rules.get(guild.id)?.deny.has(view) ||
      !rules.get(roleId)?.allow.has(view) ||
      rules.some((r) => r.allow.has(view) && r.id !== roleId && r.id !== botId)
    ) {
      throw new GuildActionError("채널 권한이 예상 상태가 아닙니다. 운영자가 먼저 확인해 주세요.");
    }
    return channel;
  }

  private checkName(guild: Guild, name: string) {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM subchannel WHERE guild=? AND name=? AND state NOT IN ('rejected','closed')",
        )
        .get(guild.id, name)
    ) {
      throw new GuildActionError("이미 사용 중이거나 신청된 채널 이름입니다.");
    }
  }

  private find(guild: string, id: string): Entry {
    const row = this.db.prepare("SELECT * FROM subchannel WHERE guild=? AND id=?").get(guild, id) as
      | Entry
      | undefined;
    if (!row) throw new GuildActionError("신청 또는 채널 기록을 찾을 수 없습니다.");
    return row;
  }

  private claim(guild: string, id: string, from: string, to: string) {
    if (
      !this.db
        .prepare("UPDATE subchannel SET state=? WHERE guild=? AND id=? AND state=?")
        .run(to, guild, id, from).changes
    ) {
      throw new GuildActionError("이미 처리됐거나 상태가 바뀌었습니다.");
    }
  }

  private review(guild: string, id: string) {
    this.db
      .prepare("UPDATE subchannel SET state='needs_review' WHERE guild=? AND id=?")
      .run(guild, id);
    console.warn("stickman subchannel requires review", { guild, id });
  }
}
