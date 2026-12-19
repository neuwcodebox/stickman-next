import type { DatabaseSync } from "node:sqlite";
import { type Guild, type GuildMember, PermissionFlagsBits, type Role } from "discord.js";
import type { Config } from "../config.js";
import { transaction } from "../store.js";
import {
  fetchMember,
  GuildActionError,
  manageableRole,
  requireStaff,
  requireTarget,
} from "./access.js";
import { withMemberLock } from "./member-lock.js";
import type { SpamPenalty } from "./spam.js";
import { Subchannels } from "./subchannels.js";

type Punishment = { user: string; until: string | null; state: string };

const releaseReadDelays = [5_000, 15_000, 60_000] as const;
const transientNetworkCodes = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function isTransientDiscordRead(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = "status" in error ? error.status : undefined;
  if (typeof status === "number" && (status === 429 || (status >= 500 && status < 600)))
    return true;
  return [error, error.cause].some(
    (value) =>
      value instanceof Error &&
      "code" in value &&
      typeof value.code === "string" &&
      transientNetworkCodes.has(value.code),
  );
}

export class Moderation {
  private readonly releaseReads = new Map<
    string,
    { until: string | null; failures: number; nextAttempt: number }
  >();
  private tail = Promise.resolve();
  private readonly subchannels: Subchannels;

