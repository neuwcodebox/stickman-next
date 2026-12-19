import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  REST,
  type RESTGetAPICurrentUserResult,
  Routes,
} from "discord.js";
import type { Config } from "./config.js";
import {
  CommunityStore,
  communityCommands,
  handleCommunity,
  onMessage,
  welcomeMessage,
} from "./features/community.js";
import { handleMemo, MemoService, memoCommand } from "./features/memo.js";
import { handleMemoHistoryButton } from "./features/memo-history.js";
import { handlePowder, powderCommand } from "./features/powder.js";
import { presenceDelayMs, selectPresence } from "./features/presence.js";
import {
  guildCommands,
  handleGuildAutocomplete,
  handleGuildInteraction,
  punishSpam,
  reconcilePunishments,
  restoreLegacySubchannels,
} from "./guild/index.js";
import { SpamDetector } from "./guild/spam.js";
import { openStore, transaction } from "./store.js";

export const commands = [powderCommand, memoCommand, ...communityCommands, ...guildCommands];

export async function registerCommands(token: string, guild: string) {
  const rest = new REST({ version: "10" }).setToken(token);
  const bot = (await rest.get(Routes.user())) as RESTGetAPICurrentUserResult;
  // Discord upserts by command name. Do not remove unrelated guild commands.
  for (const command of commands) {
    await rest.post(Routes.applicationGuildCommands(bot.id, guild), { body: command });
  }
  return commands.length;
}

function safeErrorTag(error: unknown) {
  return error instanceof Error ? error.name : "UnknownError";
}

