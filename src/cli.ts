#!/usr/bin/env node
import { registerCommands, runBot } from "./bot.js";
import { databasePath, loadConfig, snowflake } from "./config.js";
import { runMigration } from "./migration/index.js";

const help = `Usage:
  stickman [run]
  stickman register --guild <id>
  stickman migrate legacy <source-folder> [--apply] [--skip-issues]
  stickman --help

DISCORD_GUILD_ID scopes all Discord activity and selects the migration target.
DISCORD_TOKEN is needed only for running or registering the bot.
STICKMAN_DB defaults to ./data/stickman.sqlite.
Register commands on a test guild before operating on a production guild.
`;

type CliEnv = NodeJS.ProcessEnv;
function botToken(env: CliEnv) {
  const token = env.DISCORD_TOKEN?.trim();
  if (!token) throw new Error("DISCORD_TOKEN is required.");
  return token;
}

export async function main(args: string[], env = process.env) {
  const [command, ...rest] = args;
  if (command === "--help" || command === "-h") {
    console.log(help);
    return 0;
  }
  if (command === "migrate" && rest[0] === "legacy" && rest[1] && !rest[1].startsWith("--")) {
    const flags = rest.slice(2);
    const apply = flags.includes("--apply");
    const skipIssues = flags.includes("--skip-issues");
    if (flags.some((flag) => !["--apply", "--skip-issues"].includes(flag))) {
      throw new Error("지원하지 않는 이관 옵션이에요.");
    }
    const guild = snowflake(env.DISCORD_GUILD_ID ?? "", "DISCORD_GUILD_ID");
    const result = await runMigration({
      source: rest[1],
      database: databasePath(env),
      guild,
      apply,
      skipIssues,
    });
    console.log(JSON.stringify(result, null, 2));
    return result.blocked ? 2 : 0;
  }
  if (command === "register" && rest.length === 2 && rest[0] === "--guild" && rest[1]) {
    const guild = snowflake(rest[1], "Discord guild");
    if (guild !== loadConfig(env).guildId)
      throw new Error("등록할 길드가 DISCORD_GUILD_ID와 달라요.");
    console.log(`등록 완료: ${await registerCommands(botToken(env), guild)}개 명령`);
    return 0;
  }
  if ((!command || command === "run") && !rest.length) {
    const config = loadConfig(env);
    await runBot(botToken(env), config);
    return 0;
  }
  throw new Error(help);
}

process.umask(0o077);
try {
  const result = await main(process.argv.slice(2));
  if (result !== 0) process.exitCode = result;
} catch (error) {
  // Command registration failures may include HTTP request details; never print those.
  if (process.argv[2] === "register" && error instanceof Error && error.name !== "Error") {
    console.error("명령 등록에 실패했어요. 앱의 서버 설치와 길드 권한을 확인해주세요.");
  } else console.error(error instanceof Error ? error.message : "요청을 완료하지 못했어요.");
  process.exitCode = 1;
}
