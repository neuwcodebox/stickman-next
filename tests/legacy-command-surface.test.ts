import assert from "node:assert/strict";
import { test } from "node:test";
import { ApplicationCommandOptionType } from "discord.js";
import { commands } from "../src/bot.js";

// Input names may change; this inventory tracks the original CommandsNext actions.
const legacyRoutes = {
  ping: "ping",
  pick: "pick",
  status: "presence add",
  delstatus: "presence remove",
  memo: "memo view",
  delmemo: "memo delete",
  append: "memo append",
  appendln: "memo append-line",
  rawmemo: "memo raw",
  memos: "memo search",
  recent: "memo recent",
  revision: "memo revision",
  revert: "memo restore",
  profile: "profile",
  introduce: "introduce",
  welcome: "welcome",
  punish: "punish",
  release: "release",
  channel: "subchannel request",
  channels: "subchannel list",
  join: "subchannel join",
  leave: "subchannel leave",
  close: "subchannel close",
  keyword: "keyword",
  id: "id",
} as const;

test("the registered slash schema retains every in-Discord legacy action", () => {
  assert.equal(Object.keys(legacyRoutes).length, 25);
  for (const [legacy, route] of Object.entries(legacyRoutes)) {
    const [name, option] = route.split(" ");
    const command = commands.find((candidate) => candidate.name === name);
    assert.ok(command, `${legacy}: ${route} must be registered`);
    if (option) {
      assert.ok(
        command.options?.some(
          (item) => item.type === ApplicationCommandOptionType.Subcommand && item.name === option,
        ),
        `${legacy}: ${route} must be registered`,
      );
    }
  }
  assert.ok(
    commands
      .find((command) => command.name === "memo")
      ?.options?.some(
        (option) =>
          option.type === ApplicationCommandOptionType.Subcommand && option.name === "set",
      ),
  );
  assert.equal(
    commands.some((command) => ["js", "shutdown"].includes(command.name)),
    false,
  );
});

test("only commands with a legacy action are published, with no manual adoption commands", () => {
  const actual = commands.flatMap((command) => {
    const subs = (command.options ?? []).filter(
      (option) => option.type === ApplicationCommandOptionType.Subcommand,
    );
    return subs.length ? subs.map((sub) => `${command.name} ${sub.name}`) : [command.name];
  });
  assert.deepEqual(
    [...actual].sort(),
    [...new Set([...Object.values(legacyRoutes), "memo set"])].sort(),
  );
});
