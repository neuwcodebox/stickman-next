import { type Guild, type GuildMember, PermissionFlagsBits, type Role } from "discord.js";

export class GuildActionError extends Error {}

export async function fetchMember(guild: Guild, id: string): Promise<GuildMember> {
  return guild.members.fetch({ user: id, force: true });
}

export async function requireStaff(guild: Guild, user: string, staffRole?: string) {
  const actor = await fetchMember(guild, user);
  if (!staffRole || !actor.roles.cache.has(staffRole)) {
    throw new GuildActionError("스태프 역할이 필요합니다.");
  }
  return actor;
}

export async function manageableRole(guild: Guild, id?: string): Promise<Role> {
  const role = id ? await guild.roles.fetch(id) : null;
  if (!role || role.id === guild.id || role.managed || !role.editable) {
    throw new GuildActionError("설정된 역할을 봇이 관리할 수 없습니다.");
  }
  return role;
}

export function requireTarget(actor: GuildMember, target: GuildMember, roles: Role[]) {
  if (
    target.user.bot ||
    target.id === actor.id ||
    !target.manageable ||
    (actor.id !== actor.guild.ownerId &&
      (actor.roles.highest.comparePositionTo(target.roles.highest) <= 0 ||
        roles.some((role) => actor.roles.highest.comparePositionTo(role) <= 0)))
  ) {
    throw new GuildActionError("대상의 역할을 변경할 권한이 없습니다.");
  }
}

export async function requireBotPermissions(guild: Guild, channels: boolean) {
  const bot = await guild.members.fetchMe({ force: true });
  if (
    !bot.permissions.has(PermissionFlagsBits.ManageRoles) ||
    (channels && !bot.permissions.has(PermissionFlagsBits.ManageChannels))
  ) {
    throw new GuildActionError("봇에 필요한 역할 또는 채널 관리 권한이 없습니다.");
  }
  return bot;
}