export async function runBot(token: string, config: Config) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    allowedMentions: { parse: [] },
  });
  if (config.readyFile) rmSync(config.readyFile, { force: true });
  const db = openStore(config.database);
  const community = new CommunityStore(db, config.guildId);
  const memos = new MemoService(db, config.guildId);
  const reset = config.autoModeration
    ? db.prepare("SELECT last_sunday FROM moderation_clock WHERE guild=?").get(config.guildId)
    : undefined;
  const spam = config.autoModeration
    ? new SpamDetector(typeof reset?.last_sunday === "string" ? reset.last_sunday : undefined)
    : undefined;
  if (spam) {
    const rows = db
      .prepare(
        "SELECT user, count FROM punishment WHERE guild=? AND state IN ('active','applying','releasing')",
      )
      .all(config.guildId);
    for (const row of rows) spam.restore(String(row.user), Number(row.count));
  }
  const pending = new Set<Promise<void>>();
  let stopping = false;
  let reconciling = false;
  let tick: NodeJS.Timeout | undefined;
  let presence: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;

  function updateHeartbeat() {
    if (stopping || !client.isReady() || !config.readyFile) return;
    try {
      writeFileSync(config.readyFile, String(Date.now()), { mode: 0o600 });
    } catch (error) {
      console.error("[readiness]", safeErrorTag(error));
    }
  }

  function track(task: () => Promise<void>, label: string) {
    if (stopping) return;
    const work = task()
      .catch((error: unknown) => {
        console.error(`[${label}] ${safeErrorTag(error)}`);
      })
      .finally(() => pending.delete(work));
    pending.add(work);
  }

  function updatePresence() {
    if (stopping) return;
    presence = setTimeout(updatePresence, presenceDelayMs());
    if (!client.isReady()) return;
    const text = selectPresence(community.presence());
    client.user.setPresence({
      activities: text ? [{ name: text.slice(0, 128), type: ActivityType.Playing }] : [],
    });
  }

  function reconcile() {
    if (reconciling || !client.isReady()) return;
    const guild = client.guilds.cache.get(config.guildId);
    if (!guild) return;
    const sunday = spam?.resetIfSunday(new Date());
    if (sunday)
      transaction(db, () => {
        db.prepare("UPDATE punishment SET count=0 WHERE guild=?").run(guild.id);
        db.prepare(
          "INSERT INTO moderation_clock VALUES (?, ?) ON CONFLICT(guild) DO UPDATE SET last_sunday=excluded.last_sunday",
        ).run(guild.id, sunday);
      });
    track(async () => {
      reconciling = true;
      try {
        await reconcilePunishments(guild, db, config);
      } finally {
        reconciling = false;
      }
    }, "punishments");
  }

  let shutdownTask: Promise<void> | undefined;
  function shutdown() {
    if (shutdownTask) return shutdownTask;
    stopping = true;
    clearInterval(tick);
    clearTimeout(presence);
    clearInterval(heartbeat);
    shutdownTask = (async () => {
      await client.destroy();
      await Promise.allSettled(pending);
      db.close();
      if (config.readyFile) rmSync(config.readyFile, { force: true });
      process.removeListener("SIGTERM", signal);
      process.removeListener("SIGINT", signal);
    })();
    return shutdownTask;
  }
  const signal = () => {
    void shutdown().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once("SIGTERM", signal);
  process.once("SIGINT", signal);

  client.on(Events.Error, (error) => console.error("[gateway]", safeErrorTag(error)));
  client.once(Events.ClientReady, () => {
    const guild = client.guilds.cache.get(config.guildId);
    if (!guild) {
      console.error("설정한 길드에 봇이 초대되지 않았어요.");
      process.exitCode = 1;
      signal();
      return;
    }
    console.log("Stickman ready.");
    updateHeartbeat();
    if (config.readyFile) heartbeat = setInterval(updateHeartbeat, 10_000);
    track(async () => {
      await restoreLegacySubchannels(guild, db, config);
    }, "legacy-subchannels");
    reconcile();
    updatePresence();
    tick = setInterval(reconcile, 1000);
  });

  client.on(Events.GuildMemberAdd, (member) =>
    track(() => welcomeMessage(member, config), "welcome"),
  );
  client.on(Events.MessageCreate, (message) => {
    track(() => onMessage(message, community, config), "guild-message");
    if (
      !spam ||
      !message.inGuild() ||
      message.guildId !== config.guildId ||
      message.author.bot ||
      message.webhookId ||
      message.system ||
      message.channelId === config.verificationChannelId ||
      message.channelId === config.autoModeration?.quietChannelId
    )
      return;
    const author = message.author.id;
    const penalty = spam.observe(message.channelId, author, message.createdTimestamp);
    if (penalty)
      track(async () => {
        await punishSpam(message.guild, db, config, author, penalty);
      }, "auto-moderation");
  });
  client.on(Events.InteractionCreate, (interaction) =>
    track(async () => {
      if (interaction.guildId !== config.guildId) return;
      if (interaction.isAutocomplete()) {
        await handleGuildAutocomplete(interaction, db, config);
        return;
      }
      if (!interaction.isChatInputCommand() && !interaction.isButton()) return;
      try {
        if (await handleGuildInteraction(interaction, db, config)) return;
        if (interaction.isButton()) {
          await handleMemoHistoryButton(interaction, memos, config);
          return;
        }
        if (interaction.commandName === "id") await handlePowder(interaction);
        else if (interaction.commandName === "memo") await handleMemo(interaction, memos, config);
        else await handleCommunity(interaction, community);
      } catch (error) {
        const id = randomUUID().slice(0, 8);
        console.error(`[interaction:${id}] ${safeErrorTag(error)}`);
        const content = `처리를 완료하지 못했어요. 오류 번호: ${id}`;
        if (interaction.deferred || interaction.replied) {
          await interaction
            .editReply({ content, allowedMentions: { parse: [] } })
            .catch(() => undefined);
        } else
          await interaction
            .reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })
            .catch(() => undefined);
      }
    }, "interaction"),
  );

  try {
    await client.login(token);
  } catch (error) {
    await shutdown();
    throw new Error(
      `Discord에 연결하지 못했어요. 토큰·인텐트와 서비스 상태를 확인해주세요. (${safeErrorTag(error)})`,
    );
  }
}