  constructor(
    private readonly db: DatabaseSync,
    private readonly config: Config,
    private readonly now = Date.now,
  ) {
    this.subchannels = new Subchannels(db, config);
    db.exec(
      "CREATE TABLE IF NOT EXISTS punishment_subchannel (guild TEXT NOT NULL, user TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (guild,user,role)) STRICT",
    );
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.tail.then(action);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private guild(guild: Guild) {
    if (guild.id !== this.config.guildId)
      throw new GuildActionError("설정된 서버에서만 사용할 수 있습니다.");
  }

  async welcome(guild: Guild, actorId: string, ids: string[]): Promise<string> {
    return this.serial(async () => {
      this.guild(guild);
      const actor = await requireStaff(guild, actorId, this.config.staffRoleId);
      const memberRole = await manageableRole(guild, this.config.memberRoleId);
      const targets = await Promise.all([...new Set(ids)].map((id) => fetchMember(guild, id)));
      for (const target of targets) requireTarget(actor, target, [memberRole]);
      const pending = this.db.prepare("SELECT state FROM punishment WHERE guild=? AND user=?");
      for (const target of targets) {
        if (
          pending.get(guild.id, target.id) ||
          (this.config.punishRoleId && target.roles.cache.has(this.config.punishRoleId))
        ) {
          throw new GuildActionError(
            "정지 중이거나 확인 대기 중인 회원은 해제 명령으로 처리하세요.",
          );
        }
      }
      let done = 0;
      for (const target of targets) {
        try {
          await target.roles.add(memberRole, "Stickman staff welcome");
          if (!(await fetchMember(guild, target.id)).roles.cache.has(memberRole.id))
            throw new Error("role not observed");
          done++;
        } catch {
          throw new GuildActionError(
            `회원 승인 ${done}/${targets.length}건 확인. 나머지는 역할 상태를 확인한 뒤 다시 시도하세요.`,
          );
        }
      }
      return `회원 ${done}명 승인 완료.`;
    });
  }

  async punish(
    guild: Guild,
    actorId: string,
    user: string,
    seconds: number | null,
  ): Promise<string> {
    return this.applyPunishment(guild, user, seconds, actorId);
  }

  async punishSpam(guild: Guild, user: string, penalty: SpamPenalty) {
    if (!this.config.autoModeration) return false;
    return (await this.applyPunishment(guild, user, penalty.seconds, null, penalty.count)) !== "";
  }

  private applyPunishment(
    guild: Guild,
    user: string,
    seconds: number | null,
    actorId: string | null,
    strike = 0,
  ): Promise<string> {
    return this.serial(() =>
      withMemberLock(guild.id, user, async () => {
        this.guild(guild);
        const actor = actorId ? await requireStaff(guild, actorId, this.config.staffRoleId) : null;
        const [regular, stopped, target] = await this.roles(guild, user);
        if (actor) requireTarget(actor, target, [regular, stopped]);
        else if (
          !this.config.staffRoleId ||
          target.roles.cache.has(this.config.staffRoleId) ||
          target.id === guild.ownerId ||
          target.permissions.has(PermissionFlagsBits.Administrator) ||
          target.permissions.has(PermissionFlagsBits.ManageGuild) ||
          target.permissions.has(PermissionFlagsBits.ManageRoles)
        )
          return "";
        const old = this.db
          .prepare("SELECT state, until, count FROM punishment WHERE guild=? AND user=?")
          .get(guild.id, user);
        if (seconds !== null && (!Number.isSafeInteger(seconds) || seconds < 0))
          throw new GuildActionError("정지 시간은 0 이상의 정수(초)여야 합니다.");
        const until = seconds === null ? null : new Date(Date.now() + seconds * 1000).toISOString();
        if (
          old?.state === "active" &&
          target.roles.cache.has(stopped.id) &&
          !target.roles.cache.has(regular.id)
        ) {
          const existing = typeof old.until === "string" ? old.until : null;
          const deadline =
            actor || (existing !== null && until !== null && until > existing) ? until : existing;
          this.db
            .prepare("UPDATE punishment SET until=?,count=? WHERE guild=? AND user=?")
            .run(deadline, actor ? Number(old.count ?? 0) : strike, guild.id, user);
          return "정지 시간을 갱신했습니다.";
        }
        if (old || !target.roles.cache.has(regular.id) || target.roles.cache.has(stopped.id)) {
          if (!actor) return "";
          throw new GuildActionError(
            "현재 회원 역할과 정지 기록을 먼저 확인하세요. 기존 정지는 해제 후 다시 설정할 수 있습니다.",
          );
        }
        const memberships = this.subchannels
          .managedRoleIds(guild.id)
          .filter((id) => target.roles.cache.has(id));
        const roles = await Promise.all(memberships.map((id) => manageableRole(guild, id)));
        if (actor) requireTarget(actor, target, roles);
        transaction(this.db, () => {
          this.db
            .prepare(
              "INSERT INTO punishment (guild,user,until,state,count) VALUES (?,?,?,'applying',?)",
            )
            .run(guild.id, user, until, strike);
          const save = this.db.prepare("INSERT INTO punishment_subchannel VALUES (?,?,?)");
          for (const role of roles) save.run(guild.id, user, role.id);
        });
        await this.transition(guild, target, regular, stopped, "punish");
        return until
          ? `정지 완료. 해제 예정: <t:${Math.floor(Date.parse(until) / 1000)}:F>`
          : "무기한 정지 완료.";
      }),
    );
  }

  async release(guild: Guild, actorId: string, user: string): Promise<string> {
    return this.serial(() =>
      withMemberLock(guild.id, user, async () => {
        this.guild(guild);
        const actor = await requireStaff(guild, actorId, this.config.staffRoleId);
        const [regular, stopped, target] = await this.roles(guild, user);
        requireTarget(actor, target, [regular, stopped]);
        const prior = this.db
          .prepare("SELECT state FROM punishment WHERE guild=? AND user=?")
          .get(guild.id, user);
        if (!prior && !target.roles.cache.has(stopped.id)) {
          throw new GuildActionError("해제할 정지 기록이나 역할이 없습니다.");
        }
        if (!target.roles.cache.has(stopped.id) && !target.roles.cache.has(regular.id)) {
          throw new GuildActionError("대상의 역할이 예상 상태와 달라 스태프 확인이 필요합니다.");
        }
        this.db
          .prepare(
            "INSERT INTO punishment (guild,user,until,state) VALUES (?,?,NULL,'releasing') ON CONFLICT (guild,user) DO UPDATE SET state='releasing'",
          )
          .run(guild.id, user);
        await this.transition(guild, target, regular, stopped, "release");
        return "정지 해제 완료.";
      }),
    );
  }

  async reconcile(guild: Guild): Promise<void> {
    return this.serial(async () => {
      this.guild(guild);
      const rows = this.db
        .prepare(
          "SELECT user,until,state FROM punishment WHERE guild=? AND state IN ('active','applying','releasing')",
        )
        .all(guild.id) as Punishment[];
      const due = rows.filter(
        (row) =>
          row.state === "active" && row.until !== null && Date.parse(row.until) <= this.now(),
      );
      const dueByUser = new Map(due.map((row) => [row.user, row.until]));
      for (const [user, retry] of this.releaseReads) {
        if (dueByUser.get(user) !== retry.until) this.releaseReads.delete(user);
      }
      for (const row of rows) {
        if (row.state === "active" && !dueByUser.has(row.user)) continue;
        const retry = this.releaseReads.get(row.user);
        if (retry && retry.nextAttempt > this.now()) continue;
        await withMemberLock(guild.id, row.user, async () => {
          try {
            let roles: Awaited<ReturnType<Moderation["roles"]>>;
            try {
              roles = await this.roles(guild, row.user);
            } catch (error) {
              // A failed read before any role change is safe to retry. Never retry an
              // uncertain Discord role write here: its effects must be observed first.
              const failures = retry?.failures ?? 0;
              const delay = releaseReadDelays[failures];
              if (row.state === "active" && delay !== undefined && isTransientDiscordRead(error)) {
                this.releaseReads.set(row.user, {
                  until: row.until,
                  failures: failures + 1,
                  nextAttempt: this.now() + delay,
                });
                return;
              }
              throw error;
            }
            this.releaseReads.delete(row.user);
            const [regular, stopped, target] = roles;
            // After a crash, do not repeat a possibly-applied operation. Reconcile only observed combinations.
            if (row.state !== "active") {
              const isStopped =
                target.roles.cache.has(stopped.id) && !target.roles.cache.has(regular.id);
              const isRegular =
                target.roles.cache.has(regular.id) && !target.roles.cache.has(stopped.id);
              const saved = this.savedRoles(guild.id, row.user);
              if (
                row.state === "applying" &&
                isStopped &&
                saved.every((id) => !target.roles.cache.has(id))
              ) {
                this.state(guild.id, row.user, "active");
              } else if (row.state === "releasing" && isRegular) {
                const restore = await this.subchannels.restorableRoles(guild, saved);
                if (restore.every((role) => target.roles.cache.has(role.id)))
                  this.remove(guild.id, row.user);
                else this.review(guild.id, row.user);
              } else this.review(guild.id, row.user);
              return;
            }
            if (!target.roles.cache.has(stopped.id) || target.roles.cache.has(regular.id)) {
              this.review(guild.id, row.user);
              return;
            }
            this.state(guild.id, row.user, "releasing");
            await this.transition(guild, target, regular, stopped, "release");
          } catch {
            this.review(guild.id, row.user);
          }
        });
      }
    });
  }

  private async roles(guild: Guild, id: string) {
    const [regular, stopped, target] = await Promise.all([
      manageableRole(guild, this.config.memberRoleId),
      manageableRole(guild, this.config.punishRoleId),
      fetchMember(guild, id),
    ]);
    if (regular.id === stopped.id || !target.manageable || target.user.bot) {
      throw new GuildActionError("역할 설정 또는 대상의 역할 서열을 확인하세요.");
    }
    return [regular, stopped, target] as const;
  }

  private state(guildId: string, user: string, state: string) {
    this.db
      .prepare("UPDATE punishment SET state=? WHERE guild=? AND user=?")
      .run(state, guildId, user);
  }

  private remove(guildId: string, user: string) {
    transaction(this.db, () => {
      this.db
        .prepare("DELETE FROM punishment_subchannel WHERE guild=? AND user=?")
        .run(guildId, user);
      this.db.prepare("DELETE FROM punishment WHERE guild=? AND user=?").run(guildId, user);
    });
  }

  private savedRoles(guildId: string, user: string) {
    return this.db
      .prepare("SELECT role FROM punishment_subchannel WHERE guild=? AND user=?")
      .all(guildId, user)
      .map((row) => String(row.role));
  }

  private review(guildId: string, user: string) {
    this.releaseReads.delete(user);
    this.state(guildId, user, "needs_review");
    console.warn("stickman moderation requires review", { guild: guildId, user });
  }

  private async transition(
    guild: Guild,
    target: GuildMember,
    regular: Role,
    stopped: Role,
    action: "punish" | "release",
  ) {
    const [remove, add] = action === "punish" ? [regular, stopped] : [stopped, regular];
    try {
      const saved = this.savedRoles(guild.id, target.id);
      const restored =
        action === "release" ? await this.subchannels.restorableRoles(guild, saved) : [];
      // Revoke first, so a partial failure does not expand access.
      if (action === "punish") {
        for (const id of saved) {
          if (target.roles.cache.has(id)) await target.roles.remove(id, "Stickman suspension");
        }
      }
      if (target.roles.cache.has(remove.id))
        await target.roles.remove(remove, "Stickman moderation");
      if (!target.roles.cache.has(add.id)) await target.roles.add(add, "Stickman moderation");
      for (const role of restored) {
        if (!target.roles.cache.has(role.id))
          await target.roles.add(role, "Stickman suspension release");
      }
      const observed = await fetchMember(guild, target.id);
      if (
        observed.roles.cache.has(remove.id) ||
        !observed.roles.cache.has(add.id) ||
        (action === "punish" && saved.some((id) => observed.roles.cache.has(id))) ||
        restored.some((role) => !observed.roles.cache.has(role.id))
      )
        throw new Error("roles not observed");
      if (action === "punish") this.state(guild.id, target.id, "active");
      else this.remove(guild.id, target.id);
    } catch {
      this.review(guild.id, target.id);
      throw new GuildActionError(
        "역할 변경을 확인하지 못했습니다. 스태프 확인 대기 상태로 기록했습니다.",
      );
    }
  }
}
